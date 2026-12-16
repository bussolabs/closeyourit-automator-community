import {execFile} from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {promisify} from 'node:util'
import {z} from 'zod'
import {type RegressionProofConfig} from './quality-gate'
import {runRegressionCheck} from './repository-setup'
import {redactSecrets} from './secret-redaction'
import {readGuardedGit} from './ticket-repo-guard'

export interface RegressionProofInput {
  cwd: string
  base: string
  config: RegressionProofConfig
  timeout: number
  slot: string
  signal?: AbortSignal
}

export type RegressionProofOutcome =
  | {status: 'proven'; headSha: string; files: string[]; command: string}
  | {status: 'passes_on_base' | 'fails_on_fix'; files: string[]; command: string}
  | {status: 'missing_test'; command: string}
  | {status: 'unmeasurable'; reason: string; command: string}

export type Probe = (args: {cwd: string; files: string[]; report: string}) => Promise<number | null>
const prefix = 'automator regression-proof:'

const vitest = z.object({
  success: z.boolean(),
  testResults: z.array(z.object({
    name: z.string(),
    assertionResults: z.array(z.object({
      fullName: z.string().min(1), status: z.enum(['passed', 'failed']),
      failureMessages: z.array(z.string()).default([]),
    })).min(1),
  })).min(1),
})
const rspec = z.object({
  summary: z.object({errors_outside_of_examples_count: z.literal(0)}),
  examples: z.array(z.object({
    file_path: z.string(), full_description: z.string().min(1), status: z.enum(['passed', 'failed']),
    exception: z.object({class: z.string()}).optional(),
  })).min(1),
})

function measurements(cwd: string, report: string, files: string[], exit: number | null, ruby: boolean) {
  if (exit !== 0 && exit !== 1) throw new Error('Test command failed')
  const stat = fs.lstatSync(report)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8 * 1024 * 1024) throw new Error('Invalid test report')
  const data = JSON.parse(fs.readFileSync(report, 'utf8'))
  const results = ruby ? rspec.parse(data).examples.map(test => ({
    file: test.file_path, name: test.full_description, failed: test.status === 'failed',
    assertion: test.exception?.class === 'RSpec::Expectations::ExpectationNotMetError',
  })) : vitest.parse(data).testResults.flatMap(suite => suite.assertionResults.map(test => ({
    file: suite.name, name: test.fullName, failed: test.status === 'failed',
    assertion: test.failureMessages.length > 0 && test.failureMessages.every(message => /^AssertionError\b/u.test(message)),
  })))
  const selected = new Set(files.map(file => path.resolve(cwd, file)))
  const identities = new Map<string, boolean>()
  for (const test of results) {
    const file = path.resolve(cwd, test.file)
    const id = JSON.stringify([path.relative(cwd, file), test.name])
    if (!selected.has(file) || identities.has(id) || (test.failed && !test.assertion)) throw new Error('Unrelated failure')
    identities.set(id, test.failed)
  }
  const failed = results.some(test => test.failed)
  if (files.some(file => !results.some(test => path.resolve(cwd, test.file) === path.resolve(cwd, file))) ||
      failed !== (exit === 1) || (!ruby && data.success !== !failed)) throw new Error('Inconsistent test report')
  return {ids: JSON.stringify([...identities.keys()].sort()), failed, passed: results.some(test => !test.failed)}
}

async function extract(input: RegressionProofInput, sha: string, cwd: string) {
  const archive = cwd + '.tar'
  await readGuardedGit(['archive', '--format=tar', '-o', archive, sha], input.cwd, input.signal)
  fs.mkdirSync(cwd)
  await promisify(execFile)('/usr/bin/tar', ['-xf', archive, '-C', cwd], {
    env: {PATH: '/usr/bin:/bin'}, timeout: 60_000, signal: input.signal,
  })
}

function safePath(dir: string, file: string) {
  let current = dir
  for (const part of file.split('/').slice(0, -1)) {
    current = path.join(current, part)
    const stat = fs.lstatSync(current, {throwIfNoEntry: false})
    if (stat && !stat.isDirectory()) throw new Error('Unsafe test path')
    if (!stat) fs.mkdirSync(current)
  }
  return path.join(dir, file)
}

function probeFor(input: RegressionProofInput): Probe {
  return async ({cwd, files, report}) => {
    const ruby = input.config.run === 'bundle exec rspec'
    const command = ruby ? 'BUNDLE_IGNORE_CONFIG=1 BUNDLE_PATH=.bundle/gems BUNDLE_FROZEN=true bundle exec rspec --format json --out' :
      'node node_modules/vitest/vitest.mjs run --no-cache --reporter=json --outputFile'
    // The test paths and test slot are allowlisted before reaching this shell.
    if (!/^_[a-z0-9_]+$/u.test(input.slot)) throw new Error('Invalid slot')
    const run = 'export RAILS_ENV=test TEST_SLOT=' + input.slot + '; ' + command + ' "$HOME/result.json" ' + files.join(' ')
    return runRegressionCheck({
      repository: input.cwd, repoPath: input.cwd, trustedBase: input.base, cwd,
      setup: {run, timeout: input.config.timeout ?? input.timeout, network: false},
      directories: ruby ? ['.bundle'] : ['node_modules'], signal: input.signal,
    }, path.dirname(report), input.cwd)
  }
}

export async function proveRegression(input: RegressionProofInput, probe = probeFor(input)): Promise<RegressionProofOutcome> {
  const git = (...args: string[]) => readGuardedGit(args, input.cwd, input.signal)
  let command = prefix + ' ' + input.config.run
  let root: string | undefined
  try {
    const headSha = (await git('rev-parse', 'HEAD')).trim()
    if (![headSha, input.base].every(ref => /^[a-f0-9]{40}$/u.test(ref))) throw new Error('Unconfirmed snapshot')
    const base = (await git('merge-base', input.base, headSha)).trim()
    const added = (await git('diff', '--name-only', '--no-renames', '--diff-filter=A', '-z', base, headSha)).split('\0')
    const files = added.filter(file => file && input.config.patterns.some(pattern => path.matchesGlob(file, pattern))).sort()
    if (!files.length) return {status: 'missing_test', command}
    if (files.some(file => !/^[a-zA-Z0-9_][a-zA-Z0-9_./-]*$/u.test(file) || file.split('/').includes('..'))) {
      throw new Error('Unselectable path')
    }
    command = redactSecrets(command + ' ' + files.join(' ')).slice(0, 1000)
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'automator-proof-'))
    const before = path.join(root, 'base')
    const after = path.join(root, 'fix')
    await extract(input, base, before)
    await extract(input, headSha, after)
    for (const file of files) {
      const source = safePath(after, file)
      if (!fs.lstatSync(source).isFile()) throw new Error('Test is not a regular file')
      fs.copyFileSync(source, safePath(before, file), fs.constants.COPYFILE_EXCL)
    }
    let ids: string | undefined
    for (const snapshot of [before, after]) {
      for (let attempt = 0; attempt < 2; attempt++) {
        input.signal?.throwIfAborted()
        // Each attempt starts clean, even if a test or a dependency mount left files behind.
        const cwd = path.join(root, 'attempt')
        await fs.promises.cp(snapshot, cwd, {
          recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE,
        })
        const scratch = fs.mkdtempSync(path.join(root, 'run-'))
        const report = path.join(scratch, 'result.json')
        const exit = await probe({cwd, report, files})
        input.signal?.throwIfAborted()
        const seen = measurements(cwd, report, files, exit, input.config.run === 'bundle exec rspec')
        await fs.promises.rm(cwd, {recursive: true, force: true})
        if (ids !== undefined && ids !== seen.ids) throw new Error('Test identities changed')
        ids = seen.ids
        if (snapshot === before ? seen.passed : seen.failed) {
          if (attempt) throw new Error('Flaky test')
          return {status: snapshot === before ? 'passes_on_base' : 'fails_on_fix', files, command}
        }
      }
    }
    if ((await git('rev-parse', 'HEAD')).trim() !== headSha) throw new Error('Commit changed')
    return {status: 'proven', headSha, files, command}
  } catch {
    return {status: 'unmeasurable', reason: 'Missing tool, timeout, invalid report, changed snapshot or inconsistent runs', command}
  } finally {
    if (root) await fs.promises.rm(root, {recursive: true, force: true})
  }
}

export interface ProofTestEntry {
  command: string
  status: 'passed' | 'failed' | 'not_run'
  summary: string
}

export function withProofEntry(result: Record<string, unknown>, entry: ProofTestEntry): Record<string, unknown> {
  const report = result.work_report
  if (typeof report !== 'object' || report === null || Array.isArray(report)) return result
  const tests = (report as {tests?: unknown[]}).tests
  const kept = Array.isArray(tests) ? tests.filter(test => {
    const command = (test as {command?: unknown} | null)?.command
    return typeof command !== 'string' || !/^\s*automator\s+regression-proof/iu.test(command)
  }) : []
  return {...result, work_report: {...report, tests: [...kept, entry]}}
}
