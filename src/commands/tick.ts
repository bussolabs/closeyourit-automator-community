import * as path from 'node:path'
import {Flags} from '@oclif/core'
import {BaseCommand} from '../base'
import {loadPlaybook} from '../lib/playbook'
import {selectDue} from '../lib/scheduler'
import {loadState} from '../lib/state'
import {runOnce, type RunOnceOptions, type RunOnceResult} from '../lib/runner'
import {loadSecrets, secretCapabilities, type Secrets} from '../lib/config'
import {combineBeats, heartbeatMissingReason, makeHeartbeat} from '../lib/heartbeat'
import {hostEngines} from '../lib/host-engines'
import {makeLeaseRenewer} from '../lib/lease'
import {makeOrgClaudeCredentialReconciler} from '../lib/org-claude-credential'
import {makeOrgOpenrouterKeyReconciler} from '../lib/org-openrouter-credential'
import {makeSkillsReconciler} from '../lib/skills-manifest'
import {makeSync, syncStop, type SyncBlock} from '../lib/sync'
import {agentConversationsDir, logsDir, lockPath, playbookPath, skillsModeEnabled, statePath, updateDrainPath} from '../lib/paths'
import {updateDrainPending} from '../lib/update-drain'
import {localConversationStore} from '../lib/agent-conversation'
import {agentCodexHome} from '../lib/executor'
import {type Playbook} from '../lib/schema'
import {type TicketQueueTarget} from '../lib/runner'
import {makeGithubTokenFetcher} from '../lib/github-token'
import {makeQueueClaimer, makeQueueDeferrer, makeTicketPreflight, resolveHostFlowConcurrency} from '../lib/ticket-preflight'
import {detectPlatform, type OsPlatform} from '../lib/service'

export default class Tick extends BaseCommand {
  static description = 'Esegue una singola iterazione: valuta le azioni due e le lancia (invocato dal servizio)'

  static examples = ['<%= config.bin %> tick', '<%= config.bin %> tick --dry-run --json']

  static flags = {
    'dry-run': Flags.boolean({description: 'Elenca le azioni due senza eseguirle'}),
    playbook: Flags.string({description: 'Path del playbook (default: ./playbook.yml o AUTOMATOR_PLAYBOOK)'}),
  }

  /** Test seam: a real operational iteration is available only on Linux. */
  protected currentPlatform(): OsPlatform {
    return detectPlatform()
  }

  /** Test seam: the monitor beat, which writes the engines the server declares into the shared list. */
  protected hostBeat(secrets: Secrets): ReturnType<typeof makeHeartbeat> {
    return makeHeartbeat(secrets, {version: this.config.version, engines: hostEngines})
  }

  /** Test seam: the drain signal of an update waiting for the free machine (CYAU-356). */
  protected updatePending(): boolean {
    return updateDrainPending(updateDrainPath(lockPath()))
  }

  /** Test seam: the iteration itself. */
  protected runIteration(options: RunOnceOptions): Promise<RunOnceResult> {
    return runOnce(options)
  }

  async run(): Promise<unknown> {
    this.currentPlatform()
    const {flags} = await this.parse(Tick)
    const file = playbookPath(flags.playbook)
    const playbookDir = path.dirname(file)
    const now = new Date()
    const secrets = loadSecrets()
    const sync = makeSync(secrets, (message) => {
      if (!this.jsonEnabled()) this.log(message)
    })

    if (flags['dry-run']) {
      // The dry-run stays on the local playbook (shows the file's schedule, does not touch the network).
      const playbook = loadPlaybook(file)
      const selection = selectDue(playbook, loadState(statePath()), now)
      const payload = {
        dryRun: true,
        due: selection.due.map((entry) => ({name: entry.name, reason: entry.decision.reason})),
        seed: selection.seed.map((entry) => entry.name),
        errors: selection.errors,
      }
      if (!this.jsonEnabled()) {
        this.log(`due: ${payload.due.map((d) => d.name).join(', ') || '(nessuna)'}`)
        this.log(`seed: ${payload.seed.join(', ') || '(nessuna)'}`)
        if (payload.errors.length > 0) this.log(`errori schedule: ${payload.errors.map((e) => e.name).join(', ')}`)
      }
      return payload
    }

    // Agent source: API (sync configured) or local playbook file.
    let playbook: Playbook
    let authorizedCwds: Record<string, string> | undefined
    let ticketQueues: Record<string, TicketQueueTarget> | undefined
    if (sync) {
      let issue: SyncBlock | undefined
      const synced = await sync(action => { issue = action })
      if (!synced) {
        if (issue) {
          const stop = syncStop(issue)
          await this.hostBeat(secrets)?.(false, [stop]).catch(() => undefined)
          if (!this.jsonEnabled()) this.log(stop.reason)
        }
        if (!this.jsonEnabled()) this.log('sync: niente da eseguire')
        return {skipped: true, executed: [], seeded: [], scheduleErrors: [], pruned: 0}
      }

      playbook = synced.playbook
      authorizedCwds = synced.authorizedCwds
      ticketQueues = synced.ticketQueues
    } else {
      playbook = loadPlaybook(file)
    }

    // CYAU-356: a tick launched by hand respects the update waiting for the free machine, as the daemon does —
    // otherwise it would take a ticket and keep the machine busy for the whole wait.
    if (this.updatePending()) {
      if (!this.jsonEnabled()) this.log('skip: aggiornamento in attesa della macchina libera, nessun lavoro nuovo')
      return {skipped: true, executed: [], seeded: [], scheduleErrors: [], pruned: 0}
    }

    // CYAU-220: a tick launched by hand says the same thing the daemon says when the machine cannot beat.
    const heartbeatMissing = heartbeatMissingReason(secrets)
    if (heartbeatMissing && !this.jsonEnabled()) this.log(heartbeatMissing)
    // CYAU-224: the tick sees the same Claude credential the daemon would.
    await makeOrgClaudeCredentialReconciler(secrets, {log: (message) => this.log(message)})?.(true)
    await makeOrgOpenrouterKeyReconciler(secrets, {log: (message) => this.log(message)})?.(true)
    // CYAU-305: a single tick is a new process, so its list of engines starts empty, and the round beats only after
    // its claims. One beat now reads the list before asking for work; without it a machine all on Codex would stop
    // on Claude's quota at every tick. `last_stops` is left untouched: the beat at the end of the round sends the
    // real outcome and replaces the list again.
    const beat = this.hostBeat(secrets)
    await beat?.(true).catch(() => undefined)
    const result = await this.runIteration({
      playbook,
      playbookDir,
      now,
      stateFile: statePath(),
      logDir: logsDir(),
      lockFile: lockPath(),
      label: 'automator',
      secrets: secretCapabilities(secrets),
      // Host beat: monitor heartbeat + renewal of the active leases (a tick keeps the held leases alive) +
      // reconciliation of the skill bundle with the server pin (CYAU-129). A single `tick` runs it too: whoever
      // debugs by hand must see the same machine the daemon will see, not one with a different bundle.
      heartbeat: combineBeats(
        beat,
        makeLeaseRenewer(secrets),
        makeSkillsReconciler(secrets, {log: (message) => this.log(message)}),
      ),
      authorizedCwds,
      ticketQueues,
      preflight: makeTicketPreflight(secrets),
      // CYAU-101: a stop with a candidate in hand puts the ticket on hold server-side, so the project
      // queue advances instead of fetching the same ticket again at every tick.
      deferQueue: makeQueueDeferrer(secrets),
      // CYAU-169: the dispatch asks for work with the atomic claim, so several tickets of the SAME queue
      // can run together up to the cap instead of waiting one tick each.
      claimQueue: makeQueueClaimer(secrets, {engines: hostEngines}),
      // CYAU-248: each ticket session gets a one-hour GitHub token for its own repository.
      githubToken: makeGithubTokenFetcher(secrets, {log: (message) => this.log(message)}),
      // CYAU-285: a phase interrupted by a restart resumes its agent conversation when its file is still here.
      conversations: localConversationStore(agentConversationsDir(), () => agentCodexHome()),
      // Skill-mode (CYAU-69): dispatch via bounded pool, cap = host-scoped max_parallel. The resolver is invoked
      // by runOnce ONLY in skill-mode (no policy call in prompt-mode).
      skillsMode: skillsModeEnabled(),
      flowMaxParallel: () => resolveHostFlowConcurrency(secrets, now),
    })

    if (!this.jsonEnabled()) {
      if (result.skipped) this.log('skip: tick già in corso (lock detenuto)')
      else {
        this.log(`eseguite: ${result.executed.map((e) => `${e.name}=${e.status}`).join(', ') || '(nessuna)'}`)
        for (const stopped of result.preflightStopped) {
          this.log(`preflight stop "${stopped.name}" [${stopped.state}]: ${stopped.reason}`)
        }
      }
    }

    return result
  }
}
