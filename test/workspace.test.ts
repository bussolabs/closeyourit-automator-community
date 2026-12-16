import {spawn, spawnSync} from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {afterEach, beforeEach, describe, expect, it, vi} from 'vitest'
import {
  cloneUrl,
  composeManagedIgnore,
  defaultWorkspaceGit,
  folderHasLiveProcesses,
  type GitSpawnSync,
  inspectWorkspace,
  isNested,
  isSafeSegment,
  latestTicketWorktree,
  parseBranchHolders,
  planWorkspace,
  prepareWorkspace,
  remoteMatches,
  removeSandboxPlaceholders,
  removeStaleGitLocks,
  repositoryPath,
  resolveGhBinary,
  SANDBOX_PLACEHOLDER_PATHS,
  splitRepo,
  ticketBranch,
  ticketWorktreeAttempt,
  worktreePath,
} from '../src/lib/workspace'
import {AutomatorError, ErrorCodes} from '../src/errors/error-codes'

// CYAU-281 — every preparation reserves an attempt number in the state directory: never the operator's.
let attemptsState: string
const savedStateDir = process.env.AUTOMATOR_STATE_DIR
beforeEach(() => {
  attemptsState = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-ws-state-'))
  process.env.AUTOMATOR_STATE_DIR = attemptsState
})
afterEach(() => {
  if (savedStateDir === undefined) delete process.env.AUTOMATOR_STATE_DIR
  else process.env.AUTOMATOR_STATE_DIR = savedStateDir
  fs.rmSync(attemptsState, {recursive: true, force: true})
})

describe('isSafeSegment', () => {
  it('accepts a simple name / with dots / with dashes', () => {
    expect(isSafeSegment('widget')).toBe(true)
    expect(isSafeSegment('my.repo')).toBe(true)
    expect(isSafeSegment('CYAU-11')).toBe(true)
  })

  it('rejects empty, "." and ".." (path traversal)', () => {
    expect(isSafeSegment('')).toBe(false)
    expect(isSafeSegment('.')).toBe(false)
    expect(isSafeSegment('..')).toBe(false)
  })

  it('rejects path separators and null bytes', () => {
    expect(isSafeSegment('a/b')).toBe(false)
    expect(isSafeSegment('a\\b')).toBe(false)
    expect(isSafeSegment('a\0b')).toBe(false)
  })

  it('rejects hostile keys (prototype pollution)', () => {
    expect(isSafeSegment('__proto__')).toBe(false)
    expect(isSafeSegment('prototype')).toBe(false)
    expect(isSafeSegment('constructor')).toBe(false)
  })
})

describe('splitRepo', () => {
  it('divide owner/repo', () => {
    expect(splitRepo('acme/widget')).toEqual({owner: 'acme', repo: 'widget'})
  })

  it('rejects without slash or with more than two segments', () => {
    expect(() => splitRepo('acme')).toThrow(AutomatorError)
    expect(() => splitRepo('acme/widget/extra')).toThrow(AutomatorError)
  })

  it('rejects a hostile segment (traversal)', () => {
    const err = (() => {
      try {
        splitRepo('acme/..')
      } catch (e) {
        return e
      }
    })()
    expect((err as AutomatorError).code).toBe(ErrorCodes.Workspace.unsafeSegment)
  })
})

describe('repositoryPath / worktreePath / ticketBranch / cloneUrl', () => {
  it('repositoryPath compone <base>/<owner>/<repo>', () => {
    expect(repositoryPath('acme/widget', '/data/repositories')).toBe('/data/repositories/acme/widget')
  })

  it('worktreePath compone <base>/<project>/<ticket>', () => {
    expect(worktreePath('CYAU', 'CYAU-11', '/data/worktrees')).toBe('/data/worktrees/CYAU/CYAU-11')
  })

  // CYAU-281 — one folder per attempt: the ticket code plus the attempt number.
  it('worktreePath with an attempt compone <base>/<project>/<ticket>-<n>', () => {
    expect(worktreePath('CYAU', 'CYAU-11', '/data/worktrees', 3)).toBe('/data/worktrees/CYAU/CYAU-11-3')
    expect(() => worktreePath('CYAU', 'CYAU-11', '/w', 0)).toThrow(AutomatorError)
    expect(() => worktreePath('CYAU', 'CYAU-11', '/w', 1.5)).toThrow(AutomatorError)
  })

  it('worktreePath rejects unsafe project/ticket', () => {
    expect(() => worktreePath('..', 'CYAU-11', '/w')).toThrow(AutomatorError)
    expect(() => worktreePath('CYAU', 'a/b', '/w')).toThrow(AutomatorError)
  })

  it('ticketWorktreeAttempt recognizes only the folders of this ticket under the base', () => {
    expect(ticketWorktreeAttempt('CYAU', 'CYAU-11', '/w/CYAU/CYAU-11-4', '/w')).toBe(4)
    expect(ticketWorktreeAttempt('CYAU', 'CYAU-11', '/w/CYAU/CYAU-11', '/w')).toBe(0)
    // Another ticket whose code starts the same way, a non-number, a leading zero, another project, another base.
    expect(ticketWorktreeAttempt('CYAU', 'CYAU-11', '/w/CYAU/CYAU-112', '/w')).toBeNull()
    expect(ticketWorktreeAttempt('CYAU', 'CYAU-11', '/w/CYAU/CYAU-11-x', '/w')).toBeNull()
    expect(ticketWorktreeAttempt('CYAU', 'CYAU-11', '/w/CYAU/CYAU-11-01', '/w')).toBeNull()
    expect(ticketWorktreeAttempt('CYAU', 'CYAU-11', '/w/CYRA/CYAU-11-1', '/w')).toBeNull()
    expect(ticketWorktreeAttempt('CYAU', 'CYAU-11', '/elsewhere/CYAU/CYAU-11-1', '/w')).toBeNull()
    expect(ticketWorktreeAttempt('CYAU', 'CYAU-11', '/w/CYAU/CYAU-11-1/sub', '/w')).toBeNull()
  })

  it('ticketWorktreeAttempt accepts a folder reported through the real path of a symlinked base', () => {
    const real = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-ws-real-'))
    const link = `${real}-link`
    fs.mkdirSync(path.join(real, 'CYAU'))
    fs.symlinkSync(real, link)
    try {
      expect(ticketWorktreeAttempt('CYAU', 'CYAU-11', path.join(real, 'CYAU', 'CYAU-11-2'), link)).toBe(2)
    } finally {
      // unlink, not rmSync: some Node versions follow the link to the directory and refuse it (EISDIR).
      fs.unlinkSync(link)
      fs.rmSync(real, {recursive: true, force: true})
    }
  })

  it('latestTicketWorktree finds the highest attempt on disk, else the folder of earlier releases', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-ws-latest-'))
    try {
      expect(latestTicketWorktree('CYAU', 'CYAU-11', base)).toBe(path.join(base, 'CYAU', 'CYAU-11'))
      for (const name of ['CYAU-11', 'CYAU-11-2', 'CYAU-11-10', 'CYAU-112-40', 'CYAU-11-x']) {
        fs.mkdirSync(path.join(base, 'CYAU', name), {recursive: true})
      }
      expect(latestTicketWorktree('CYAU', 'CYAU-11', base)).toBe(path.join(base, 'CYAU', 'CYAU-11-10'))
    } finally {
      fs.rmSync(base, {recursive: true, force: true})
    }
  })

  it('ticketBranch → ticket/<ticket>, rejects unsafe tickets', () => {
    expect(ticketBranch('CYAU-11')).toBe('ticket/CYAU-11')
    expect(() => ticketBranch('..')).toThrow(AutomatorError)
  })

  it('cloneUrl deriva l’URL HTTPS GitHub', () => {
    expect(cloneUrl('acme/widget')).toBe('https://github.com/acme/widget.git')
  })
})

describe('remoteMatches', () => {
  it('canonicalizes GitHub HTTPS and SSH against the expected full_name', () => {
    expect(remoteMatches('https://github.com/Acme/Widget.git', 'acme/widget')).toBe(true)
    expect(remoteMatches('git@github.com:acme/widget.git', 'acme/widget')).toBe(true)
    expect(remoteMatches('git@github.com:other/widget.git', 'acme/widget')).toBe(false)
    expect(remoteMatches('git@github.com:acme/widget.git', 'acme/widget', 'https://github.com/acme/widget.git')).toBe(true)
    expect(remoteMatches('git@github.com:acme/widget.git', 'acme/widget', 'https://github.com/other/widget.git')).toBe(false)
  })

  it('recognizes a declared SSH alias pointing to GitHub', () => {
    expect(remoteMatches('git@github-lavoro:Acme/Widget.git', 'acme/widget', undefined, new Set(['github-lavoro']))).toBe(true)
    expect(remoteMatches('git@github-lavoro:other/widget.git', 'acme/widget', undefined, new Set(['github-lavoro']))).toBe(false)
  })

  it('for an explicit local mirror requires the same URL without confusing it with the full_name', () => {
    expect(remoteMatches('/tmp/mirror.git', 'acme/widget', '/tmp/mirror.git')).toBe(true)
    expect(remoteMatches('/tmp/altro.git', 'acme/widget', '/tmp/mirror.git')).toBe(false)
    expect(remoteMatches('https://github.com/acme/widget.git', 'acme/widget', '/tmp/mirror.git')).toBe(false)
  })
})

describe('isNested', () => {
  it('equal paths → nested', () => {
    expect(isNested('/d/a', '/d/a')).toBe(true)
  })

  it('one inside the other (in both directions) → nested', () => {
    expect(isNested('/d/repo', '/d/repo/wt')).toBe(true)
    expect(isNested('/d/repo/wt', '/d/repo')).toBe(true)
  })

  it('siblings or unrelated → not nested', () => {
    expect(isNested('/d/repositories/a/b', '/d/worktrees/x/y')).toBe(false)
    expect(isNested('/d/repo', '/e/wt')).toBe(false)
  })
})

describe('planWorkspace', () => {
  const state = (o: Partial<Parameters<typeof planWorkspace>[0]> = {}): Parameters<typeof planWorkspace>[0] => ({
    repoExists: false,
    repoIsGit: false,
    worktreeExists: false,
    worktreeIsGit: false,
    ...o,
  })

  it('nothing exists → clone + add', () => {
    expect(planWorkspace(state())).toEqual({repoAction: 'clone', worktreeAction: 'add'})
  })

  it('git repo present, worktree missing → reuse + add', () => {
    expect(planWorkspace(state({repoExists: true, repoIsGit: true}))).toEqual({repoAction: 'reuse', worktreeAction: 'add'})
  })

  it('git repo and worktree present → reuse + reuse (idempotent)', () => {
    expect(planWorkspace(state({repoExists: true, repoIsGit: true, worktreeExists: true, worktreeIsGit: true}))).toEqual({
      repoAction: 'reuse',
      worktreeAction: 'reuse',
    })
  })

  it('repository path occupied by non-git → error, not overwritten', () => {
    const err = (() => {
      try {
        planWorkspace(state({repoExists: true, repoIsGit: false}))
      } catch (e) {
        return e
      }
    })()
    expect((err as AutomatorError).code).toBe(ErrorCodes.Workspace.occupied)
  })

  it('worktree path occupied by non-git → error, not overwritten', () => {
    expect(() => planWorkspace(state({worktreeExists: true, worktreeIsGit: false}))).toThrow(AutomatorError)
  })

  // CYAU-281 — a new attempt never reuses a folder: whatever is there belongs to another attempt.
  it('a fresh attempt folder that already exists → error, never reused', () => {
    expect(planWorkspace(state({repoExists: true, repoIsGit: true}), true)).toEqual({repoAction: 'reuse', worktreeAction: 'add'})
    expect(() => planWorkspace(state({repoExists: true, repoIsGit: true, worktreeExists: true, worktreeIsGit: true}), true))
      .toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.occupied}))
  })
})

// Fake Git recording the calls: isolates the orchestration (default URL/branch) from the real git.
type FakeGitProbe = {
  git: import('../src/lib/workspace').WorkspaceGit
  clones: Array<{url: string; dest: string}>
  worktrees: Array<{repoDir: string; worktreeDir: string; branch: string; createBranch: boolean; startPoint?: string}>
  fetched: string[]
  asked: string[]
  defaultBranchReads: number
  aligned: Array<{worktreeDir: string; branch: string}>
  localConfig: Map<string, string>
  managedIgnore: string[]
  trusted: string[]
  detached: string[]
  pruned: string[]
}

function fakeGit(
  state: Partial<import('../src/lib/workspace').WorkspaceState> & {
    localConfig?: Record<string, string>
    hasBranch?: boolean
    fetchFails?: boolean
    defaultRemoteBranch?: string | null
    ghBinary?: string | null
    alignFails?: boolean
    /** Worktree folders already on disk (git checkouts); the repository follows repoExists/repoIsGit. */
    folders?: string[]
    /** Folders git reports as holding the ticket branch. */
    holders?: string[]
    /** Folders where a live process works. */
    busy?: string[]
    /** CYAU-311 — what the server names for the base ref; `throws` simulates a failing question. */
    remoteCommit?: string | null | 'throws'
  } = {},
): FakeGitProbe {
  const clones: Array<{url: string; dest: string}> = []
  const worktrees: Array<{repoDir: string; worktreeDir: string; branch: string; createBranch: boolean; startPoint?: string}> = []
  const fetched: string[] = []
  const aligned: Array<{worktreeDir: string; branch: string}> = []
  const localConfig = new Map<string, string>(Object.entries(state.localConfig ?? {}))
  const managedIgnore: string[] = []
  const trusted: string[] = []
  const detached: string[] = []
  const pruned: string[] = []
  const isRepo = (p: string): boolean => p.startsWith('/r/') || p.startsWith('/data/repositories/')
  const folders = new Set(state.folders ?? [])
  const asked: string[] = []
  // Annotated so the inner callbacks keep the WorkspaceGit parameter types (noImplicitAny).
  const probe: FakeGitProbe = {
    clones,
    worktrees,
    fetched,
    asked,
    defaultBranchReads: 0,
    aligned,
    localConfig,
    managedIgnore,
    trusted,
    detached,
    pruned,
    git: {
      ghBinary: () => (state.ghBinary === undefined ? '/usr/bin/gh' : state.ghBinary),
      exists: (p) => isRepo(p) ? state.repoExists ?? false : folders.has(p),
      isGitCheckout: (p) => isRepo(p) ? state.repoIsGit ?? false : folders.has(p),
      branchHolders: () => state.holders ?? [],
      folderInUse: (dir) => (state.busy ?? []).includes(dir),
      detachWorktree: (dir) => { detached.push(dir) },
      pruneWorktrees: (repoDir) => { pruned.push(repoDir) },
      clone: (url, dest) => clones.push({url, dest}),
      hasBranch: () => state.hasBranch ?? false,
      fetchOrigin: (repoDir) => {
        if (state.fetchFails) throw new Error('rete giù')
        fetched.push(repoDir)
      },
      defaultRemoteBranch: () => {
        probe.defaultBranchReads++
        return state.defaultRemoteBranch === undefined ? 'origin/main' : state.defaultRemoteBranch
      },
      remoteCommit: (_repoDir, ref) => {
        asked.push(ref)
        if (state.remoteCommit === 'throws') throw new Error('server muto')
        return state.remoteCommit === undefined ? SERVER_COMMIT : state.remoteCommit
      },
      addWorktree: (repoDir, worktreeDir, branch, createBranch, startPoint) =>
        worktrees.push({repoDir, worktreeDir, branch, createBranch, startPoint}),
      alignTicketBranch: (worktreeDir, branch) => {
        if (state.alignFails) throw new AutomatorError(ErrorCodes.Workspace.diverged, 'conflitto', 1)
        aligned.push({worktreeDir, branch})
        return 'up-to-date'
      },
      remoteUrl: () => 'https://github.com/acme/widget.git',
      worktreeInfo: () => ({branch: 'ticket/CYAU-11', detached: false}),
      currentBranch: () => 'ticket/CYAU-11',
      localConfig: (_repoDir, key) => localConfig.get(key) ?? null,
      setLocalConfig: (_repoDir, key, value) => { localConfig.set(key, value) },
      ensureManagedIgnore: (repoDir) => { managedIgnore.push(repoDir) },
      trustToolConfig: (worktreeDir) => { trusted.push(worktreeDir) },
    },
  }
  return probe
}

// CYAU-311 — the commit the fake server names for the base branch, and the one a run already keeps.
const SERVER_COMMIT = '1'.repeat(40)
const KEPT_COMMIT = '2'.repeat(40)

describe('composeManagedIgnore (CYAU-142)', () => {
  const BEGIN = '# >>> closeyourit-automator (CYAU-142) — dependency install output, non committare >>>'
  const END = '# <<< closeyourit-automator (CYAU-142) <<<'
  // Only unambiguous patterns: never names a project could version as source (no /gems/,
  // /cache/, /specifications/, /extensions/ — they would hide new legitimate files in same-named dirs).
  // CYAU-298 — plus the folder of the ticket's images the machine downloads for the session.
  const patterns = ['/.bundle/', '/vendor/bundle/', 'node_modules/', '__pycache__/', '*.gem', '/.closeyourit-images/']

  it('on missing file composes the managed block with the unambiguous dependency-install patterns', () => {
    const {content, changed} = composeManagedIgnore(null)
    expect(changed).toBe(true)
    for (const p of patterns) expect(content).toContain(p)
    expect(content).not.toContain('/gems/')
    expect(content).not.toContain('/cache/')
    expect(content.endsWith('\n')).toBe(true)
  })

  it('appends at the end PRESERVING the hand-written lines', () => {
    const {content, changed} = composeManagedIgnore('# mia regola\n*.log\n')
    expect(changed).toBe(true)
    expect(content).toContain('# mia regola')
    expect(content).toContain('*.log')
    expect(content).toContain('node_modules/')
  })

  it('is idempotent: reapplying it on its own output changes nothing', () => {
    const first = composeManagedIgnore(null)
    const second = composeManagedIgnore(first.content)
    expect(second.changed).toBe(false)
    expect(second.content).toBe(first.content)
  })

  it('appends a line break if the existing file does not end with a newline', () => {
    const {content} = composeManagedIgnore('*.log')
    expect(content).toContain('*.log\n')
    expect(content).toContain('node_modules/')
  })

  it('replaces in place a managed block of a previous version, without touching the rest', () => {
    const stale = `coda utente\n${BEGIN}\n/vecchio/\n${END}\n`
    const {content, changed} = composeManagedIgnore(stale)
    expect(changed).toBe(true)
    expect(content).toContain('coda utente')
    expect(content).not.toContain('/vecchio/')
    expect(content).toContain('node_modules/')
  })

  // Regression (Codex review): a TRUNCATED block (start marker without the end one) must not, at the
  // next repair, make the user rules disappear. With the old logic the first marker paired
  // with the end marker of the just-appended block, swallowing everything in between.
  it('a truncated block converges without swallowing the user rules over two passes', () => {
    const troncato = `REGOLA_UTENTE_PRIMA\n*.log\n${BEGIN}\n/orfano/\n`
    const first = composeManagedIgnore(troncato)
    const second = composeManagedIgnore(first.content)
    // idempotent and convergent
    expect(second.changed).toBe(false)
    expect(second.content).toBe(first.content)
    // the rules written BEFORE the marker stay, the block appears only once
    expect(second.content).toContain('REGOLA_UTENTE_PRIMA')
    expect(second.content).toContain('*.log')
    expect(second.content.match(new RegExp(BEGIN.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'))?.length).toBe(1)
  })
})

describe('prepareWorkspace (orchestration with fake git)', () => {
  // CYAU-373 — tools installed through mise (gh among them) refuse to start in a folder whose mise.toml is not
  // trusted: the ticket's worktree is trusted on every attempt, not only the reference checkout.
  it('trusts the tool config of the ticket worktree', () => {
    const f = fakeGit()
    prepareWorkspace(
      {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/r', worktreesBase: '/w'},
      f.git,
    )
    expect(f.trusted).toEqual(['/w/ACME/CYAU-11-1'])
  })

  it('applies the managed ignore to the repository (DoD CYAU-142)', () => {
    const f = fakeGit()
    prepareWorkspace(
      {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/r', worktreesBase: '/w'},
      f.git,
    )
    expect(f.managedIgnore).toEqual(['/r/acme/widget'])
  })

  it('without explicit URL derives the HTTPS URL from owner/repo; without branch uses ticket/<ticket>', () => {
    const f = fakeGit()
    const res = prepareWorkspace(
      {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/data/repositories', worktreesBase: '/data/worktrees'},
      f.git,
    )

    expect(f.clones).toEqual([{url: 'https://github.com/acme/widget.git', dest: '/data/repositories/acme/widget'}])
    expect(f.worktrees).toEqual([
      {
        repoDir: '/data/repositories/acme/widget',
        worktreeDir: '/data/worktrees/ACME/CYAU-11-1',
        branch: 'ticket/CYAU-11',
        createBranch: true,
        startPoint: 'origin/main',
      },
    ])
    expect(res.branch).toBe('ticket/CYAU-11')
  })

  // The defect: `git worktree add -b <branch> <dir>` without a start point uses the repository HEAD,
  // which in the reference clone is the LOCAL `main` — and nobody advances that one. When it was
  // discovered it was four days and 165 commits behind, and realigning it by hand is not enough: after a single
  // release it is behind again. The assistant thus worked on an old snapshot.
  describe('the ticket branch starts from the remote, not from the local HEAD', () => {
    it('updates the refs and starts from the remote default branch', () => {
      const f = fakeGit()
      prepareWorkspace(
        {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/r', worktreesBase: '/w'},
        f.git,
      )

      expect(f.fetched).toEqual(['/r/acme/widget'])
      expect(f.worktrees[0].startPoint).toBe('origin/main')
    })

    it('respects a default branch other than main', () => {
      const f = fakeGit({defaultRemoteBranch: 'origin/trunk'})
      prepareWorkspace(
        {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/r', worktreesBase: '/w'},
        f.git,
      )

      expect(f.worktrees[0].startPoint).toBe('origin/trunk')
    })

    // Fail-closed: without a start point it would silently fall back on exactly the behaviour this
    // change exists to remove, and it is a defect that is invisible until it does damage.
    it('without a resolvable default branch it stops instead of guessing', () => {
      const f = fakeGit({defaultRemoteBranch: null})

      expect(() => prepareWorkspace(
        {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/r', worktreesBase: '/w'},
        f.git,
      )).toThrow(AutomatorError)
      expect(f.worktrees).toEqual([])
    })

    // The fetch instead is tolerant: falling back on slightly old refs stays much better than the local `main`,
    // and stopping every run for a network blip would be worse than the disease.
    it('a network outage does not block the run: it still starts from the remote-tracking ref', () => {
      const f = fakeGit({fetchFails: true})
      prepareWorkspace(
        {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/r', worktreesBase: '/w'},
        f.git,
      )

      expect(f.fetched).toEqual([])
      expect(f.worktrees[0].startPoint).toBe('origin/main')
    })

    // Resuming a run: the branch already exists and is reused, without a start point — that would move work
    // already done. But it is fetched and aligned (CYAU-270): someone else may have pushed on it meanwhile.
    it('an already existing branch is reused without start point, fetched and aligned with GitHub', () => {
      const f = fakeGit({hasBranch: true})
      prepareWorkspace(
        {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/r', worktreesBase: '/w'},
        f.git,
      )

      expect(f.worktrees[0]).toMatchObject({createBranch: false, startPoint: undefined})
      expect(f.fetched).toEqual(['/r/acme/widget'])
      expect(f.aligned).toEqual([{worktreeDir: '/w/ACME/CYAU-11-1', branch: 'ticket/CYAU-11'}])
    })

    it('a continued attempt folder is fetched and aligned, never recreated', () => {
      const f = fakeGit({repoExists: true, repoIsGit: true, folders: ['/w/ACME/CYAU-11-1']})
      const res = prepareWorkspace(
        {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/r', worktreesBase: '/w', worktree: '/w/ACME/CYAU-11-1'},
        f.git,
      )

      expect(res.worktreeAction).toBe('reuse')
      expect(f.worktrees).toEqual([])
      expect(f.fetched).toEqual(['/r/acme/widget'])
      expect(f.aligned).toEqual([{worktreeDir: '/w/ACME/CYAU-11-1', branch: 'ticket/CYAU-11'}])
    })

    it('a resumed branch is still aligned when the network does not answer (last known GitHub state)', () => {
      const f = fakeGit({repoExists: true, repoIsGit: true, fetchFails: true})
      prepareWorkspace(
        {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/r', worktreesBase: '/w'},
        f.git,
      )

      expect(f.aligned).toHaveLength(1)
    })

    it('a branch that cannot be aligned stops the preparation with its own reason', () => {
      const f = fakeGit({repoExists: true, repoIsGit: true, alignFails: true})

      expect(() => prepareWorkspace(
        {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/r', worktreesBase: '/w'},
        f.git,
      )).toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.diverged}))
    })
  })

  // CYAU-281 — every new attempt gets a new folder with a number never used before for the ticket.
  describe('one folder per attempt', () => {
    const input = {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/r', worktreesBase: '/w'}

    it('consecutive attempts get consecutive numbers, recorded in the registry', () => {
      const f = fakeGit({repoExists: true, repoIsGit: true})
      expect(prepareWorkspace(input, f.git).worktreePath).toBe('/w/ACME/CYAU-11-1')
      expect(prepareWorkspace(input, f.git).worktreePath).toBe('/w/ACME/CYAU-11-2')
      expect(JSON.parse(fs.readFileSync(path.join(attemptsState, 'worktree-attempts', 'ACME__CYAU-11.json'), 'utf8')))
        .toMatchObject({project: 'ACME', ticket: 'CYAU-11', last: 2})
    })

    it('a number whose folder is already on disk is skipped, and no existing folder is reused', () => {
      const f = fakeGit({repoExists: true, repoIsGit: true, folders: ['/w/ACME/CYAU-11-1', '/w/ACME/CYAU-11-2']})
      const res = prepareWorkspace(input, f.git)

      expect(res.worktreePath).toBe('/w/ACME/CYAU-11-3')
      expect(res.worktreeAction).toBe('add')
      expect(f.worktrees.map((entry) => entry.worktreeDir)).toEqual(['/w/ACME/CYAU-11-3'])
    })

    it('a number never comes back, even after its folder is gone', () => {
      prepareWorkspace(input, fakeGit({repoExists: true, repoIsGit: true}).git)
      // The folder of attempt 1 no longer exists on disk: the next attempt is still 2.
      expect(prepareWorkspace(input, fakeGit({repoExists: true, repoIsGit: true}).git).worktreePath).toBe('/w/ACME/CYAU-11-2')
    })

    it('an unreadable registry stops the attempt with its reason instead of restarting from 1', () => {
      fs.mkdirSync(path.join(attemptsState, 'worktree-attempts'), {recursive: true})
      fs.writeFileSync(path.join(attemptsState, 'worktree-attempts', 'ACME__CYAU-11.json'), '{rovinato')
      const f = fakeGit({repoExists: true, repoIsGit: true})

      expect(() => prepareWorkspace(input, f.git)).toThrowError(expect.objectContaining({
        code: ErrorCodes.Workspace.attemptsUnreadable,
        message: expect.stringContaining('unreadable'),
      }))
      expect(f.worktrees).toEqual([])
    })

    it('the inspection only looks at the next number: it reserves nothing', () => {
      const f = fakeGit({repoExists: true, repoIsGit: true})
      expect(inspectWorkspace(input, f.git)).toMatchObject({worktreePath: '/w/ACME/CYAU-11-1', worktreeAction: 'add'})
      expect(inspectWorkspace(input, f.git).worktreePath).toBe('/w/ACME/CYAU-11-1')
      expect(fs.existsSync(path.join(attemptsState, 'worktree-attempts'))).toBe(false)
    })

    it('the previous attempt lets go of the branch and keeps its files; the new folder starts from the branch', () => {
      const f = fakeGit({
        repoExists: true, repoIsGit: true, hasBranch: true,
        folders: ['/w/ACME/CYAU-11', '/w/ACME/CYAU-11-1'], holders: ['/w/ACME/CYAU-11-1'],
      })
      const res = prepareWorkspace(input, f.git)

      expect(res.worktreePath).toBe('/w/ACME/CYAU-11-2')
      expect(f.detached).toEqual(['/w/ACME/CYAU-11-1'])
      expect(f.pruned).toEqual([])
      expect(f.worktrees).toEqual([
        {repoDir: '/r/acme/widget', worktreeDir: '/w/ACME/CYAU-11-2', branch: 'ticket/CYAU-11', createBranch: false, startPoint: undefined},
      ])
    })

    it('the folder of an earlier release lets go of the branch too', () => {
      const f = fakeGit({repoExists: true, repoIsGit: true, hasBranch: true, folders: ['/w/ACME/CYAU-11'], holders: ['/w/ACME/CYAU-11']})
      expect(prepareWorkspace(input, f.git).worktreePath).toBe('/w/ACME/CYAU-11-1')
      expect(f.detached).toEqual(['/w/ACME/CYAU-11'])
    })

    it('a session still working in the previous folder stops the new attempt and leaves that folder alone', () => {
      const f = fakeGit({
        repoExists: true, repoIsGit: true, hasBranch: true,
        folders: ['/w/ACME/CYAU-11-1'], holders: ['/w/ACME/CYAU-11-1'], busy: ['/w/ACME/CYAU-11-1'],
      })

      expect(() => prepareWorkspace(input, f.git)).toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.busy}))
      expect(f.detached).toEqual([])
      expect(f.worktrees).toEqual([])
    })

    it('a branch held by a folder that is not this ticket\'s is never taken from it', () => {
      const f = fakeGit({repoExists: true, repoIsGit: true, hasBranch: true, folders: ['/elsewhere/x'], holders: ['/elsewhere/x']})

      expect(() => prepareWorkspace(input, f.git)).toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.mismatch}))
      expect(f.detached).toEqual([])
    })

    it('a registered folder deleted by hand is forgotten (metadata only) instead of blocking the branch', () => {
      const f = fakeGit({repoExists: true, repoIsGit: true, hasBranch: true, holders: ['/w/ACME/CYAU-11']})
      prepareWorkspace(input, f.git)

      expect(f.pruned).toEqual(['/r/acme/widget'])
      expect(f.detached).toEqual([])
      expect(f.worktrees.map((entry) => entry.worktreeDir)).toEqual(['/w/ACME/CYAU-11-1'])
    })

    it('continuing refuses a folder that is not this ticket\'s, and one that no longer exists', () => {
      const f = fakeGit({repoExists: true, repoIsGit: true})
      expect(() => prepareWorkspace({...input, worktree: '/w/ACME/CYAU-12-1'}, f.git))
        .toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.mismatch}))
      expect(() => prepareWorkspace({...input, worktree: '/w/ACME/CYAU-11-4'}, f.git))
        .toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.mismatch, message: expect.stringContaining('no longer exists')}))
      expect(f.worktrees).toEqual([])
    })
  })

  // CYAU-311 — the local `origin/<default>` can be rewritten by an agent session working on the same repository:
  // the trusted base is asked to the server, and a new ticket branch never starts from the local ref.
  describe('the trusted base commit comes from the server, not from the local copy', () => {
    const request = {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/r', worktreesBase: '/w', base: 'origin/main'}

    it('after the fetch it asks the server and returns the confirmed commit', () => {
      const f = fakeGit({repoExists: true, repoIsGit: true})

      const res = prepareWorkspace(request, f.git)

      expect(f.fetched).toEqual(['/r/acme/widget'])
      expect(f.asked).toEqual(['origin/main'])
      expect(res.confirmedBase).toBe(SERVER_COMMIT)
    })

    it('a new ticket branch starts from the confirmed commit, without reading the local ref', () => {
      const f = fakeGit()

      prepareWorkspace(request, f.git)

      expect(f.worktrees[0]).toMatchObject({createBranch: true, startPoint: SERVER_COMMIT})
      expect(f.defaultBranchReads).toBe(0)
    })

    it('a commit already kept by the run wins over a new answer of the server', () => {
      const f = fakeGit()

      const res = prepareWorkspace({...request, pinnedBase: KEPT_COMMIT}, f.git)

      expect(f.worktrees[0].startPoint).toBe(KEPT_COMMIT)
      expect(res.confirmedBase).toBe(SERVER_COMMIT)
    })

    it('a failed fetch gives birth to no trusted point: the server is not even asked', () => {
      const f = fakeGit({repoExists: true, repoIsGit: true, hasBranch: true, fetchFails: true})

      const res = prepareWorkspace(request, f.git)

      expect(f.asked).toEqual([])
      expect(res.confirmedBase).toBeNull()
    })

    for (const [name, remoteCommit] of [
      ['does not answer', 'throws'],
      ['names nothing', null],
      ['names something that is not a commit id', 'refs/heads/main'],
    ] as const) {
      it(`a server that ${name} confirms nothing`, () => {
        const f = fakeGit({repoExists: true, repoIsGit: true, hasBranch: true, remoteCommit})

        expect(prepareWorkspace(request, f.git).confirmedBase).toBeNull()
      })
    }

    it('without a kept or confirmed commit a new branch is not created from the local copy', () => {
      const f = fakeGit({fetchFails: true})

      expect(() => prepareWorkspace(request, f.git))
        .toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.untrustedBase}))
      expect(f.worktrees).toEqual([])
      expect(f.defaultBranchReads).toBe(0)
    })

    it('with the server mute a new branch starts from the commit the run keeps', () => {
      const f = fakeGit({fetchFails: true})

      prepareWorkspace({...request, pinnedBase: KEPT_COMMIT}, f.git)

      expect(f.worktrees[0].startPoint).toBe(KEPT_COMMIT)
    })

    it('a resumed branch with the server mute is prepared and says no commit was confirmed', () => {
      const f = fakeGit({hasBranch: true, remoteCommit: 'throws'})

      const res = prepareWorkspace(request, f.git)

      expect(f.worktrees[0]).toMatchObject({createBranch: false, startPoint: undefined})
      expect(res.worktreePath).toBe('/w/ACME/CYAU-11-1')
      expect(res.confirmedBase).toBeNull()
    })

    it('without a base asked for, the preparation keeps its previous behaviour', () => {
      const f = fakeGit()

      const res = prepareWorkspace({...request, base: undefined}, f.git)

      expect(f.asked).toEqual([])
      expect(res).not.toHaveProperty('confirmedBase')
      expect(f.worktrees[0].startPoint).toBe('origin/main')
    })
  })

  it('explicit branch is propagated to addWorktree', () => {
    const f = fakeGit()
    prepareWorkspace(
      {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', branch: 'ticket/custom', url: 'file:///x', reposBase: '/r', worktreesBase: '/w'},
      f.git,
    )

    expect(f.clones[0].url).toBe('file:///x')
    expect(f.worktrees[0].branch).toBe('ticket/custom')
  })

  // In agent sessions `GIT_CONFIG_GLOBAL` is emptied, so `~/.gitconfig` — where the credential
  // helper lives — is invisible: the agent implemented and committed, then "git push has no working credential" and the
  // delivery was lost. The LOCAL config is the only one git still reads in there.
  it('leaves the repository able to publish: helper and postBuffer in the local config', () => {
    const f = fakeGit({repoExists: false, repoIsGit: false})

    prepareWorkspace(
      {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/data/repositories', worktreesBase: '/data/worktrees'},
      f.git,
    )

    expect(f.localConfig.get('credential.https://github.com.helper')).toMatch(/^!\S*gh auth git-credential$/)
    expect(f.localConfig.get('http.postBuffer')).toBe(String(512 * 1024 * 1024))
  })

  // CYRA-914 D5: the lookup of `gh` is injected, so the test no longer depends on the machine running it.
  it('writes no credential helper when gh cannot be found, rather than a broken one', () => {
    const f = fakeGit({repoExists: false, repoIsGit: false, ghBinary: null})

    prepareWorkspace(
      {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/data/repositories', worktreesBase: '/data/worktrees'},
      f.git,
    )

    expect(f.localConfig.has('credential.https://github.com.helper')).toBe(false)
    expect(f.localConfig.get('http.postBuffer')).toBe(String(512 * 1024 * 1024))
  })

  // Older releases followed the mise shim to the mise binary and wrote this helper: it answers
  // nothing, so every push failed. It is ours and broken, never a hand-made choice: repair it.
  it('repairs the helper an older release wrote through the mise shim', () => {
    const f = fakeGit({
      repoExists: true, repoIsGit: true,
      localConfig: {'credential.https://github.com.helper': '!/home/u/.local/bin/mise auth git-credential'},
    })

    prepareWorkspace(
      {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/data/repositories', worktreesBase: '/data/worktrees'},
      f.git,
    )

    expect(f.localConfig.get('credential.https://github.com.helper')).toBe('!/usr/bin/gh auth git-credential')
  })

  it('does not overwrite a configuration already chosen by hand', () => {
    const f = fakeGit({
      repoExists: true, repoIsGit: true,
      localConfig: {'credential.https://github.com.helper': '!custom-helper'},
    })

    prepareWorkspace(
      {fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', reposBase: '/data/repositories', worktreesBase: '/data/worktrees'},
      f.git,
    )

    expect(f.localConfig.get('credential.https://github.com.helper')).toBe('!custom-helper')
    // The keys not yet present are completed anyway.
    expect(f.localConfig.get('http.postBuffer')).toBe(String(512 * 1024 * 1024))
  })
})

/** A sandbox leftover as the host finds it: an empty regular file without write bits. */
function placeholder(dir: string, relative: string): void {
  fs.writeFileSync(path.join(dir, relative), '')
  fs.chmodSync(path.join(dir, relative), 0o444)
}

describe('removeSandboxPlaceholders (CYAU-367)', () => {
  let dir: string

  function git(args: string[]): void {
    const res = spawnSync('git', ['-C', dir, '-c', 'user.email=t@e.st', '-c', 'user.name=Test', ...args], {encoding: 'utf8'})
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} → ${res.stderr}`)
  }

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-placeholders-'))
    git(['init', '-q', '-b', 'main'])
    fs.writeFileSync(path.join(dir, 'README.md'), '# widget\n')
    git(['add', '.'])
    git(['commit', '-qm', 'init'])
    fs.mkdirSync(path.join(dir, '.claude'))
  })

  afterEach(() => {
    fs.rmSync(dir, {recursive: true, force: true})
  })

  it('deletes the empty, read-only, untracked files with a listed name, and only those', () => {
    placeholder(dir, '.bashrc')
    placeholder(dir, '.claude/settings.json')
    placeholder(dir, 'notes.txt')

    expect(removeSandboxPlaceholders(dir).sort()).toEqual(['.bashrc', '.claude/settings.json'])
    expect(fs.existsSync(path.join(dir, '.bashrc'))).toBe(false)
    expect(fs.existsSync(path.join(dir, '.claude/settings.json'))).toBe(false)
    expect(fs.existsSync(path.join(dir, 'notes.txt'))).toBe(true)
    expect(fs.existsSync(path.join(dir, '.claude'))).toBe(true)
  })

  // AC-4 — a real editor file with the same name stays, whether it has content or is versioned.
  it('keeps a file with content and a tracked file with the same names', () => {
    fs.writeFileSync(path.join(dir, '.vscode'), '{"editor.tabSize": 2}\n')
    fs.chmodSync(path.join(dir, '.vscode'), 0o444)
    fs.writeFileSync(path.join(dir, '.idea'), '')
    git(['add', '.idea'])
    git(['commit', '-qm', 'tracked editor file'])
    fs.chmodSync(path.join(dir, '.idea'), 0o444)

    expect(removeSandboxPlaceholders(dir)).toEqual([])
    expect(fs.readFileSync(path.join(dir, '.vscode'), 'utf8')).toContain('tabSize')
    expect(fs.existsSync(path.join(dir, '.idea'))).toBe(true)
  })

  it('keeps an empty file that can still be written', () => {
    fs.writeFileSync(path.join(dir, '.zshrc'), '')

    expect(removeSandboxPlaceholders(dir)).toEqual([])
    expect(fs.existsSync(path.join(dir, '.zshrc'))).toBe(true)
  })

  it('never follows a link nor deletes a folder', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-outside-'))
    try {
      placeholder(outside, 'target')
      fs.symlinkSync(path.join(outside, 'target'), path.join(dir, '.profile'))
      fs.mkdirSync(path.join(dir, '.vscode'))
      fs.chmodSync(path.join(dir, '.vscode'), 0o555)
      placeholder(outside, 'settings.json')
      fs.rmdirSync(path.join(dir, '.claude'))
      fs.symlinkSync(outside, path.join(dir, '.claude'))

      expect(removeSandboxPlaceholders(dir)).toEqual([])
      expect(fs.lstatSync(path.join(dir, '.profile')).isSymbolicLink()).toBe(true)
      expect(fs.existsSync(path.join(outside, 'target'))).toBe(true)
      expect(fs.lstatSync(path.join(dir, '.vscode')).isDirectory()).toBe(true)
      expect(fs.existsSync(path.join(outside, 'settings.json'))).toBe(true)
    } finally {
      fs.chmodSync(path.join(dir, '.vscode'), 0o755)
      fs.rmSync(outside, {recursive: true, force: true})
    }
  })

  it('deletes nothing when Git cannot say what is tracked', () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-nongit-'))
    try {
      placeholder(plain, '.bashrc')

      expect(removeSandboxPlaceholders(plain)).toEqual([])
      expect(fs.existsSync(path.join(plain, '.bashrc'))).toBe(true)
    } finally {
      fs.rmSync(plain, {recursive: true, force: true})
    }
  })

  it('does not throw on a missing folder', () => {
    expect(removeSandboxPlaceholders(path.join(dir, 'missing'))).toEqual([])
  })
})

// --- Real probes with real git on temporary local repositories (no network, no mock). ---
describe('prepareWorkspace / defaultWorkspaceGit (real git)', () => {
  let root: string
  let origin: string
  let reposBase: string
  let worktreesBase: string

  function git(args: string[]): void {
    const res = spawnSync('git', args, {encoding: 'utf8'})
    if (res.status !== 0) throw new Error(`git ${args.join(' ')} → ${res.stderr}`)
  }

  function currentBranch(dir: string): string {
    return spawnSync('git', ['-C', dir, 'rev-parse', '--abbrev-ref', 'HEAD'], {encoding: 'utf8'}).stdout.trim()
  }

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'automator-workspace-')))
    reposBase = path.join(root, 'repositories')
    worktreesBase = path.join(root, 'worktrees')
    // Local "origin" with a commit on the main branch: offline clone source.
    origin = path.join(root, 'origin')
    fs.mkdirSync(origin, {recursive: true})
    git(['-C', origin, 'init', '-q', '-b', 'main'])
    fs.writeFileSync(path.join(origin, 'README.md'), '# widget\n')
    git(['-C', origin, 'add', '.'])
    git(['-C', origin, '-c', 'user.email=t@e.st', '-c', 'user.name=Test', 'commit', '-qm', 'init'])
  })

  afterEach(async () => {
    // Let Vitest receive task updates between synchronous Git integration tests.
    await new Promise<void>(resolve => setImmediate(resolve))
    fs.rmSync(root, {recursive: true, force: true})
  })

  const prepare = (ticket: string, projectKey = 'ACME'): ReturnType<typeof prepareWorkspace> =>
    prepareWorkspace({fullName: 'acme/widget', projectKey, ticket, url: origin, reposBase, worktreesBase})

  // The same attempt resumed in its recorded folder (CYAU-281).
  const resume = (ticket: string, worktree: string): ReturnType<typeof prepareWorkspace> =>
    prepareWorkspace({fullName: 'acme/widget', projectKey: 'ACME', ticket, url: origin, reposBase, worktreesBase, worktree})

  it('missing checkout → clones the repo and creates the isolated worktree on the ticket branch', () => {
    const res = prepare('CYAU-11')

    expect(res.repoAction).toBe('clone')
    expect(res.worktreeAction).toBe('add')
    expect(res.repoPath).toBe(path.join(reposBase, 'acme', 'widget'))
    expect(res.worktreePath).toBe(path.join(worktreesBase, 'ACME', 'CYAU-11-1'))
    expect(res.branch).toBe('ticket/CYAU-11')
    expect(fs.existsSync(path.join(res.repoPath, '.git'))).toBe(true)
    expect(fs.existsSync(path.join(res.worktreePath, '.git'))).toBe(true)
    expect(fs.existsSync(path.join(res.worktreePath, 'README.md'))).toBe(true)
    expect(currentBranch(res.worktreePath)).toBe('ticket/CYAU-11')
  })

  // DoD CYAU-142: a `bundle install`/`npm install` with a path inside the worktree must not be
  // stageable, while legitimate code must. The managed `info/exclude` ignores only UNTRACKED files → no
  // false positive on the real work.
  it('the output of a dependency-install in the worktree is not stageable, the code is (managed info/exclude)', () => {
    const res = prepare('CYAU-142')

    const rel = spawnSync('git', ['-C', res.repoPath, 'rev-parse', '--git-path', 'info/exclude'], {encoding: 'utf8'}).stdout.trim()
    const excludePath = path.isAbsolute(rel) ? rel : path.join(res.repoPath, rel)
    expect(fs.readFileSync(excludePath, 'utf8')).toContain('node_modules/')

    fs.mkdirSync(path.join(res.worktreePath, 'vendor', 'bundle', 'ruby'), {recursive: true})
    fs.writeFileSync(path.join(res.worktreePath, 'vendor', 'bundle', 'ruby', 'lib.rb'), 'x\n')
    fs.mkdirSync(path.join(res.worktreePath, 'node_modules', 'pkg'), {recursive: true})
    fs.writeFileSync(path.join(res.worktreePath, 'node_modules', 'pkg', 'index.js'), 'x\n')
    fs.writeFileSync(path.join(res.worktreePath, 'app.rb'), 'puts 1\n')

    git(['-C', res.worktreePath, 'add', '-A'])
    const staged = spawnSync('git', ['-C', res.worktreePath, 'diff', '--cached', '--name-only'], {encoding: 'utf8'}).stdout
    expect(staged).toContain('app.rb')
    expect(staged).not.toContain('vendor/bundle/')
    expect(staged).not.toContain('node_modules/')
  })

  // CYAU-367 AC-1 — a resumed worktree full of sandbox leftovers comes back with nothing untracked in it.
  it('resuming a worktree deletes the sandbox leftovers of earlier rounds', () => {
    const first = prepare('CYAU-367')
    fs.mkdirSync(path.join(first.worktreePath, '.claude'))
    for (const relative of SANDBOX_PLACEHOLDER_PATHS) placeholder(first.worktreePath, relative)

    const second = resume('CYAU-367', first.worktreePath)

    expect(second.worktreeAction).toBe('reuse')
    expect(spawnSync('git', ['-C', second.worktreePath, 'status', '--porcelain', '--untracked-files=all'], {encoding: 'utf8'}).stdout).toBe('')
  })

  it('ensureManagedIgnore is best-effort on a non-git dir: it does not throw and writes nothing', () => {
    const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-nongit-'))
    expect(() => defaultWorkspaceGit().ensureManagedIgnore(plain)).not.toThrow()
    expect(fs.readdirSync(plain)).toEqual([])
    fs.rmSync(plain, {recursive: true, force: true})
  })

  it('ensureManagedIgnore is idempotent: the second application does not rewrite info/exclude', () => {
    const res = prepare('CYAU-11')
    const rel = spawnSync('git', ['-C', res.repoPath, 'rev-parse', '--git-path', 'info/exclude'], {encoding: 'utf8'}).stdout.trim()
    const excludePath = path.isAbsolute(rel) ? rel : path.join(res.repoPath, rel)
    const before = fs.readFileSync(excludePath, 'utf8')
    defaultWorkspaceGit().ensureManagedIgnore(res.repoPath)
    expect(fs.readFileSync(excludePath, 'utf8')).toBe(before)
  })

  it('ensureManagedIgnore recreates info/exclude if missing', () => {
    const res = prepare('CYAU-11')
    const rel = spawnSync('git', ['-C', res.repoPath, 'rev-parse', '--git-path', 'info/exclude'], {encoding: 'utf8'}).stdout.trim()
    const excludePath = path.isAbsolute(rel) ? rel : path.join(res.repoPath, rel)
    fs.rmSync(excludePath, {force: true})
    defaultWorkspaceGit().ensureManagedIgnore(res.repoPath)
    expect(fs.readFileSync(excludePath, 'utf8')).toContain('node_modules/')
  })

  it('resuming the same attempt continues in its folder and PRESERVES the unmerged work', () => {
    const first = prepare('CYAU-11')
    // Uncommitted work in the worktree: it must never be deleted.
    fs.writeFileSync(path.join(first.worktreePath, 'wip.txt'), 'work in progress\n')
    const probe = defaultWorkspaceGit()
    expect(probe.worktreeInfo(first.repoPath, first.worktreePath)).toEqual({branch: 'ticket/CYAU-11', detached: false})
    expect(probe.currentBranch(first.worktreePath)).toBe('ticket/CYAU-11')

    const second = resume('CYAU-11', first.worktreePath)

    expect(second.repoAction).toBe('reuse')
    expect(second.worktreeAction).toBe('reuse')
    expect(second.worktreePath).toBe(first.worktreePath)
    expect(fs.readFileSync(path.join(second.worktreePath, 'wip.txt'), 'utf8')).toBe('work in progress\n')
  })

  // CYAU-281 — scenarios 1 and 2: the second attempt works in folder 2, starting from the work committed on the
  // ticket branch; folder 1 keeps exactly its files, uncommitted ones included, and only lets go of the branch.
  it('a new attempt works in a new folder from the committed work; the previous folder stays identical', () => {
    const first = prepare('CYAU-11')
    fs.writeFileSync(path.join(first.worktreePath, 'saved.txt'), 'saved\n')
    git(['-C', first.worktreePath, 'add', 'saved.txt'])
    git(['-C', first.worktreePath, '-c', 'user.email=t@e.st', '-c', 'user.name=Test', 'commit', '-qm', 'first attempt'])
    fs.writeFileSync(path.join(first.worktreePath, 'wip.txt'), 'unsaved\n')
    const head = spawnSync('git', ['-C', first.worktreePath, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).stdout.trim()
    const filesBefore = fs.readdirSync(first.worktreePath).sort()

    const second = prepare('CYAU-11')

    expect(second.worktreeAction).toBe('add')
    expect(second.worktreePath).toBe(path.join(worktreesBase, 'ACME', 'CYAU-11-2'))
    expect(currentBranch(second.worktreePath)).toBe('ticket/CYAU-11')
    expect(spawnSync('git', ['-C', second.worktreePath, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).stdout.trim()).toBe(head)
    expect(fs.readFileSync(path.join(second.worktreePath, 'saved.txt'), 'utf8')).toBe('saved\n')
    expect(fs.existsSync(path.join(second.worktreePath, 'wip.txt'))).toBe(false)
    // Folder 1: same files, same commit, its uncommitted work intact — only off the branch.
    expect(fs.readdirSync(first.worktreePath).sort()).toEqual(filesBefore)
    expect(fs.readFileSync(path.join(first.worktreePath, 'wip.txt'), 'utf8')).toBe('unsaved\n')
    expect(currentBranch(first.worktreePath)).toBe('HEAD')
    expect(spawnSync('git', ['-C', first.worktreePath, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).stdout.trim()).toBe(head)
    expect(latestTicketWorktree('ACME', 'CYAU-11', worktreesBase)).toBe(second.worktreePath)
  })

  it('branchHolders lists the folders that hold a branch; folderInUse sees nobody in an idle folder', () => {
    const first = prepare('CYAU-11')
    const probe = defaultWorkspaceGit()
    expect(probe.branchHolders(first.repoPath, 'ticket/CYAU-11').map((holder) => fs.realpathSync(holder)))
      .toEqual([fs.realpathSync(first.worktreePath)])
    expect(probe.branchHolders(first.repoPath, 'ticket/NONE')).toEqual([])
    expect(probe.folderInUse(first.worktreePath)).toBe(false)
  })

  it('rejects the reuse if origin belongs to a different repository and preserves the work', () => {
    const first = prepare('CYAU-11')
    fs.writeFileSync(path.join(first.worktreePath, 'wip.txt'), 'preserva\n')
    git(['-C', first.repoPath, 'remote', 'set-url', 'origin', path.join(root, 'altro-origin')])

    expect(() => prepare('CYAU-11')).toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.mismatch}))
    expect(fs.readFileSync(path.join(first.worktreePath, 'wip.txt'), 'utf8')).toBe('preserva\n')
  })

  it('rejects a worktree on the OTHER branch without reset or clean', () => {
    const first = prepare('CYAU-11')
    git(['-C', first.worktreePath, 'switch', '-c', 'ticket/OTHER'])
    fs.writeFileSync(path.join(first.worktreePath, 'wip.txt'), 'branch sbagliato\n')

    expect(() => resume('CYAU-11', first.worktreePath)).toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.mismatch}))
    expect(currentBranch(first.worktreePath)).toBe('ticket/OTHER')
    expect(fs.readFileSync(path.join(first.worktreePath, 'wip.txt'), 'utf8')).toBe('branch sbagliato\n')
  })

  it('rejects a detached HEAD worktree without modifying it', () => {
    const first = prepare('CYAU-11')
    git(['-C', first.worktreePath, 'checkout', '--detach', 'HEAD'])

    expect(() => resume('CYAU-11', first.worktreePath)).toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.mismatch}))
    expect(currentBranch(first.worktreePath)).toBe('HEAD')
  })

  it('rejects a valid Git checkout not registered as a worktree of the expected repository', () => {
    const repoPath = repositoryPath('acme/widget', reposBase)
    const wtPath = worktreePath('ACME', 'CYAU-11', worktreesBase)
    defaultWorkspaceGit().clone(origin, repoPath)
    fs.mkdirSync(path.dirname(wtPath), {recursive: true})
    git(['clone', '--', origin, wtPath])

    expect(() => resume('CYAU-11', wtPath)).toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.mismatch}))
    expect(fs.existsSync(path.join(wtPath, 'README.md'))).toBe(true)
  })

  it('second ticket → reuses the already cloned repo, adds a distinct worktree', () => {
    prepare('CYAU-11')
    const res = prepare('CYAU-12')

    expect(res.repoAction).toBe('reuse')
    expect(res.worktreeAction).toBe('add')
    expect(res.worktreePath).toBe(path.join(worktreesBase, 'ACME', 'CYAU-12-1'))
    expect(currentBranch(res.worktreePath)).toBe('ticket/CYAU-12')
    // The two worktrees coexist, each isolated.
    expect(fs.existsSync(path.join(worktreesBase, 'ACME', 'CYAU-11-1'))).toBe(true)
  })

  it('an already existing ticket branch is reused (checkout, not recreated)', () => {
    const repoPath = repositoryPath('acme/widget', reposBase)
    prepareWorkspace({fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', url: origin, reposBase, worktreesBase})
    // Remove only the worktree dir (simulates a cleaned-up worktree) leaving the branch in the repo.
    git(['-C', repoPath, 'worktree', 'remove', '--force', path.join(worktreesBase, 'ACME', 'CYAU-11-1')])
    expect(defaultWorkspaceGit().hasBranch(repoPath, 'ticket/CYAU-11')).toBe(true)

    const res = prepareWorkspace({fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-11', url: origin, reposBase, worktreesBase})

    expect(res.worktreeAction).toBe('add')
    expect(currentBranch(res.worktreePath)).toBe('ticket/CYAU-11')
  })

  // CYAU-311 — "the server" is the local origin; "the session" rewrites the managed repository's remote-tracking ref.
  describe('remoteCommit asks the server, never the local remote-tracking ref', () => {
    const revParse = (dir: string, ref: string): string =>
      spawnSync('git', ['-C', dir, 'rev-parse', ref], {encoding: 'utf8'}).stdout.trim()

    function commitIn(dir: string, file: string): string {
      fs.writeFileSync(path.join(dir, file), `${file}\n`)
      git(['-C', dir, 'add', '.'])
      git(['-C', dir, '-c', 'user.email=t@e.st', '-c', 'user.name=Test', 'commit', '-qm', file])
      return revParse(dir, 'HEAD')
    }

    it('returns the commit the server names, even after the local ref was rewritten', () => {
      const first = prepare('CYAU-11')
      const real = revParse(origin, 'main')
      const forged = commitIn(first.worktreePath, 'forged.txt')
      git(['-C', first.repoPath, 'update-ref', 'refs/remotes/origin/main', forged])

      expect(defaultWorkspaceGit().remoteCommit(first.repoPath, 'origin/main')).toBe(real)
      expect(defaultWorkspaceGit().remoteCommit(first.repoPath, 'origin/HEAD')).toBe(real)
    })

    it('a new ticket branch starts from the server commit, not from a rewritten local ref', () => {
      const first = prepare('CYAU-11')
      const real = revParse(origin, 'main')
      const forged = commitIn(first.worktreePath, 'forged.txt')
      git(['-C', first.repoPath, 'update-ref', 'refs/remotes/origin/main', forged])

      const second = prepareWorkspace({
        fullName: 'acme/widget', projectKey: 'ACME', ticket: 'CYAU-12', url: origin, reposBase, worktreesBase, base: 'origin/main',
      })

      expect(second.confirmedBase).toBe(real)
      expect(revParse(second.worktreePath, 'HEAD')).toBe(real)
    })

    it('a commit the server names but this machine does not have is not trusted', () => {
      const first = prepare('CYAU-11')
      commitIn(origin, 'later.txt')

      expect(defaultWorkspaceGit().remoteCommit(first.repoPath, 'origin/main')).toBeNull()
    })

    it('an unreachable server, an unknown branch or a ref outside origin confirm nothing', () => {
      const first = prepare('CYAU-11')
      const probe = defaultWorkspaceGit()

      expect(probe.remoteCommit(first.repoPath, 'origin/nope')).toBeNull()
      expect(probe.remoteCommit(first.repoPath, 'main')).toBeNull()
      expect(probe.remoteCommit(first.repoPath, 'origin/')).toBeNull()
      git(['-C', first.repoPath, 'remote', 'set-url', 'origin', path.join(root, 'gone')])
      expect(probe.remoteCommit(first.repoPath, 'origin/main')).toBeNull()
    })
  })

  // CYAU-270 — the ticket branch is aligned with GitHub before every attempt. "GitHub" is the local origin;
  // "someone else" is a separate clone pushing on the same ticket branch.
  describe('alignment of the ticket branch with GitHub', () => {
    const BRANCH = 'ticket/CYAU-11'

    function sha(dir: string, ref = 'HEAD'): string {
      return spawnSync('git', ['-C', dir, 'rev-parse', ref], {encoding: 'utf8'}).stdout.trim()
    }

    function commit(dir: string, file: string, content: string, message: string): void {
      fs.mkdirSync(path.dirname(path.join(dir, file)), {recursive: true})
      fs.writeFileSync(path.join(dir, file), content)
      git(['-C', dir, 'add', '.'])
      git(['-C', dir, '-c', 'user.email=t@e.st', '-c', 'user.name=Test', 'commit', '-qm', message])
    }

    // First attempt: worktree created, one commit published on the ticket branch. The managed repository gets
    // an identity, as on the real host: replaying local commits writes new ones.
    function firstAttempt(): ReturnType<typeof prepareWorkspace> {
      const first = prepare('CYAU-11')
      git(['-C', first.repoPath, 'config', 'user.email', 'bot@e.st'])
      git(['-C', first.repoPath, 'config', 'user.name', 'Bot'])
      commit(first.worktreePath, 'work.txt', 'primo tentativo\n', 'first attempt')
      git(['-C', first.worktreePath, 'push', '-q', 'origin', BRANCH])
      return first
    }

    function publishFromElsewhere(file: string, content: string): string {
      const other = fs.mkdtempSync(path.join(root, 'other-'))
      git(['clone', '-q', '--branch', BRANCH, '--', origin, other])
      commit(other, file, content, `remote ${file}`)
      git(['-C', other, 'push', '-q', 'origin', BRANCH])
      return sha(other)
    }

    function rebaseInProgress(worktreeDir: string): boolean {
      const rel = spawnSync('git', ['-C', worktreeDir, 'rev-parse', '--git-path', 'rebase-merge'], {encoding: 'utf8'}).stdout.trim()
      return fs.existsSync(path.isAbsolute(rel) ? rel : path.join(worktreeDir, rel))
    }

    it('a commit published on GitHub after the previous attempt is in the local copy at the next one', () => {
      const first = firstAttempt()
      const remoteHead = publishFromElsewhere('review-fix.txt', 'dalla revisione\n')
      // An interrupted attempt left an uncommitted file: the fast-forward keeps it.
      fs.writeFileSync(path.join(first.worktreePath, 'wip.txt'), 'non salvato\n')

      const second = resume('CYAU-11', first.worktreePath)

      expect(second.worktreeAction).toBe('reuse')
      expect(sha(second.worktreePath)).toBe(remoteHead)
      expect(fs.readFileSync(path.join(second.worktreePath, 'review-fix.txt'), 'utf8')).toBe('dalla revisione\n')
      expect(fs.readFileSync(path.join(second.worktreePath, 'wip.txt'), 'utf8')).toBe('non salvato\n')
    })

    it('also aligns a resumed branch whose worktree had been removed', () => {
      const first = firstAttempt()
      const remoteHead = publishFromElsewhere('review-fix.txt', 'dalla revisione\n')
      git(['-C', first.repoPath, 'worktree', 'remove', '--force', first.worktreePath])

      const second = prepare('CYAU-11')

      expect(second.worktreeAction).toBe('add')
      expect(sha(second.worktreePath)).toBe(remoteHead)
    })

    it('local commits not yet published stay as they are', () => {
      const first = firstAttempt()
      commit(first.worktreePath, 'local.txt', 'non pubblicato\n', 'local only')
      const localHead = sha(first.worktreePath)

      const second = resume('CYAU-11', first.worktreePath)

      expect(sha(second.worktreePath)).toBe(localHead)
      expect(fs.readFileSync(path.join(second.worktreePath, 'local.txt'), 'utf8')).toBe('non pubblicato\n')
      expect(defaultWorkspaceGit().alignTicketBranch(second.worktreePath, BRANCH)).toBe('ahead')
    })

    it('when both sides moved, the local commits are replayed on top of GitHub and the push is accepted', () => {
      const first = firstAttempt()
      commit(first.worktreePath, 'local.txt', 'non pubblicato\n', 'local only')
      const remoteHead = publishFromElsewhere('review-fix.txt', 'dalla revisione\n')

      const second = resume('CYAU-11', first.worktreePath)

      expect(sha(second.worktreePath, 'HEAD~1')).toBe(remoteHead)
      expect(fs.readFileSync(path.join(second.worktreePath, 'local.txt'), 'utf8')).toBe('non pubblicato\n')
      expect(fs.readFileSync(path.join(second.worktreePath, 'review-fix.txt'), 'utf8')).toBe('dalla revisione\n')
      // Not a force push: GitHub accepts it because its commits are already underneath.
      git(['-C', second.worktreePath, 'push', '-q', 'origin', BRANCH])
      expect(sha(origin, `refs/heads/${BRANCH}`)).toBe(sha(second.worktreePath))
    })

    function backups(repoDir: string): string[] {
      return spawnSync('git', ['-C', repoDir, 'for-each-ref', '--format=%(refname)', 'refs/automator-backup/'], {encoding: 'utf8'})
        .stdout.split('\n').filter(Boolean)
    }

    it('a conflict keeps the local commits in a backup ref and starts again from the GitHub copy', () => {
      const first = firstAttempt()
      commit(first.worktreePath, 'work.txt', 'versione locale\n', 'local edit')
      const localHead = sha(first.worktreePath)
      const remoteHead = publishFromElsewhere('work.txt', 'versione remota\n')

      const second = prepare('CYAU-11')

      expect(second.worktreePath).not.toBe(first.worktreePath)
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(currentBranch(first.worktreePath)).toBe('HEAD')
      expect(fs.readFileSync(path.join(first.worktreePath, 'work.txt'), 'utf8')).toBe('versione locale\n')
      expect(sha(second.worktreePath)).toBe(remoteHead)
      expect(currentBranch(second.worktreePath)).toBe(BRANCH)
      expect(rebaseInProgress(second.worktreePath)).toBe(false)
      expect(fs.readFileSync(path.join(second.worktreePath, 'work.txt'), 'utf8')).toBe('versione remota\n')
      // Nothing is lost: the local history stays reachable, and GitHub was never rewritten.
      const [backup] = backups(first.repoPath)
      expect(backup).toContain(BRANCH)
      expect(sha(first.repoPath, backup)).toBe(localHead)
      expect(sha(origin, `refs/heads/${BRANCH}`)).toBe(remoteHead)
    })

    // Unpublished local history with a merge that carries changes of its own (as a hand-made conflict resolution
    // does): `side.txt` comes from the merged branch, `merge-only.txt` exists only in the merge commit.
    function localMergeWithOwnChanges(worktreeDir: string): string {
      git(['-C', worktreeDir, 'checkout', '-q', '-b', 'side'])
      commit(worktreeDir, 'side.txt', 'dal ramo laterale\n', 'side work')
      git(['-C', worktreeDir, 'checkout', '-q', BRANCH])
      commit(worktreeDir, 'local.txt', 'non pubblicato\n', 'local only')
      git(['-C', worktreeDir, 'merge', '-q', '--no-ff', '--no-commit', 'side'])
      fs.writeFileSync(path.join(worktreeDir, 'merge-only.txt'), 'solo nel merge\n')
      git(['-C', worktreeDir, 'add', '.'])
      git(['-C', worktreeDir, 'commit', '-qm', 'local merge'])
      return sha(worktreeDir)
    }

    it('local history with a merge is joined to GitHub with a merge commit, keeping what only the merge carried', () => {
      const first = firstAttempt()
      const localHead = localMergeWithOwnChanges(first.worktreePath)
      const remoteHead = publishFromElsewhere('review-fix.txt', 'dalla revisione\n')

      const second = resume('CYAU-11', first.worktreePath)

      // Nothing rewritten: the local merge is the first parent, GitHub's head the second.
      expect(sha(second.worktreePath, 'HEAD^1')).toBe(localHead)
      expect(sha(second.worktreePath, 'HEAD^2')).toBe(remoteHead)
      expect(fs.readFileSync(path.join(second.worktreePath, 'merge-only.txt'), 'utf8')).toBe('solo nel merge\n')
      expect(fs.readFileSync(path.join(second.worktreePath, 'side.txt'), 'utf8')).toBe('dal ramo laterale\n')
      expect(fs.readFileSync(path.join(second.worktreePath, 'local.txt'), 'utf8')).toBe('non pubblicato\n')
      expect(fs.readFileSync(path.join(second.worktreePath, 'review-fix.txt'), 'utf8')).toBe('dalla revisione\n')
      git(['-C', second.worktreePath, 'push', '-q', 'origin', BRANCH])
      expect(sha(origin, `refs/heads/${BRANCH}`)).toBe(sha(second.worktreePath))
    })

    it('a conflict with local history containing a merge is backed up too, and the branch follows GitHub', () => {
      const first = firstAttempt()
      commit(first.worktreePath, 'work.txt', 'versione locale\n', 'local edit')
      const localHead = localMergeWithOwnChanges(first.worktreePath)
      const remoteHead = publishFromElsewhere('work.txt', 'versione remota\n')

      const second = prepare('CYAU-11')

      expect(second.worktreePath).not.toBe(first.worktreePath)
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(fs.readFileSync(path.join(first.worktreePath, 'work.txt'), 'utf8')).toBe('versione locale\n')
      expect(fs.readFileSync(path.join(first.worktreePath, 'merge-only.txt'), 'utf8')).toBe('solo nel merge\n')
      expect(sha(second.worktreePath)).toBe(remoteHead)
      expect(spawnSync('git', ['-C', second.worktreePath, 'rev-parse', '--verify', '--quiet', 'MERGE_HEAD']).status).not.toBe(0)
      expect(spawnSync('git', ['-C', second.worktreePath, 'status', '--porcelain'], {encoding: 'utf8'}).stdout).toBe('')
      expect(sha(first.repoPath, backups(first.repoPath)[0])).toBe(localHead)
    })

    it('diverged sides with uncommitted changes stop the attempt without touching them', () => {
      const first = firstAttempt()
      commit(first.worktreePath, 'local.txt', 'non pubblicato\n', 'local only')
      const localHead = sha(first.worktreePath)
      publishFromElsewhere('review-fix.txt', 'dalla revisione\n')
      fs.writeFileSync(path.join(first.worktreePath, 'work.txt'), 'modifica non salvata\n')

      expect(() => resume('CYAU-11', first.worktreePath)).toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.diverged}))
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(fs.readFileSync(path.join(first.worktreePath, 'work.txt'), 'utf8')).toBe('modifica non salvata\n')
    })

    // CYAU-320 — the replay refuses to overwrite the file, and the fallback to GitHub's copy used to replace it.
    it('diverged sides with a file never saved that GitHub also brings stop, naming it and touching nothing', () => {
      const first = firstAttempt()
      commit(first.worktreePath, 'local.txt', 'non pubblicato\n', 'local only')
      const localHead = sha(first.worktreePath)
      publishFromElsewhere('review-fix.txt', 'dalla revisione\n')
      fs.writeFileSync(path.join(first.worktreePath, 'review-fix.txt'), 'mai salvato\n')

      expect(() => resume('CYAU-11', first.worktreePath)).toThrowError(expect.objectContaining({
        code: ErrorCodes.Workspace.diverged,
        message: expect.stringContaining('review-fix.txt'),
      }))
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(rebaseInProgress(first.worktreePath)).toBe(false)
      expect(backups(first.repoPath)).toEqual([])
      expect(fs.readFileSync(path.join(first.worktreePath, 'review-fix.txt'), 'utf8')).toBe('mai salvato\n')
    })

    it('a file kept out of git on purpose is protected the same way', () => {
      const first = firstAttempt()
      fs.appendFileSync(path.join(first.repoPath, '.git', 'info', 'exclude'), 'secret.env\n')
      commit(first.worktreePath, 'local.txt', 'non pubblicato\n', 'local only')
      const localHead = sha(first.worktreePath)
      publishFromElsewhere('secret.env', 'dalla revisione\n')
      fs.writeFileSync(path.join(first.worktreePath, 'secret.env'), 'TOKEN=locale\n')

      expect(() => resume('CYAU-11', first.worktreePath)).toThrowError(expect.objectContaining({message: expect.stringContaining('secret.env')}))
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(fs.readFileSync(path.join(first.worktreePath, 'secret.env'), 'utf8')).toBe('TOKEN=locale\n')
    })

    it('a file never saved where GitHub needs a folder stops too, naming it and touching nothing', () => {
      const first = firstAttempt()
      commit(first.worktreePath, 'local.txt', 'non pubblicato\n', 'local only')
      const localHead = sha(first.worktreePath)
      publishFromElsewhere('assets/config.json', '{}\n')
      fs.writeFileSync(path.join(first.worktreePath, 'assets'), 'mai salvato\n')

      expect(() => resume('CYAU-11', first.worktreePath)).toThrowError(expect.objectContaining({
        code: ErrorCodes.Workspace.diverged,
        message: expect.stringContaining('assets'),
      }))
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(backups(first.repoPath)).toEqual([])
      expect(fs.readFileSync(path.join(first.worktreePath, 'assets'), 'utf8')).toBe('mai salvato\n')
    })

    it('a saved file GitHub turns into a folder does not stop the replay', () => {
      const first = firstAttempt()
      commit(first.worktreePath, 'local.txt', 'non pubblicato\n', 'local only')
      const other = fs.mkdtempSync(path.join(root, 'other-'))
      git(['clone', '-q', '--branch', BRANCH, '--', origin, other])
      git(['-C', other, 'rm', '-q', 'work.txt'])
      commit(other, 'work.txt/notes.md', 'ora una cartella\n', 'remote folder')
      git(['-C', other, 'push', '-q', 'origin', BRANCH])
      const remoteHead = sha(other)

      const second = resume('CYAU-11', first.worktreePath)

      expect(sha(second.worktreePath, 'HEAD~1')).toBe(remoteHead)
      expect(fs.readFileSync(path.join(second.worktreePath, 'work.txt', 'notes.md'), 'utf8')).toBe('ora una cartella\n')
    })

    it('a file never saved that GitHub does not have does not stop the replay and stays in place', () => {
      const first = firstAttempt()
      commit(first.worktreePath, 'local.txt', 'non pubblicato\n', 'local only')
      const remoteHead = publishFromElsewhere('review-fix.txt', 'dalla revisione\n')
      fs.writeFileSync(path.join(first.worktreePath, 'appunti.txt'), 'mai salvato\n')

      const second = resume('CYAU-11', first.worktreePath)

      expect(sha(second.worktreePath, 'HEAD~1')).toBe(remoteHead)
      expect(fs.readFileSync(path.join(second.worktreePath, 'review-fix.txt'), 'utf8')).toBe('dalla revisione\n')
      expect(fs.readFileSync(path.join(second.worktreePath, 'appunti.txt'), 'utf8')).toBe('mai salvato\n')
    })

    it('a working tree whose state cannot be read is not taken for a clean one', () => {
      const first = firstAttempt()
      commit(first.worktreePath, 'local.txt', 'non pubblicato\n', 'local only')
      const localHead = sha(first.worktreePath)
      publishFromElsewhere('review-fix.txt', 'dalla revisione\n')
      git(['-C', first.repoPath, 'fetch', '-q', 'origin'])
      // Real git everywhere, except the status read, which fails with an empty answer.
      const spawn: GitSpawnSync = (file, args, options) =>
        args.includes('status')
          ? {status: 128, stdout: '', stderr: 'fatal: index file corrupt'}
          : spawnSync(file, args, options)

      expect(() => defaultWorkspaceGit(spawn).alignTicketBranch(first.worktreePath, BRANCH)).toThrowError(expect.objectContaining({
        code: ErrorCodes.Workspace.diverged,
        message: expect.stringContaining('cannot read working tree status'),
      }))
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(backups(first.repoPath)).toEqual([])
    })

    it.each(['fast-forward', 'rebase', 'merge'])('protects ignored and nested unusual names during %s', mode => {
      const first = firstAttempt()
      if (mode === 'rebase') commit(first.worktreePath, 'local.txt', 'local', 'local')
      if (mode === 'merge') localMergeWithOwnChanges(first.worktreePath)
      const localHead = sha(first.worktreePath)
      const name = 'folder/odd\n\t" name.txt'
      publishFromElsewhere('folder', 'remote file')
      fs.appendFileSync(path.join(first.repoPath, '.git', 'info', 'exclude'), 'folder/\n')
      fs.mkdirSync(path.join(first.worktreePath, 'folder'))
      fs.writeFileSync(path.join(first.worktreePath, name), 'unsaved')
      expect(() => resume('CYAU-11', first.worktreePath)).toThrow('unsaved file could be replaced')
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(currentBranch(first.worktreePath)).toBe(BRANCH)
      expect(fs.readFileSync(path.join(first.worktreePath, name), 'utf8')).toBe('unsaved')
    })

    it('aligns with an ignored dependency inventory larger than the default subprocess buffer', () => {
      const first = firstAttempt()
      const remoteHead = publishFromElsewhere('remote.txt', 'remote')
      const dependencies = path.join(first.worktreePath, 'node_modules')
      fs.mkdirSync(dependencies)
      const names = Array.from({length: 5000}, (_, index) => `${index}-${'x'.repeat(220)}.js`)
      for (const name of names) fs.writeFileSync(path.join(dependencies, name), 'installed')
      expect(names.reduce((size, name) => size + 'node_modules/'.length + name.length + 1, 0)).toBeGreaterThan(1024 * 1024)

      resume('CYAU-11', first.worktreePath)

      expect(sha(first.worktreePath)).toBe(remoteHead)
      expect(currentBranch(first.worktreePath)).toBe(BRANCH)
      expect(fs.readdirSync(dependencies)).toHaveLength(names.length)
      for (const name of names) expect(fs.readFileSync(path.join(dependencies, name), 'utf8')).toBe('installed')
    })

    it.each(['fast-forward', 'rebase', 'merge'])('allows unrelated ignored siblings in a shared directory during %s', mode => {
      const first = firstAttempt()
      if (mode === 'rebase') commit(first.worktreePath, 'local.txt', 'local', 'local')
      if (mode === 'merge') localMergeWithOwnChanges(first.worktreePath)
      publishFromElsewhere('shared/nested/remote.txt', 'remote')
      fs.appendFileSync(path.join(first.repoPath, '.git', 'info', 'exclude'), 'shared/\n')
      const note = path.join(first.worktreePath, 'shared/nested/local.txt')
      fs.mkdirSync(path.dirname(note), {recursive: true})
      fs.writeFileSync(note, 'unsaved')
      resume('CYAU-11', first.worktreePath)
      expect(fs.readFileSync(note, 'utf8')).toBe('unsaved')
      expect(fs.readFileSync(path.join(first.worktreePath, 'shared/nested/remote.txt'), 'utf8')).toBe('remote')
      expect(currentBranch(first.worktreePath)).toBe(BRANCH)
    })

    it.each(['shared/nested/odd\n\t".txt', 'shared/nested'])('protects a collision inside a collapsed ignored directory at %s', localName => {
      const first = firstAttempt()
      publishFromElsewhere('shared/nested/odd\n\t".txt', 'remote')
      fs.appendFileSync(path.join(first.repoPath, '.git', 'info', 'exclude'), 'shared/\n')
      const file = path.join(first.worktreePath, localName)
      fs.mkdirSync(path.dirname(file), {recursive: true})
      fs.writeFileSync(file, 'unsaved')
      const localHead = sha(first.worktreePath)
      expect(() => resume('CYAU-11', first.worktreePath)).toThrow('The local copy remains unchanged.')
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(fs.readFileSync(file, 'utf8')).toBe('unsaved')
    })

    it('stops before mutation when a collapsed untracked directory cannot be read', () => {
      const first = firstAttempt()
      publishFromElsewhere('shared/remote.txt', 'remote')
      fs.mkdirSync(path.join(first.worktreePath, 'shared'))
      fs.writeFileSync(path.join(first.worktreePath, 'shared/local.txt'), 'unsaved')
      git(['-C', first.repoPath, 'fetch', '-q', 'origin'])
      const localHead = sha(first.worktreePath)
      const mutations: string[] = []
      const spawn: GitSpawnSync = (file, args, options) => {
        const [subcommand] = gitCommand(args)
        if (['merge', 'rebase', 'reset', 'update-ref'].includes(subcommand)) mutations.push(subcommand)
        const result = spawnSync(file, args, options)
        // Simulate a directory disappearing between inventory and inspection.
        if (subcommand === 'ls-files') fs.renameSync(path.join(first.worktreePath, 'shared'), path.join(first.worktreePath, 'saved'))
        return result
      }
      expect(() => defaultWorkspaceGit(spawn).alignTicketBranch(first.worktreePath, BRANCH)).toThrow('cannot read untracked directory')
      expect(mutations).toEqual([])
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(fs.readFileSync(path.join(first.worktreePath, 'saved/local.txt'), 'utf8')).toBe('unsaved')
    })

    it('protects an ignored file created and removed by intermediate local commits', () => {
      const first = firstAttempt()
      commit(first.worktreePath, 'temporary.txt', 'committed', 'create temporary')
      git(['-C', first.worktreePath, 'rm', 'temporary.txt'])
      git(['-C', first.worktreePath, 'commit', '-qm', 'remove temporary'])
      const localHead = sha(first.worktreePath)
      publishFromElsewhere('remote.txt', 'remote')
      fs.appendFileSync(path.join(first.repoPath, '.git', 'info', 'exclude'), 'temporary.txt\n')
      fs.writeFileSync(path.join(first.worktreePath, 'temporary.txt'), 'unsaved')
      expect(() => resume('CYAU-11', first.worktreePath)).toThrow('temporary.txt')
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(currentBranch(first.worktreePath)).toBe(BRANCH)
      expect(rebaseInProgress(first.worktreePath)).toBe(false)
      expect(fs.readFileSync(path.join(first.worktreePath, 'temporary.txt'), 'utf8')).toBe('unsaved')
    })

    function gitCommand(args: readonly string[]): readonly string[] {
      let i = args[0] === '--no-pager' ? 1 : 0
      while (args[i] === '-c') i += 2
      return args.slice(i)
    }

    it.each(['status', 'ls-files', 'ls-tree', 'rev-list', 'diff-tree'])('stops before mutation when %s cannot be read', command => {
      const first = firstAttempt()
      commit(first.worktreePath, 'local.txt', 'local', 'local')
      publishFromElsewhere('remote.txt', 'remote')
      git(['-C', first.repoPath, 'fetch', '-q', 'origin'])
      const localHead = sha(first.worktreePath)
      const mutations: string[] = []
      const spawn: GitSpawnSync = (file, args, options) => {
        const [subcommand] = gitCommand(args)
        if (['merge', 'rebase', 'reset', 'update-ref'].includes(subcommand)) mutations.push(subcommand)
        return subcommand === command ? {status: 128, stdout: '', stderr: 'read failed'} : spawnSync(file, args, options)
      }
      expect(() => defaultWorkspaceGit(spawn).alignTicketBranch(first.worktreePath, BRANCH)).toThrow('cannot read')
      expect(mutations).toEqual([])
      expect(sha(first.worktreePath)).toBe(localHead)
    })

    it.each(['merge', 'rebase'])('does not reset after a failed %s abort', operation => {
      const first = firstAttempt()
      commit(first.worktreePath, 'work.txt', 'local conflict', 'local')
      if (operation === 'merge') localMergeWithOwnChanges(first.worktreePath)
      publishFromElsewhere('work.txt', 'remote conflict')
      git(['-C', first.repoPath, 'fetch', '-q', 'origin'])
      const resets: string[] = []
      const spawn: GitSpawnSync = (file, args, options) => {
        const [subcommand, action] = gitCommand(args)
        if (subcommand === 'reset' || subcommand === 'update-ref') resets.push(subcommand)
        return subcommand === operation && action === '--abort'
          ? {status: 128, stdout: '', stderr: 'abort failed'} : spawnSync(file, args, options)
      }
      expect(() => defaultWorkspaceGit(spawn).alignTicketBranch(first.worktreePath, BRANCH)).toThrow(
        /abort failed; recovery stopped.*Inspect the local copy before retrying\./,
      )
      expect(resets).toEqual([])
      expect(backups(first.repoPath)).toEqual([])
    })

    it.each(['merge', 'rebase'])('rechecks new files after %s abort before recovery', operation => {
      const first = firstAttempt()
      commit(first.worktreePath, 'work.txt', 'local conflict', 'local')
      if (operation === 'merge') localMergeWithOwnChanges(first.worktreePath)
      publishFromElsewhere('work.txt', 'remote conflict')
      publishFromElsewhere('arriving.txt', 'remote')
      git(['-C', first.repoPath, 'fetch', '-q', 'origin'])
      const localHead = sha(first.worktreePath)
      const spawn: GitSpawnSync = (file, args, options) => {
        const [subcommand, action] = gitCommand(args)
        const result = spawnSync(file, args, options)
        if (subcommand === operation && action === '--abort' && result.status === 0) {
          fs.writeFileSync(path.join(first.worktreePath, 'arriving.txt'), 'unsaved after abort')
        }
        return result
      }
      expect(() => defaultWorkspaceGit(spawn).alignTicketBranch(first.worktreePath, BRANCH)).toThrow('arriving.txt')
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(backups(first.repoPath)).toEqual([])
      expect(fs.readFileSync(path.join(first.worktreePath, 'arriving.txt'), 'utf8')).toBe('unsaved after abort')
    })

    it.each(['merge', 'rebase'])('keeps unrelated ignored files through %s conflict recovery', operation => {
      const first = firstAttempt()
      commit(first.worktreePath, 'work.txt', 'local conflict', 'local')
      if (operation === 'merge') localMergeWithOwnChanges(first.worktreePath)
      const remoteHead = publishFromElsewhere('work.txt', 'remote conflict')
      fs.appendFileSync(path.join(first.repoPath, '.git', 'info', 'exclude'), 'notes.txt\n')
      fs.writeFileSync(path.join(first.worktreePath, 'notes.txt'), 'unsaved')
      resume('CYAU-11', first.worktreePath)
      expect(sha(first.worktreePath)).toBe(remoteHead)
      expect(currentBranch(first.worktreePath)).toBe(BRANCH)
      expect(fs.readFileSync(path.join(first.worktreePath, 'notes.txt'), 'utf8')).toBe('unsaved')
    })

    it('a fast-forward that would overwrite uncommitted changes stops without touching them', () => {
      const first = firstAttempt()
      const localHead = sha(first.worktreePath)
      publishFromElsewhere('work.txt', 'versione remota\n')
      fs.writeFileSync(path.join(first.worktreePath, 'work.txt'), 'modifica non salvata\n')

      expect(() => resume('CYAU-11', first.worktreePath)).toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.diverged}))
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(fs.readFileSync(path.join(first.worktreePath, 'work.txt'), 'utf8')).toBe('modifica non salvata\n')
    })

    it('merge.autoStash does not let a fast-forward go on with conflicted files', () => {
      const first = firstAttempt()
      git(['-C', first.repoPath, 'config', 'merge.autoStash', 'true'])
      const localHead = sha(first.worktreePath)
      publishFromElsewhere('work.txt', 'versione remota\n')
      fs.writeFileSync(path.join(first.worktreePath, 'work.txt'), 'modifica non salvata\n')

      expect(() => resume('CYAU-11', first.worktreePath)).toThrowError(expect.objectContaining({code: ErrorCodes.Workspace.diverged}))
      expect(sha(first.worktreePath)).toBe(localHead)
      expect(fs.readFileSync(path.join(first.worktreePath, 'work.txt'), 'utf8')).toBe('modifica non salvata\n')
      expect(spawnSync('git', ['-C', first.worktreePath, 'diff', '--name-only', '--diff-filter=U'], {encoding: 'utf8'}).stdout).toBe('')
    })

    it('without network the attempt goes on with the last known GitHub state', () => {
      const first = firstAttempt()
      const localHead = sha(first.worktreePath)
      // GitHub unreachable: the origin disappears, the remote URL stays the expected one.
      const away = path.join(root, 'origin-away')
      fs.renameSync(origin, away)
      try {
        const second = resume('CYAU-11', first.worktreePath)
        expect(sha(second.worktreePath)).toBe(localHead)
      } finally {
        fs.renameSync(away, origin)
      }
    })

    it('a branch never published is left as is', () => {
      const first = prepare('CYAU-11')
      expect(defaultWorkspaceGit().alignTicketBranch(first.worktreePath, BRANCH)).toBe('no-remote')
    })
  })

  it('repository path occupied by a non-git directory → error, folder preserved', () => {
    const repoPath = repositoryPath('acme/widget', reposBase)
    fs.mkdirSync(repoPath, {recursive: true})
    fs.writeFileSync(path.join(repoPath, 'personale.txt'), 'roba dell’operatore\n')

    expect(() => prepare('CYAU-11')).toThrow(AutomatorError)
    expect(fs.existsSync(path.join(repoPath, 'personale.txt'))).toBe(true)
  })

  it('nested layout (worktree inside the repository) → rejected before touching git', () => {
    expect(() =>
      prepareWorkspace({
        fullName: 'acme/widget',
        projectKey: 'ACME',
        ticket: 'CYAU-11',
        url: origin,
        reposBase,
        worktreesBase: path.join(reposBase, 'acme', 'widget', 'nested'),
      }),
    ).toThrow(AutomatorError)
    expect(fs.existsSync(path.join(reposBase, 'acme', 'widget'))).toBe(false)
  })

  it('defaultWorkspaceGit: exists/isGitCheckout recognize a real clone', () => {
    const res = prepare('CYAU-11')
    const g = defaultWorkspaceGit()
    expect(g.exists(res.repoPath)).toBe(true)
    expect(g.isGitCheckout(res.repoPath)).toBe(true)
    expect(g.isGitCheckout(root)).toBe(false)
  })

  it('defaultWorkspaceGit.clone su URL inesistente → AutomatorError gitFailed', () => {
    const g = defaultWorkspaceGit()
    const err = (() => {
      try {
        g.clone(path.join(root, 'non-esiste'), path.join(reposBase, 'x', 'y'))
      } catch (e) {
        return e
      }
    })()
    expect((err as AutomatorError).code).toBe(ErrorCodes.Workspace.gitFailed)
  })

  // CYAU-331 — two tickets prepared at once on one host: the tracking entry of the new branch needs the
  // repository config lock, and the loser stopped as «workspace not attestable» with a half-made branch.
  it('defaultWorkspaceGit.addWorktree creates a ticket branch while the repository config is locked', () => {
    const res = prepare('CYAU-11')
    const g = defaultWorkspaceGit()
    const lock = path.join(res.repoPath, '.git', 'config.lock')
    fs.writeFileSync(lock, '')
    const worktree = path.join(root, 'second-worktree')
    try {
      g.addWorktree(res.repoPath, worktree, 'ticket/CYAU-12', true, 'origin/main')
    } finally {
      fs.rmSync(lock)
    }
    expect(g.isGitCheckout(worktree)).toBe(true)
    expect(g.hasBranch(res.repoPath, 'ticket/CYAU-12')).toBe(true)
  })

  it('defaultWorkspaceGit.addWorktree on a path already in use → AutomatorError gitFailed', () => {
    const res = prepare('CYAU-11')
    const g = defaultWorkspaceGit()
    // Re-adding a worktree on the same (already registered) path fails on the git side.
    expect(() => g.addWorktree(res.repoPath, res.worktreePath, 'ticket/CYAU-11', false)).toThrow(AutomatorError)
  })
})

describe('defaultWorkspaceGit(): network commands with a time cap', () => {
  let base: string

  const fakeSpawn = (stdout = '') =>
    vi.fn(() => ({status: 0, stdout, stderr: ''})) as unknown as GitSpawnSync

  const callsOf = (spawn: GitSpawnSync) =>
    (spawn as unknown as {mock: {calls: [string, string[], {timeout?: number; env?: NodeJS.ProcessEnv; cwd?: string}][]}}).mock.calls

  beforeEach(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cyau-net-')))
    // A checkout outside the managed folders is its own gitdir: the guard (CYAU-323) needs one to run git there.
    fs.mkdirSync(path.join(base, '.git'))
  })

  afterEach(() => {
    fs.rmSync(base, {recursive: true, force: true})
  })

  it('clone passes a timeout and forbids credential prompts', () => {
    const spawn = fakeSpawn()
    defaultWorkspaceGit(spawn).clone('https://example.invalid/x.git', path.join(base, 'repo'))
    const [, , options] = callsOf(spawn)[0]
    expect(options.timeout).toBeGreaterThan(0)
    expect(options.env?.GIT_TERMINAL_PROMPT).toBe('0')
  })

  it('fetchOrigin passes a timeout and forbids credential prompts', () => {
    const spawn = fakeSpawn()
    defaultWorkspaceGit(spawn).fetchOrigin(base)
    const [, , options] = callsOf(spawn)[0]
    expect(options.timeout).toBeGreaterThan(0)
    expect(options.env?.GIT_TERMINAL_PROMPT).toBe('0')
  })

  it('defaultRemoteBranch also caps the repair round towards the remote', () => {
    // The first read fails → `ls-remote --symref origin HEAD` queries the remote: that is the network call.
    const spawn = vi.fn((_file: string, args: string[]) =>
      args.includes('symbolic-ref')
        ? {status: 1, stdout: '', stderr: ''}
        : {status: 0, stdout: '', stderr: ''},
    ) as unknown as GitSpawnSync
    defaultWorkspaceGit(spawn).defaultRemoteBranch(base)
    expect(callsOf(spawn).some(([, args]) => args.includes('ls-remote') && args.includes('--symref'))).toBe(true)
    for (const [, , options] of callsOf(spawn)) {
      expect(options.timeout).toBeGreaterThan(0)
      expect(options.env?.GIT_TERMINAL_PROMPT).toBe('0')
    }
  })

  // CYAU-311 — the question to the server runs in the daemon beat too: a silent server must not stop it.
  it('remoteCommit asks the server with a time cap and without credential prompts', () => {
    const spawn = fakeSpawn(`${'1'.repeat(40)}\trefs/heads/main\n`)
    expect(defaultWorkspaceGit(spawn, 4_242).remoteCommit(base, 'origin/main')).toBe('1'.repeat(40))
    const [, args, options] = callsOf(spawn)[0]
    expect(args.slice(-4)).toEqual(['ls-remote', '--upload-pack=git-upload-pack', 'origin', 'refs/heads/main'])
    expect(args).toContain('protocol.ext.allow=never')
    expect(options.cwd).toBe(base)
    expect(options.env?.GIT_DIR).toBe(path.join(base, '.git'))
    expect(options.timeout).toBe(4_242)
    expect(options.env?.GIT_TERMINAL_PROMPT).toBe('0')
  })

  // CYAU-323 — the credential helper of a network command is the host's, never the one in the repository config.
  it('network commands carry only the host credential helper, local ones none', () => {
    const spawn = fakeSpawn()
    const git = defaultWorkspaceGit(spawn, 4_242, () => '!/opt/gh/bin/gh auth git-credential')
    const helpersOf = (args: string[]) => args.filter((arg) => arg.startsWith('credential.helper='))

    git.fetchOrigin(base)
    const [, fetchArgs] = callsOf(spawn)[0]
    expect(helpersOf(fetchArgs)).toEqual(['credential.helper=', 'credential.helper=!/opt/gh/bin/gh auth git-credential'])
    expect(fetchArgs).toContain('--upload-pack=git-upload-pack')

    // A local command, after the helper was resolved for the fetch: only the reset, never the host's helper.
    const before = callsOf(spawn).length
    git.hasBranch(base, 'main')
    const local = callsOf(spawn).slice(before).filter(([, args]) => args.includes('rev-parse'))
    expect(local).toHaveLength(1)
    expect(helpersOf(local[0][1])).toEqual(['credential.helper='])
    expect(local[0][1].some((arg) => arg.includes('gh auth git-credential'))).toBe(false)
  })

  it('remoteCommit confirms nothing when the question times out', () => {
    const spawn = vi.fn(() => ({status: null, stdout: '', stderr: ''})) as unknown as GitSpawnSync
    expect(defaultWorkspaceGit(spawn).remoteCommit(base, 'origin/main')).toBeNull()
  })

  it('the time cap is configurable', () => {
    const spawn = fakeSpawn()
    defaultWorkspaceGit(spawn, 4_242).fetchOrigin(base)
    expect(callsOf(spawn)[0][2].timeout).toBe(4_242)
  })
})

describe('resolveGhBinary', () => {
  // Fake spawn: answers the three lookups resolveGhBinary makes, by the command it receives.
  function fakeSpawn(answers: Record<string, string | null>) {
    return ((cmd: string, args: readonly string[]) => {
      const key = cmd === 'sh' ? args[1] : `${cmd} ${args.join(' ')}`
      const out = answers[key]
      return {status: out === null || out === undefined ? 1 : 0, stdout: out ? `${out}\n` : ''}
    }) as unknown as typeof spawnSync
  }

  it('follows a plain symlink to the real gh', () => {
    const spawn = fakeSpawn({'command -v gh': '/usr/local/bin/gh', 'readlink -f /usr/local/bin/gh': '/opt/gh/bin/gh'})
    expect(resolveGhBinary(spawn)).toBe('/opt/gh/bin/gh')
  })

  it('asks mise for the real gh when the shim resolves to the mise binary', () => {
    // mise shims are symlinks to mise itself: following them gave `!mise auth git-credential`,
    // a helper that answers nothing, and every push failed with "could not read Username".
    const spawn = fakeSpawn({
      'command -v gh': '/home/u/.local/share/mise/shims/gh',
      'readlink -f /home/u/.local/share/mise/shims/gh': '/home/u/.local/bin/mise',
      'mise which gh': '/home/u/.local/share/mise/installs/gh/2.96.0/bin/gh',
    })
    expect(resolveGhBinary(spawn)).toBe('/home/u/.local/share/mise/installs/gh/2.96.0/bin/gh')
  })

  it('returns null rather than a helper that is not gh', () => {
    const spawn = fakeSpawn({
      'command -v gh': '/home/u/.local/share/mise/shims/gh',
      'readlink -f /home/u/.local/share/mise/shims/gh': '/home/u/.local/bin/mise',
      'mise which gh': null,
    })
    expect(resolveGhBinary(spawn)).toBeNull()
  })
})

describe('removeStaleGitLocks', () => {
  let repo: string
  const old = (file: string): void => {
    fs.writeFileSync(file, '')
    const then = new Date(Date.now() - 2 * 60 * 60 * 1000)
    fs.utimesSync(file, then, then)
  }

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'automator-locks-'))
    spawnSync('git', ['-C', repo, 'init', '-q', '-b', 'main'])
  })

  afterEach(() => {
    fs.rmSync(repo, {recursive: true, force: true})
  })

  it('deletes the repository-wide locks a killed git left behind hours ago', () => {
    old(path.join(repo, '.git', 'packed-refs.lock'))
    old(path.join(repo, '.git', 'config.lock'))

    expect(removeStaleGitLocks(repo).sort()).toEqual(['config.lock', 'packed-refs.lock'])
    expect(fs.existsSync(path.join(repo, '.git', 'packed-refs.lock'))).toBe(false)
  })

  it('keeps a fresh lock: a git command may be running', () => {
    fs.writeFileSync(path.join(repo, '.git', 'packed-refs.lock'), '')

    expect(removeStaleGitLocks(repo)).toEqual([])
    expect(fs.existsSync(path.join(repo, '.git', 'packed-refs.lock'))).toBe(true)
  })

  it('leaves files that are not git locks', () => {
    old(path.join(repo, '.git', 'automator.lock'))

    expect(removeStaleGitLocks(repo)).toEqual([])
  })

  it('does nothing outside a git checkout', () => {
    expect(removeStaleGitLocks(path.join(repo, 'missing'))).toEqual([])
  })
})

describe('parseBranchHolders', () => {
  it('returns the folders that have the branch checked out, nothing else', () => {
    const raw = [
      'worktree /r/acme/widget\0HEAD aaa\0branch refs/heads/main',
      'worktree /w/ACME/CYAU-11-1\0HEAD bbb\0branch refs/heads/ticket/CYAU-11',
      'worktree /w/ACME/CYAU-11\0HEAD ccc\0detached',
      'worktree /w/ACME/CYAU-110-1\0HEAD ddd\0branch refs/heads/ticket/CYAU-110\0',
    ].join('\0\0')
    expect(parseBranchHolders(raw, 'ticket/CYAU-11')).toEqual(['/w/ACME/CYAU-11-1'])
    expect(parseBranchHolders('', 'ticket/CYAU-11')).toEqual([])
  })
})

// CYAU-281 — risk R-4: the branch is never pulled from under a session still working in the previous folder.
describe('folderHasLiveProcesses', () => {
  let root: string
  let folder: string
  let proc: string

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'automator-ws-live-')))
    folder = path.join(root, 'CYAU-11-1')
    fs.mkdirSync(path.join(folder, 'src'), {recursive: true})
    proc = path.join(root, 'proc')
    fs.mkdirSync(proc)
  })

  afterEach(() => {
    fs.rmSync(root, {recursive: true, force: true})
  })

  // A fake process table: `<pid>/cwd` is a symlink to the working directory, as in /proc.
  const processIn = (pid: string, cwd: string): void => {
    fs.mkdirSync(path.join(proc, pid))
    fs.symlinkSync(cwd, path.join(proc, pid, 'cwd'))
  }

  it('Linux: a process working in the folder, or below it, makes it in use', () => {
    processIn('101', root)
    expect(folderHasLiveProcesses(folder, {platform: 'linux', procRoot: proc})).toBe(false)
    processIn('102', path.join(folder, 'src'))
    expect(folderHasLiveProcesses(folder, {platform: 'linux', procRoot: proc})).toBe(true)
  })

  it('Linux: entries that are not processes, or whose cwd cannot be read, are ignored', () => {
    fs.mkdirSync(path.join(proc, 'self-info'))
    fs.mkdirSync(path.join(proc, '103'))
    expect(folderHasLiveProcesses(folder, {platform: 'linux', procRoot: proc})).toBe(false)
  })

  it('Linux: an unreadable process table counts as in use (fail-closed)', () => {
    expect(folderHasLiveProcesses(folder, {platform: 'linux', procRoot: path.join(root, 'missing')})).toBe(true)
  })

  it('a folder that no longer exists has nobody inside', () => {
    expect(folderHasLiveProcesses(path.join(root, 'gone'), {platform: 'linux', procRoot: path.join(root, 'missing')})).toBe(false)
  })

  it('elsewhere: reads the working directories from lsof, fail-closed when it gives nothing', () => {
    const real = fs.realpathSync(folder)
    const lsof = (status: number, stdout: string) => vi.fn(() => ({status, stdout, stderr: ''})) as unknown as GitSpawnSync
    expect(folderHasLiveProcesses(folder, {platform: 'darwin', spawn: lsof(0, `p1\nn/\np2\nn${real}/src\n`)})).toBe(true)
    expect(folderHasLiveProcesses(folder, {platform: 'darwin', spawn: lsof(0, 'p1\nn/\n')})).toBe(false)
    expect(folderHasLiveProcesses(folder, {platform: 'darwin', spawn: lsof(1, '')})).toBe(true)
  })

  it.runIf(process.platform === 'linux')('the real probe sees a live process working in the folder, and not once it ended', async () => {
    const child = spawn('sleep', ['30'], {cwd: folder, stdio: 'ignore'})
    try {
      await new Promise((resolve, reject) => {
        child.once('spawn', resolve)
        child.once('error', reject)
      })
      expect(folderHasLiveProcesses(folder)).toBe(true)
    } finally {
      child.kill('SIGKILL')
    }
    if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once('exit', resolve))
    expect(folderHasLiveProcesses(folder)).toBe(false)
  })
})
