import {describe, expect, it} from 'vitest'
import {
  CYCLE_LIMIT_HUMAN_ACTION,
  CYCLE_LIMIT_REASON_PREFIX,
  STAGING_REWORK_HUMAN_ACTION,
  STAGING_REWORK_PLAIN_REASON,
  STAGING_REWORK_REASON_PREFIX,
  UNPARSABLE_REASON_CHARS,
  UNPARSABLE_TECHNICAL_DETAIL_CHARS,
  cycleLimitBlockedResult,
  cycleLimitReason,
  stagingReworkResult,
  syntheticBlockedResult,
  unparsableReason,
} from '../src/lib/unparsable-result'

// CYAU-192 — the per-phase shape is tested against the vendored schemas in `contract-agent-result*.test.ts`,
// and the runner path in `runner-workflow-delivery.test.ts`. What remains here are the boundaries of the text sent
// to the server: the reason is a line on the card, the excerpt is redacted and capped.
describe('unparsableReason', () => {
  it('prefisso fisso e rilievi separati da «; »', () => {
    expect(unparsableReason(['code: Required', 'state: Required'])).toBe('Risultato non interpretabile: code: Required; state: Required')
  })

  it('redacts and cleans the issues BEFORE the cut: a token quoted by the issue does not pass even halfway', () => {
    const token = `cyi_ah_${'C'.repeat(24)}`
    // The cut falls in the middle of the token: on raw text it would let a piece of it through.
    const padding = 'x'.repeat(UNPARSABLE_REASON_CHARS - 12)
    const reason = unparsableReason([`${padding}: received '\u001b[31m${token}'`])
    expect(reason).not.toContain(token)
    expect(reason).not.toContain(token.slice(0, 12))
    expect(reason).not.toContain('\u001b')
  })

  it('truncates the issues beyond the cap, without cutting the prefix', () => {
    const reason = unparsableReason(['x'.repeat(UNPARSABLE_REASON_CHARS + 50)])
    expect(reason.startsWith('Risultato non interpretabile: ')).toBe(true)
    expect(reason.endsWith('…')).toBe(true)
    expect(reason.length).toBe('Risultato non interpretabile: '.length + UNPARSABLE_REASON_CHARS + 1)
  })
})

describe('syntheticBlockedResult — technical_detail', () => {
  it('is redacted BEFORE the cut and cleaned of control sequences', () => {
    const token = `cyi_ah_${'B'.repeat(24)}`
    const stdout = `[31mrosso[0m ${token}\n${'y'.repeat(UNPARSABLE_TECHNICAL_DETAIL_CHARS * 2)}`
    const result = syntheticBlockedResult({phase: 'autopilot', code: 'CYAU-192', issues: ['code: Required'], stdout})
    const detail = (result.failure as {technical_detail: string}).technical_detail
    expect(detail).not.toContain(token)
    expect(detail).not.toContain('')
    expect(detail).toContain('rosso')
    expect(detail).toContain('caratteri omessi')
    expect(detail.length).toBeLessThan(UNPARSABLE_TECHNICAL_DETAIL_CHARS + 100)
  })
})

// CYRA-1197 — the host measured a real conflict with main: the block says so, and the server starts the round that
// resolves it instead of retrying the same unreadable session.
describe('syntheticBlockedResult — measured conflict with main', () => {
  it('declares merge_conflict, not retryable, on the autopilot', () => {
    const result = syntheticBlockedResult({phase: 'autopilot', code: 'STRA-47', issues: ['work_report.commit: Required'],
                                           stdout: '{}', mergeConflict: true})
    expect(result).toMatchObject({state: 'blocked', failure: {category: 'merge_conflict', retryable: false}})
  })

  it('keeps unknown and retryable without a measured conflict', () => {
    const result = syntheticBlockedResult({phase: 'autopilot', code: 'STRA-47', issues: ['x: y'], stdout: '{}'})
    expect(result).toMatchObject({failure: {category: 'unknown', retryable: true}})
  })
})

// CYAU-306 — red checks on the last allowed round: a block the server must NOT retry, with the CI's reason.
describe('cycleLimitBlockedResult', () => {
  it('declares a failed check, not retryable, with the reason and the human action', () => {
    const result = cycleLimitBlockedResult({code: 'CYAU-306', summary: 'CI rossa: ci / ci-gate'})
    expect(result).toEqual({
      contract_version: 2, code: 'CYAU-306', state: 'blocked', security_findings: [],
      failure: {
        category: 'quality_gate', retryable: false,
        summary: `${CYCLE_LIMIT_REASON_PREFIX}CI rossa: ci / ci-gate`,
        human_action: CYCLE_LIMIT_HUMAN_ACTION,
      },
    })
  })

  it('reuses the redaction of the unreadable result: redacted and cleaned BEFORE the cut', () => {
    const token = `cyi_ah_${'D'.repeat(24)}`
    const padding = 'x'.repeat(UNPARSABLE_REASON_CHARS - 12)
    const reason = cycleLimitReason(`${padding} \u001b[31m${token}`)
    expect(reason.startsWith(CYCLE_LIMIT_REASON_PREFIX)).toBe(true)
    expect(reason).not.toContain(token)
    expect(reason).not.toContain(token.slice(0, 12))
    expect(reason).not.toContain('\u001b')
    expect(reason.length).toBeLessThanOrEqual(CYCLE_LIMIT_REASON_PREFIX.length + UNPARSABLE_REASON_CHARS + 1)
  })
})

// CYAU-360 — a staging release with corrections to make: the first time back to the writing phase, through the
// only staging stop the server already turns into a coding round.
describe('stagingReworkResult', () => {
  it('send-back: merge_conflict, not retryable, with a reason that says it is a requested correction', () => {
    const result = stagingReworkResult({code: 'CYAU-360', findings: ['Manca il test', 'Nome sbagliato']})
    const reason = `${STAGING_REWORK_REASON_PREFIX}Manca il test; Nome sbagliato`
    expect(result).toEqual({
      code: 'CYAU-360', state: 'blocked', tag: null, reason, plain_reason: STAGING_REWORK_PLAIN_REASON,
      failure: {category: 'merge_conflict', summary: reason, retryable: false, human_action: STAGING_REWORK_HUMAN_ACTION},
    })
    expect(reason).toContain('non un conflitto con main')
  })

  it('redacts and cuts the findings like every other reason', () => {
    const token = `cyi_ah_${'F'.repeat(24)}`
    const result = stagingReworkResult({
      code: 'CYAU-360', findings: [`${'x'.repeat(UNPARSABLE_REASON_CHARS - 12)} \u001b[31m${token}`],
    })
    const reason = result.reason as string
    expect(reason).not.toContain(token.slice(0, 12))
    expect(reason).not.toContain('\u001b')
    expect(reason.length).toBeLessThanOrEqual(STAGING_REWORK_REASON_PREFIX.length + UNPARSABLE_REASON_CHARS + 1)
  })
})
