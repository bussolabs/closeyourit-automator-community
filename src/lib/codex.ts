import {sessionSettings} from './session-settings'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import {resolveGitLayout} from './ticket-repo-guard'
import {type CodexActionT} from './schema'
import {CODEX_MODEL} from './models'
import {extractRetryFindings} from './claude'
import {FLOW_STEPS, SKILL_PLUGIN} from './flow-engine'
import {ESCAPE_SOCKET_PATHS, SANDBOX_DENIED_READ_PATHS, sandboxAllowedDomains} from './guardrails'
import {guardrailsSettingsPath} from './paths'
import {type AgentConversation, isConversationId, resumePrompt} from './agent-conversation'

// Codex provider-specific logic (CYAU-4), twin of claude.ts: building the `codex exec` argv.
// The execution ENGINE (spawn/timeout/log/on_failure) stays generic in executor.ts;
// the ORCHESTRATION (start + healthCheck) lives in CodexRuntime (runtime.ts).
//
// Security model (CYAU-25): the PRIMARY control is the runtime-agnostic command policy of the process wrapper
// (executor.runAction), which applies to every runtime. Codex adds as an ADDITIONAL DEFENCE the native SANDBOX
// (`read-only`/`workspace-write`, `danger-full-access` not exposed by the schema), disabled network and the `.rules`
// policy installed by the Automator. The user config is ignored, so sandbox and approval policy cannot be
// loosened by the local configuration; the rules forbid sensitive operations inside the session.
//
// Outcome: `codex exec` exits with code ≠0 when the turn fails or is interrupted (official source
// codex-rs/exec/src/lib.rs). The exit code is therefore the source of truth for the status — no downgrade of an
// exit-0 as for claude (`is_error`): the generic engine receives no `isError` predicate.

/** Binary of the headless Codex CLI (npm package `@openai/codex`). */
export const CODEX_BIN = 'codex'
const DENY_SHELL_HOOK = 'hooks.PreToolUse=[{matcher="^(Bash|Shell|shell|shell_command|exec_command)$", hooks=[{type="command", command="/bin/sh -c \'exit 2\'", timeout=5}]}]'

/**
 * Argv for a codex action (without the binary):
 * `--ask-for-approval never exec --ignore-user-config --sandbox <mode> ... -- <prompt>`.
 * `codex exec` is the non-interactive (headless) mode.
 * - `--sandbox` is ALWAYS present (default `read-only` from the schema): the automator is authoritative on confinement
 *   instead of inheriting the level from the local config `~/.codex/config.toml` (which could be more permissive).
 *   The authorized working directory is inherited by the child process (cwd resolved in executor.ts); `workspace-write`
 *   confines Codex's writes to that directory.
 * - In every mode it forces `-c sandbox_workspace_write.network_access=false` (CYAU-25): the sandbox confines
 *   the FILESYSTEM, but the NETWORK is a separate axis — off by default BUT overridable in the local config.
 *   Without this override a Codex agent could `git push`/deploy over the network during its own turn,
 *   bypassing the command policy (which inspects the actions' commands, not the agent's INTERNAL commands). Same
 *   philosophy as an always explicit `--sandbox`: authoritative regardless of the local config.
 * - `--ignore-user-config` prevents `config.toml` from overriding these choices; `--ask-for-approval never`
 *   avoids hanging prompts. The installed `.rules` policy stays loaded (it is disabled only with `--ignore-rules`,
 *   a flag the Automator does not expose).
 * - The prompt is a POSITIONAL argument, preceded by `--` (end of options): without it, a `run` starting with
 *   `-` would be interpreted as a flag (e.g. `-c`/`--config` → config override), not as a prompt.
 *
 * A phase skill (`action.skill`, CYRA-921) takes `buildCodexSkillArgv` instead: same hooks, network allowlist and
 * workspace-only writes as Claude's skill-mode. This argv stays for the reviewer and the playbook actions.
 */
export function buildCodexArgv(
  action: CodexActionT,
  guardrailsSettings: string = guardrailsSettingsPath(),
  cwd?: string,
  options: CodexArgvOptions = {},
): string[] {
  if (action.skill) return buildCodexSkillArgv(action, action.skill, guardrailsSettings, cwd, options)
  const args = [
    '--ask-for-approval',
    'never',
    '--dangerously-bypass-hook-trust',
    'exec',
    '--json',
    ...(options.lastMessageFile ? ['--output-last-message', options.lastMessageFile] : []),
    '--ignore-user-config',
    '--sandbox',
    action.sandbox,
    '-c',
    'sandbox_workspace_write.network_access=false',
    '-c',
    'features.hooks=true',
    '-c',
    DENY_SHELL_HOOK,
    '-c',
    'shell_environment_policy.inherit="none"',
  ]
  args.push('--model', action.model ?? CODEX_MODEL)
  args.push('--', action.run)
  return args
}

// Claude hook matchers → the Codex tool they guard. Codex sends shell commands as `Bash` with `{command}`, like
// Claude, and file edits as `apply_patch` with the patch text (require-worktree.mjs reads both).
const CODEX_HOOK_MATCHERS: Readonly<Record<string, string>> = {
  'Bash': '^Bash$',
  'Edit|Write|MultiEdit|NotebookEdit': '^apply_patch$',
}
const HOOK_TIMEOUT_SECONDS = 60
const PERMISSIONS_PROFILE = 'automator'

/**
 * CYRA-921 — argv of a phase skill run by Codex. Parity with Claude's skill-mode, verified on Ubuntu 24.04:
 *  - the guardrail hooks are the SAME commands Claude runs (read from the installed, hash-pinned Claude settings),
 *    so a command or an edit is judged by the same code whichever engine asks;
 *  - writes only in the session's workspace (the ticket worktree), the rest of the filesystem read-only;
 *  - network only through Codex's managed proxy, to the same domains Claude's sandbox allows;
 *  - `--ignore-rules`: the `.rules` policy forbids git, which the skills need. Claude has no such layer either:
 *    push and deploy are judged by the hooks (guard-branch-push, block-production) and the command policy.
 * Without the installed hooks the argv is not built (fail-closed): an unguarded skill session never starts.
 */
function buildCodexSkillArgv(
  action: CodexActionT,
  skill: NonNullable<CodexActionT['skill']>,
  guardrailsSettings: string,
  cwd: string | undefined,
  options: CodexArgvOptions,
): string[] {
  const gitRoots = action.sandbox === 'workspace-write' ? ticketGitWritableRoots(cwd) : []
  const filesystem = ['":root"="read"', `":workspace_roots"="${action.sandbox === 'workspace-write' ? 'write' : 'read'}"`, ...gitRoots.map((root) => `${JSON.stringify(root)}="write"`),
    ...hiddenCredentialPaths().map((entry) => `${JSON.stringify(entry)}="none"`),
    ...hiddenSocketPaths(options.resolvePath).map((socket) => `${JSON.stringify(socket)}="none"`)]
    .join(', ')
  const prompt = skillPrompt(skill, action.run)
  const domains = sandboxAllowedDomains().map((domain) => `${JSON.stringify(domain)}="allow"`).join(', ')
  const conversation = options.lastMessageFile ? options.conversation : undefined
  const resume = conversation?.mode === 'resume' && isConversationId(conversation.id) ? conversation : undefined
  return [
    '--ask-for-approval', 'never',
    '--dangerously-bypass-hook-trust',
    'exec',
    ...(resume ? ['resume'] : []),
    // CYAU-285 — the events on stdout carry the conversation name (`thread.started`), so the result moves to a file.
    '--json',
    ...(options.lastMessageFile ? ['--output-last-message', options.lastMessageFile] : []),
    '--ignore-user-config',
    '--ignore-rules',
    '-c', 'features.hooks=true',
    '-c', 'features.network_proxy=true',
    '-c', `hooks.PreToolUse=${codexHooks(guardrailsSettings, action, cwd ?? process.cwd())}`,
    '-c', `default_permissions="${PERMISSIONS_PROFILE}"`,
    '-c', `permissions.${PERMISSIONS_PROFILE}.filesystem={${filesystem}}`,
    '-c', `permissions.${PERMISSIONS_PROFILE}.network.enabled=true`,
    '-c', `permissions.${PERMISSIONS_PROFILE}.network.domains={${domains}}`,
    // The tests of a Rails ticket need the local Postgres, a Unix socket. Codex 0.162 opens Unix sockets only
    // all together (a single path is still refused, tried on Ubuntu 24.04); the escape sockets are hidden above.
    '-c', `permissions.${PERMISSIONS_PROFILE}.network.dangerously_allow_all_unix_sockets=true`,
    // The executor already builds the session env (cyi credential, no managed secrets): the skill scripts need it.
    '-c', 'shell_environment_policy.inherit="all"',
    // CYAU-338 — Codex runs every command through a login shell, which rereads /etc/profile: there the system
    // profile rewrites PATH and drops the folder of `cyi`. A plain shell keeps the PATH the automator passes.
    '-c', 'allow_login_shell=false',
    '--model', action.model ?? CODEX_MODEL,
    // A resumed conversation already holds the original instruction: it is asked to carry on, not to start over,
    // or to rewrite its result (CYAU-353).
    ...(resume ? ['--', resume.id, resumePrompt(resume)] : ['--', prompt]),
  ]
}

/**
 * The instruction of a phase skill for an engine without the Claude plugin loader: where the skill file is, its input,
 * and the trusted preamble (approved plan, retry findings) the runner put in front of `run`. CYAU-288 — the agent
 * protocol engine sends the same one.
 */
export function skillPrompt(skill: {command: string; args?: string; plugin_dir: string}, run: string): string {
  const step = skillStep(skill.command)
  const invocation = `Use $${step} at ${skill.plugin_dir}/skills/${step}/SKILL.md${skill.args ? ` with this input: ${skill.args}` : ''}`
  const retryFindings = extractRetryFindings(run)
  return retryFindings ? `${invocation}\n\n${retryFindings}` : invocation
}

export interface CodexArgvOptions {
  /**
   * CYAU-285 — the conversation of a phase skill session. Codex does not take a name from outside: a new
   * conversation announces its own in the first event, so the session runs with `--json` and its result is read
   * from `lastMessageFile`. Events are always enabled; without the file only conversation resume is disabled.
   */
  conversation?: AgentConversation
  lastMessageFile?: string
  /** Resolves a path through its links; a missing path comes back as it is. Injected by the tests. */
  resolvePath?: (path: string) => string
}

function realPathOrSame(target: string): string {
  try {
    return fs.realpathSync(target)
  } catch {
    return target
  }
}

/**
 * The escape sockets to hide, each by its real path and only once. Where `/var/run` is a link to `/run` and the
 * socket exists (a host with Docker), naming it through the link made the sandbox fail before the session started:
 * every Codex phase session on the Raspberry hosts died in half a second (seen on AAC-13).
 */
export function hiddenSocketPaths(resolvePath: (path: string) => string = realPathOrSame): string[] {
  return [...new Set(ESCAPE_SOCKET_PATHS.map((socket) => resolvePath(socket)))]
}

/**
 * CYAU-310 — the credential folders Claude's sandbox may not read (`SANDBOX_DENIED_READ_PATHS` but the escape sockets),
 * resolved from the session user's home. Codex and the ACP sandbox hide the same list, so the engines cannot drift.
 * Only the session commands are denied: Codex itself still reads its own authentication outside the sandbox.
 */
export function hiddenCredentialPaths(home: string = os.homedir()): string[] {
  return SANDBOX_DENIED_READ_PATHS.filter((entry) => !(ESCAPE_SOCKET_PATHS as readonly string[]).includes(entry))
    .map((entry) => (entry.startsWith('~/') ? path.join(home, entry.slice(2)) : entry))
}

/** What a Codex `--json` session told about itself: its conversation name and its last message. */
export interface CodexEventSummary {
  threadId?: string
  lastMessage?: string
}

/**
 * Reads one `--json` event. Returns the conversation name of `thread.started` (only a UUID) and the text of a
 * completed agent message, which is the session's result when it is the last one.
 */
export function readCodexEvent(event: Record<string, unknown>): CodexEventSummary {
  if (event.type === 'thread.started' && isConversationId(event.thread_id)) return {threadId: event.thread_id}
  const item = event.item
  if (event.type === 'item.completed' && typeof item === 'object' && item !== null && !Array.isArray(item)) {
    const {type, text} = item as {type?: unknown; text?: unknown}
    if (type === 'agent_message' && typeof text === 'string') return {lastMessage: text}
  }
  return {}
}

/**
 * The Git data a commit and a push of the ticket worktree write to, outside the worktree itself: the worktree's own
 * git dir, the shared objects, the `ticket/` branches with their reflogs, origin's remote-tracking refs and the tags. Not `main`,
 * not the config, not the hooks. Measured on Ubuntu 24.04: without them `commit.sh` fails on a read-only index.
 * Created beforehand, so a first commit or push finds them. Not a linked worktree → no session.
 */
export function ticketGitWritableRoots(cwd: string | undefined): string[] {
  if (!cwd) throw new Error('a Codex write phase needs the ticket worktree as cwd')
  // CYAU-323 — the directories the host decided, never the ones the folder's `.git` file names: an earlier session
  // could have pointed it anywhere, and this list becomes the next session's write permission.
  const layout = resolveGitLayout(cwd)
  const gitDir = layout?.gitDir
  const commonDir = layout?.commonDir
  if (!gitDir || !commonDir || gitDir === commonDir) throw new Error(`not a linked Git worktree: ${cwd}`)
  const roots = [
    gitDir,
    path.join(commonDir, 'objects'),
    path.join(commonDir, 'refs', 'heads', 'ticket'),
    path.join(commonDir, 'logs', 'refs', 'heads', 'ticket'),
    // All of origin's remote-tracking refs, not only ticket/: sync-main.sh fetches main, which moves
    // refs/remotes/origin/main (CYRA-1193). They mirror the remote; the local main stays read-only.
    path.join(commonDir, 'refs', 'remotes', 'origin'),
    path.join(commonDir, 'logs', 'refs', 'remotes', 'origin'),
    // CYAU-343 — release.sh creates the version tag locally, then pushes it: with the tags read-only every
    // staging or production release that ran on Codex stopped after the merge, with nothing published.
    path.join(commonDir, 'refs', 'tags'),
  ]
  for (const root of roots) fs.mkdirSync(root, {recursive: true})
  return roots
}

function skillStep(command: string): string {
  const [plugin, step, ...rest] = command.replace(/^\//, '').split(':')
  if (plugin !== SKILL_PLUGIN || rest.length > 0 || !(FLOW_STEPS as readonly string[]).includes(step ?? '')) {
    throw new Error(`skill not runnable by Codex: ${command}`)
  }
  return step!
}

/** The Claude PreToolUse hooks as a Codex TOML inline array. Any surprise in the settings stops the session. */
function codexHooks(settingsPath: string, action: CodexActionT, cwd: string): string {
  const settings = sessionSettings(settingsPath, action, cwd) as {hooks?: {PreToolUse?: unknown}}
  const groups = settings.hooks?.PreToolUse
  if (!Array.isArray(groups) || groups.length === 0) throw new Error('guardrail hooks missing from the settings')
  const rendered = groups.map((group: {matcher?: unknown; hooks?: unknown}) => {
    const matcher = typeof group.matcher === 'string' ? CODEX_HOOK_MATCHERS[group.matcher] : undefined
    if (!matcher || !Array.isArray(group.hooks) || group.hooks.length === 0) {
      throw new Error(`guardrail hook not translatable for Codex: ${String(group.matcher)}`)
    }
    const hooks = group.hooks.map((hook: {type?: unknown; command?: unknown}) => {
      if (hook.type !== 'command' || typeof hook.command !== 'string') throw new Error('invalid guardrail hook')
      return `{type="command", command=${JSON.stringify(hook.command)}, timeout=${HOOK_TIMEOUT_SECONDS}}`
    })
    return `{matcher=${JSON.stringify(matcher)}, hooks=[${hooks.join(', ')}]}`
  })
  return `[${rendered.join(', ')}]`
}
