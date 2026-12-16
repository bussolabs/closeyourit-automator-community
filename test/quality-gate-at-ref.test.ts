import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {spawnSync} from 'node:child_process'
import {afterAll, describe, expect, it} from 'vitest'
import {loadQualityGateAtRef} from '../src/lib/ticket-cycle'

const roots: string[] = []
afterAll(() => roots.forEach((root) => fs.rmSync(root, {recursive: true, force: true})))

function repo(withGate: boolean): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-gate-ref-'))
  roots.push(root)
  spawnSync('git', ['init', '-q', root])
  fs.writeFileSync(path.join(root, 'README.md'), 'base\n')
  if (withGate) {
    fs.mkdirSync(path.join(root, '.closeyourit'))
    fs.writeFileSync(path.join(root, '.closeyourit', 'quality-gate.yml'), [
      'version: 2',
      'runner: []',
      'checks:',
      '  - {stage: lint, run: lint}',
      'remote:',
      '  provider: github',
      '  required_checks: ["ci / trusted"]',
      '',
    ].join('\n'))
  }
  spawnSync('git', ['-C', root, 'add', '.'])
  spawnSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'])
  return root
}

describe('quality gate of the base ref', () => {
  it('reads the committed blob and ignores a weakening in the proposed worktree', () => {
    const root = repo(true)
    fs.writeFileSync(path.join(root, '.closeyourit', 'quality-gate.yml'), [
      'version: 2', 'checks:', '  - {stage: lint, run: true}', 'remote:',
      '  provider: github', '  required_checks: ["ci / weakened"]', '',
    ].join('\n'))

    const config = loadQualityGateAtRef(root, 'HEAD')
    expect(config?.version).toBe(2)
    if (config?.version === 2) expect(config.remote.required_checks).toEqual(['ci / trusted'])
  })

  // CYAU-294 — the command of the regression proof comes from the base: the agent cannot point it at a test that
  // always passes or drop it from its branch.
  it('reads the regression_proof section from the base and ignores the one rewritten in the worktree', () => {
    const root = repo(false)
    fs.mkdirSync(path.join(root, '.closeyourit'))
    const gate = (run: string) => [
      'version: 1', 'runner: []', 'checks:', '  - {stage: lint, run: lint}',
      'regression_proof:', `  run: ${run}`, '  patterns: ["test/**/*.test.ts"]', '',
    ].join('\n')
    fs.writeFileSync(path.join(root, '.closeyourit', 'quality-gate.yml'), gate('pnpm vitest run'))
    spawnSync('git', ['-C', root, 'add', '.'])
    spawnSync('git', ['-C', root, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'proof'])
    fs.writeFileSync(path.join(root, '.closeyourit', 'quality-gate.yml'), gate('"true"'))

    expect(loadQualityGateAtRef(root, 'HEAD')?.regression_proof).toEqual({
      run: 'pnpm vitest run', patterns: ['test/**/*.test.ts'],
    })
  })

  it('a legacy repository without the file returns null, an unattestable ref fails closed', () => {
    const root = repo(false)
    expect(loadQualityGateAtRef(root, 'HEAD')).toBeNull()
    expect(() => loadQualityGateAtRef(root, 'origin/missing')).toThrow(/ref base/)
  })
})
