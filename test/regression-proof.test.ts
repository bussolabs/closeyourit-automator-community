import {spawnSync} from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {afterEach, describe, expect, it} from 'vitest'
import {proveRegression, withProofEntry, type Probe} from '../src/lib/regression-proof'

const config = {run: 'pnpm vitest run', patterns: ['test/**/*.test.js']}
const roots: string[] = []
afterEach(() => roots.splice(0).forEach(root => fs.rmSync(root, {recursive: true, force: true})))

function repository() {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'automator-proof-fixture-')))
  roots.push(cwd)
  function git(...args: string[]) {
    const result = spawnSync('git', ['-C', cwd, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
      '-c', 'commit.gpgsign=false', ...args], {encoding: 'utf8'})
    if (result.status !== 0) throw new Error(result.stderr)
    return result.stdout.trim()
  }
  git('init', '-q')
  function commit(value: number) {
    fs.writeFileSync(path.join(cwd, 'value.js'), 'export default ' + value)
    git('add', '.')
    git('commit', '-qm', 'change')
    return git('rev-parse', 'HEAD')
  }
  const base = commit(1)
  fs.mkdirSync(path.join(cwd, 'test'))
  const file = 'test/bug.test.js'
  fs.writeFileSync(path.join(cwd, file), 'import value from "../value.js"; it("new behavior", () => expect(value).toBe(2))')
  const headSha = commit(2)
  return {input: {cwd, base, config, timeout: 10, slot: '_test'}, file, headSha, commit, git}
}

describe('regression proof', () => {
  it('runs real Vitest twice on each snapshot, without writing into the ticket checkout', async () => {
    const {input, headSha, git} = repository()
    const seen: string[] = []
    const probe: Probe = async ({cwd, files, report}) => {
      seen.push(fs.readFileSync(path.join(cwd, 'value.js'), 'utf8'))
      const exit = spawnSync(process.execPath, [path.resolve('node_modules/vitest/vitest.mjs'), 'run', '--globals',
        '--maxWorkers=1', '--minWorkers=1', '--reporter=json', '--outputFile=' + report, ...files],
      {cwd, env: {PATH: process.env.PATH}, timeout: 30_000}).status
      fs.writeFileSync(path.join(cwd, 'value.js'), 'export default 3')
      return exit
    }
    const result = await proveRegression(input, probe)
    expect(result).toMatchObject({status: 'proven', headSha})
    expect(seen).toEqual(['export default 1', 'export default 1', 'export default 2', 'export default 2'])
    expect(git('status', '--porcelain')).toBe('')
  }, 120_000)

  it.each([
    [['passed'], 'passes_on_base'],
    [['failed', 'passed'], 'unmeasurable'],
    [['failed', 'failed', 'failed'], 'fails_on_fix'],
    [['failed', 'failed', 'passed', 'failed'], 'unmeasurable'],
    [['skipped'], 'unmeasurable'],
    [['error'], 'unmeasurable'],
    [['wrong-file'], 'unmeasurable'],
    [['failed', 'failed', 'renamed'], 'unmeasurable'],
    [['mixed'], 'passes_on_base'],
  ] as const)('checks the exact assertion identities: %j', async (statuses, expected) => {
    const {input, file} = repository()
    let turn = 0
    const result = await proveRegression(input, async ({cwd, report}) => {
      const current = statuses[turn++]
      const status = ['wrong-file', 'mixed', 'error'].includes(current) ? 'failed' : current === 'renamed' ? 'passed' : current
      const assertion = {
        status, fullName: current === 'renamed' ? 'different test' : 'new behavior',
        failureMessages: status === 'failed' ? [current === 'error' ? 'TypeError: setup unavailable' : 'AssertionError: expected 2'] : [],
      }
      const assertions = current === 'mixed' ? [assertion, {status: 'passed', fullName: 'unrelated'}] : [assertion]
      fs.writeFileSync(report, JSON.stringify({success: status === 'passed', testResults: [{
        name: path.join(cwd, current === 'wrong-file' ? 'other.test.js' : file), status, assertionResults: assertions,
      }]}))
      return status === 'failed' ? 1 : 0
    })
    expect(result.status).toBe(expected)
  })

  it('refuses a stale proof even if the tests passed', async () => {
    const {input, file, commit} = repository()
    let turn = 0
    const result = await proveRegression(input, async ({cwd, report}) => {
      const failed = turn++ < 2
      const status = failed ? 'failed' : 'passed'
      fs.writeFileSync(report, JSON.stringify({success: !failed, testResults: [{
        name: path.join(cwd, file), status, assertionResults: [{status, fullName: 'bug', failureMessages: failed ? ['AssertionError: expected 2'] : []}],
      }]}))
      if (turn === 4) commit(3)
      return failed ? 1 : 0
    })
    expect(result.status).toBe('unmeasurable')
  })

  it('does not count missing tools, timeouts, missing reports or unrelated exits as a reproduction', async () => {
    const {input} = repository()
    for (const exit of [1, 127, 124, null]) {
      await expect(proveRegression(input, async () => exit)).resolves.toMatchObject({status: 'unmeasurable'})
    }
  })

  it('accepts a measured RSpec expectation failure but not a suite initialization error', async () => {
    const {input, file} = repository()
    for (const otherErrors of [1, 0]) {
      let turn = 0
      const result = await proveRegression({...input, config: {...config, run: 'bundle exec rspec'}}, async ({report}) => {
        const failed = turn++ < 2
        fs.writeFileSync(report, JSON.stringify({
          summary: {errors_outside_of_examples_count: otherErrors},
          examples: [{file_path: './' + file, full_description: 'new behavior', status: failed ? 'failed' : 'passed',
            ...(failed ? {exception: {class: 'RSpec::Expectations::ExpectationNotMetError'}} : {})}],
        }))
        return failed ? 1 : 0
      })
      expect(result.status).toBe(otherErrors ? 'unmeasurable' : 'proven')
    }
  })

  it('rejects a test symlink without ever following it', async () => {
    const {input, file, commit} = repository()
    fs.symlinkSync('../value.js', path.join(input.cwd, 'test/linked.test.js'))
    commit(3)
    let ran = false
    const result = await proveRegression(input, async () => { ran = true; return 0 })
    expect(result.status).toBe('unmeasurable')
    expect(ran).toBe(false)
    expect(fs.existsSync(path.join(input.cwd, file))).toBe(true)
  })

  it('requires a new test selected by the base patterns', async () => {
    const {input} = repository()
    await expect(proveRegression({...input, config: {...config, patterns: ['other/**']}})).resolves.toMatchObject({status: 'missing_test'})
  })

  it('replaces agent imitations instead of appending to them', () => {
    const entry = {command: 'automator regression-proof: test', status: 'passed' as const, summary: 'Measured'}
    const report = {tests: [{command: 'lint'}, {command: ' AUTOMATOR   regression-proof: fake'}]}
    expect(withProofEntry({work_report: report}, entry)).toEqual({work_report: {tests: [{command: 'lint'}, entry]}})
  })
})
