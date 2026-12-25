import {execFileSync, spawnSync} from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {afterEach, beforeEach, describe, expect, it} from 'vitest'
import {defaultWorkspaceGit} from '../src/lib/workspace'

// CYAU-384 — a round that stops in the middle of a merge leaves its folder on the ticket branch. `git checkout
// --detach` refuses there, so every later attempt on that machine failed until none was left (seen on STRA-104).
describe('detachWorktree with real git', () => {
  let root: string
  let repo: string
  let old: string

  const git = (dir: string, ...args: string[]): string =>
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {cwd: dir, encoding: 'utf8'})
  const commit = (dir: string, content: string): void => {
    fs.writeFileSync(path.join(dir, 'file.txt'), content)
    git(dir, 'add', 'file.txt')
    git(dir, 'commit', '-qm', content)
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'detach-')))
    repo = path.join(root, 'repo')
    old = path.join(root, 'attempt-1')
    fs.mkdirSync(repo)
    git(repo, 'init', '-q', '-b', 'main')
    commit(repo, 'base')
    git(repo, 'worktree', 'add', '-q', '-b', 'ticket/ACME-1', old)
    commit(old, 'ticket')
    commit(repo, 'main')
  })

  afterEach(() => fs.rmSync(root, {recursive: true, force: true}))

  it('frees the branch of a folder left in the middle of a merge, keeping its files and the open merge', () => {
    expect(spawnSync('git', ['merge', 'main'], {cwd: old}).status).not.toBe(0)
    const before = {
      commit: git(old, 'rev-parse', 'HEAD'),
      status: git(old, 'status', '--porcelain'),
      file: fs.readFileSync(path.join(old, 'file.txt'), 'utf8'),
      merge: git(old, 'rev-parse', 'MERGE_HEAD'),
    }

    defaultWorkspaceGit().detachWorktree(old)

    expect(defaultWorkspaceGit().currentBranch(old)).toBeNull()
    expect({
      commit: git(old, 'rev-parse', 'HEAD'),
      status: git(old, 'status', '--porcelain'),
      file: fs.readFileSync(path.join(old, 'file.txt'), 'utf8'),
      merge: git(old, 'rev-parse', 'MERGE_HEAD'),
    }).toEqual(before)
    git(repo, 'worktree', 'add', '-q', path.join(root, 'attempt-2'), 'ticket/ACME-1')
    expect(git(repo, 'rev-parse', 'ticket/ACME-1')).toBe(before.commit)
  })

  it('keeps uncommitted and untracked files of an ordinary folder', () => {
    fs.writeFileSync(path.join(old, 'file.txt'), 'edited')
    fs.writeFileSync(path.join(old, 'new.txt'), 'new')

    defaultWorkspaceGit().detachWorktree(old)

    expect(defaultWorkspaceGit().currentBranch(old)).toBeNull()
    expect(git(old, 'status', '--porcelain')).toBe(' M file.txt\n?? new.txt\n')
  })
})
