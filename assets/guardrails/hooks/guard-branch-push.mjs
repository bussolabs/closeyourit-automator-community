// PreToolUse/Bash guardrail — allows `git push` ONLY on the ticket/… branch created with the worktree.
// Blocks: force-push, and any push towards a protected branch (main/master/develop/staging/production
// /release/hotfix) or a push that does not concern a ticket/ branch. Hook contract: stdin JSON, exit 2 = block.
import {fileURLToPath} from 'node:url'

const IS_GIT_OR_PUSH = /(?:^|[\s/])git\b|\bpush\b/i
const DYNAMIC_SHELL_SYNTAX = /[$`*?\[\]{}~]/u
const OBFUSCATING_SHELL_SYNTAX = /[\\'"]/u
const GIT_OR_PUSH = /\b(?:git|push)\b/i
// Syntactic allowlist: a single refspec, without `+`, `src:dst` mappings, wrappers, expansions or arbitrary
// options. Anything that contains a push but does not have this shape is blocked fail-closed.
// `-u` stays ALLOWED (the automator uses it from outside the sandbox, where it works) but must NOT be suggested:
// in the agent session it writes the upstream into the config of the SHARED repository, outside the worktree and
// read-only under the sandbox → the push succeeds but git exits non-zero with «could not lock config file»
// and the delivery is thrown away. The message below therefore shows the form without `-u`.
const SAFE_PUSH = /^git\s+push(?:\s+(?:-u|--set-upstream))?\s+origin\s+ticket\/[A-Za-z0-9][A-Za-z0-9._\/-]*\s*$/i
const SAFE_GIT_READ = /^git\s+(?:status|rev-parse\s+(?:HEAD|--show-toplevel))\s*$/i
// CYAU-363 — a command that names neither git nor push may use expansions in its ARGUMENTS (`cat ~/file`,
// `echo $HOME`), but never to build the command it runs. Command and process substitution hide a command
// inside another one: always forbidden.
const COMMAND_SUBSTITUTION = /`|[$<>]\(/u
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/u
const REDIRECTION = /^\d*(?:&?>>?|<<?<?|[<>]&?)/u
const BARE_REDIRECTION = /^\d*(?:&?>>?|<<?<?|[<>]&?)$/u
// Allowlist, fail-closed: commands that never run their arguments (nor their stdin) as a command. On a line
// that carries an expansion EVERY command must be one of these: any other name — a keyword, a launcher such as
// `setsid` or `nohup`, a shell reading the pipe — could run a push spelled with `$'\x67…'`, globs or braces,
// which never shows the words git or push. Never add a command with an exec option (`find -exec`, `sed e`,
// `awk system()`, `sort --compress-program`, `rg --pre`, `tar --to-command`, `xargs`).
const EXPANSION_SAFE_COMMANDS = new Set([
  'cat', 'ls', 'echo', 'printf', 'head', 'tail', 'wc', 'stat', 'file', 'du', 'df', 'realpath', 'readlink',
  'dirname', 'basename', 'pwd', 'cd', 'test', '[', '[[', 'true', 'false', 'grep', 'cut', 'tr', 'uniq', 'cmp',
  'diff', 'mkdir', 'touch', 'which',
])

// CYAU-309 — the session's GitHub token can merge and publish releases: only this check stands between it and
// main. GitHub CLI is a closed list: open, list, read and comment a pull request, and read its checks. Merge,
// release, review, `gh api` (reads included), `gh auth` and every other family are refused. The command name and
// the verb must be literal; quoted arguments (`--title "…"`) stay allowed.
const SAFE_GH = /^gh\s+(?:pr\s+(?:create|list|view|diff|checks|comment|status)|run\s+(?:list|view))(?=\s|$)/
// Commands that never run another command named in their arguments: `git log --grep gh` or `cyi … -m gh` is
// data, not a gh invocation. Any other command carrying the word `gh` (`nohup gh …`, `xargs gh …`) is one.
const NON_LAUNCHING_COMMANDS = new Set([
  ...EXPANSION_SAFE_COMMANDS, 'git', 'cyi', 'closeyourit', 'jq', 'cp', 'mv', 'rm', 'rmdir', 'tee', 'chmod', 'ln',
])
// Reading the token: its variable (also through `${!name}` indirection) or the process environment in /proc.
const TOKEN_READ = /\$\{?!|\$\{?(?:GH|GITHUB)_(?:ENTERPRISE_)?TOKEN\b|(?:^|[\s'"=:<>(])\/proc(?:\/|\s|$|['")])|(?:^|[\s/'"])environ\b/
// Leading assignments a gh read may carry: a writable cache, no pager, no prompt. Never GH_HOST, GH_REPO or a token.
const GH_SAFE_ASSIGNMENTS = /^(?:(?:XDG_CACHE_HOME|GH_PAGER|PAGER|NO_COLOR|GH_PROMPT_DISABLED)=[^\s$`'"\\]*\s+)*/
const GH_ALLOWED_HINT =
  'con gh sono ammessi solo gh pr create|list|view|diff|checks|comment|status e gh run list|view. ' +
  'Merge, rilasci, revisioni, gh api e gh auth passano solo dagli strumenti ufficiali di consegna e rilascio.'

/**
 * CYAU-309 — GitHub CLI, the token and the GitHub API. Every simple command that runs gh — by name, by path or
 * behind any command that is not data-only — must be one of the SAFE_GH forms, written literally.
 */
function evaluateGitHub(command) {
  if (TOKEN_READ.test(command) || TOKEN_READ.test(normalizeShell(command))) {
    return {blocked: true, reason: 'guardrail github: leggere la chiave di GitHub (variabile, /proc o gh auth) non è consentito.'}
  }
  for (const simple of simpleCommands(command)) {
    const words = tokenizeWords(simple)
    let i = 0
    while (i < words.length && (ASSIGNMENT.test(words[i]) || REDIRECTION.test(words[i]))) {
      i += !ASSIGNMENT.test(words[i]) && BARE_REDIRECTION.test(words[i]) ? 2 : 1
    }
    if (i >= words.length) continue
    const name = commandBase(words[i])
    const normalized = normalizeShell(simple)
    if (HTTP_CLIENT.test(normalized) && GITHUB_HOST.test(normalized)) {
      return {blocked: true, reason: `guardrail github: chiamate dirette alle interfacce di GitHub non sono consentite; ${GH_ALLOWED_HINT}`}
    }
    const runsGh = name === 'gh' || (!NON_LAUNCHING_COMMANDS.has(name) && words.slice(i + 1).some((word) => commandBase(word) === 'gh'))
    if (runsGh && !SAFE_GH.test(simple.trim().replace(GH_SAFE_ASSIGNMENTS, ''))) {
      return {blocked: true, reason: `guardrail github: ${GH_ALLOWED_HINT}`}
    }
  }
  return {blocked: false}
}

function commandBase(word) {
  return word.slice(word.lastIndexOf('/') + 1)
}
// Direct calls to the GitHub API outside gh: the same lever as `gh api`.
const HTTP_CLIENT = /(?:^|[\s/])(?:curl|wget|http|https|xh)(?:\s|$)/i
const GITHUB_HOST = /github(?:usercontent)?\.com|\bghe\.io\b/i

/** @param {unknown} command The proposed Bash command. @returns {{blocked: boolean, reason?: string}} */
export function evaluate(command) {
  if (typeof command !== 'string') return {blocked: false}
  const github = evaluateGitHub(command)
  if (github.blocked) return github
  const segments = shellSegments(command).map((original) => ({original, normalized: normalizeShell(original)}))
  const gitLike = segments.filter(({normalized}) => IS_GIT_OR_PUSH.test(normalized))
  // Expansions and substitutions can build the launcher and the verb across several segments (`$g $p`):
  // next to a git/push marker they are therefore always forbidden, fail-closed, and so is any command that
  // could run what they build. Quoting/escaping is forbidden when it obfuscates a git/push marker.
  if ((gitLike.length > 0 && segments.some(({original}) => DYNAMIC_SHELL_SYNTAX.test(original))) ||
      hidesCommandName(command) ||
      segments.some(({original, normalized}) => OBFUSCATING_SHELL_SYNTAX.test(original) && GIT_OR_PUSH.test(normalized))) {
    return {
      blocked: true,
      reason: 'guardrail push: espansioni, substitution, quoting ed escaping non sono consentiti nei comandi Git.',
    }
  }
  if (gitLike.length === 0) return {blocked: false}
  // The Git command must be the ENTIRE action: prefixes like `cd /tmp;` would change the authorized cwd.
  if (segments.length !== 1 || (!SAFE_PUSH.test(segments[0].original) && !SAFE_GIT_READ.test(segments[0].original))) {
    return {
      blocked: true,
      reason: 'guardrail push: consentito SOLO un singolo refspec ticket/… senza -C, force, wrapper, mapping o espansioni. Usa: git push origin ticket/<code>-<slug>',
    }
  }

  return {blocked: false}
}

function shellSegments(command) {
  const segments = []
  let current = ''
  let quote = null
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]
    if (char === '\\' && i + 1 < command.length) {
      current += char + command[++i]
    } else if (quote) {
      current += char
      if (char === quote) quote = null
    } else if (char === "'" || char === '"') {
      quote = char
      current += char
    } else if (char === ';' || char === '\n' || (char === '&' && command[i + 1] === '&') || (char === '|' && command[i + 1] === '|')) {
      if (current.trim()) segments.push(current)
      current = ''
      if ((char === '&' || char === '|') && command[i + 1] === char) i += 1
    } else current += char
  }
  if (current.trim()) segments.push(current)
  return segments
}

/**
 * true if an expansion can decide WHICH command runs: a substitution anywhere or, on a line that carries an
 * expansion or glob, any command (after skipping assignments and redirections) whose literal name is not in
 * EXPANSION_SAFE_COMMANDS. Commands are split on `;` `\n` `&` `|` `(` `)` honouring quotes.
 */
function hidesCommandName(command) {
  if (COMMAND_SUBSTITUTION.test(command)) return true
  if (!DYNAMIC_SHELL_SYNTAX.test(command)) return false
  return simpleCommands(command).some((simple) => {
    const words = tokenizeWords(simple)
    let i = 0
    while (i < words.length && (ASSIGNMENT.test(words[i]) || REDIRECTION.test(words[i]))) {
      i += !ASSIGNMENT.test(words[i]) && BARE_REDIRECTION.test(words[i]) ? 2 : 1
    }
    const name = words[i]
    if (name === undefined) return false // only assignments/redirections: nothing runs
    return !EXPANSION_SAFE_COMMANDS.has(name)
  })
}

function simpleCommands(command) {
  const commands = []
  let current = ''
  let quote = null
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]
    if (char === '\\' && i + 1 < command.length) {
      current += char + command[++i]
    } else if (quote) {
      current += char
      if (char === quote) quote = null
    } else if (char === "'" || char === '"') {
      quote = char
      current += char
    } else if (';\n&|()'.includes(char)) {
      if (current.trim()) commands.push(current)
      current = ''
    } else current += char
  }
  if (current.trim()) commands.push(current)
  return commands
}

/** Shell words of a simple command, quotes removed but boundaries kept (`FOO='a b'` stays one word). */
function tokenizeWords(command) {
  const words = []
  let current = ''
  let has = false
  let quote = null
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]
    if (quote) {
      if (char === quote) quote = null
      else if (quote === '"' && char === '\\' && i + 1 < command.length) current += command[++i]
      else current += char
    } else if (char === '\\' && i + 1 < command.length) {
      current += command[++i]
      has = true
    } else if (char === "'" || char === '"') {
      quote = char
      has = true
    } else if (/\s/u.test(char)) {
      if (has) words.push(current)
      current = ''
      has = false
    } else {
      current += char
      has = true
    }
  }
  if (has) words.push(current)
  return words
}

function normalizeShell(command) {
  let normalized = ''
  for (let i = 0; i < command.length; i += 1) {
    const char = command[i]
    if (char === '\\' && i + 1 < command.length) normalized += command[++i]
    else if (char === "'" || char === '"') {
      const quote = char
      while (++i < command.length && command[i] !== quote) {
        if (quote === '"' && command[i] === '\\' && i + 1 < command.length) normalized += command[++i]
        else normalized += command[i]
      }
    } else normalized += char
  }
  return normalized
}

async function readStdin() {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString('utf8')
}

export async function main() {
  let payload
  try {
    payload = JSON.parse(await readStdin())
  } catch {
    return blockInvalidPayload()
  }

  if (payload?.tool_name !== 'Bash' || typeof payload?.tool_input?.command !== 'string' || payload.tool_input.command.trim() === '') {
    return blockInvalidPayload()
  }

  const {blocked, reason} = evaluate(payload?.tool_input?.command)
  if (blocked) {
    process.stderr.write(`${reason}\n`)
    return process.exit(2)
  }

  return process.exit(0)
}

function blockInvalidPayload() {
  process.stderr.write('guardrail push: payload PreToolUse non valido; operazione bloccata.\n')
  return process.exit(2)
}

if (import.meta.url.startsWith('file:') && process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) void main()
