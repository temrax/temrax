// Claims 10 and 15. These states follow from REQ-SLOTS-001, REQ-SLOTS-003,
// REQ-CLIENT-006 and REQ-VERIFY-007. No recording or product code supplies answers.
// Counts refer to one lane, one order and one delivery. Each row applies independently.
export const clients = ['claude-code', 'codex', 'antigravity'] as const;

// A reservation is not a launch. Its dead owner cannot release it. Only reap may
// recover it, with proof it never started. The retry must do the work exactly once.
export const start = {
  interrupted: { beforeRetry: 0, reaped: 1, launches: 1, held: 0, waiting: 0 },
  uninterrupted: { reaped: 0, launches: 1, held: 0, waiting: 0 },
} as const;

// Interrupt the second dispatch after one complete receipt. An interrupted
// dispatch has no receipt, even with a passing report. Without a grant all
// three obligations must run again. An altered contract cannot use the approval.
export const resume = {
  first: {
    verdict: 'blocked',
    reason: 'interrupted',
    journal: ['end', 'interrupted'],
    green: null,
  },
  changed: { reason: 'stale_plan', commands: 0, main: 'base' },
  same: {
    verdict: 'passed',
    commands: ['alpha', 'beta', 'build'],
    journal: ['end', 'end', 'end'],
    reused: 0,
    pull: 'merged',
    main: 'verified-head',
  },
} as const;

// A STOP request alone cannot free capacity. Observe the original ticket,
// the holder's release and a separate contender for the only lane.
export const stop = {
  confirmed: {
    cancel: { outcome: 'ended' },
    release: 'released',
    contender: 'admitted',
    held: 0,
  },
  unconfirmed: {
    cancel: { outcome: 'unconfirmed', reason: 'end_unconfirmed' },
    release: 'run_active',
    contender: 'cancelled',
    held: 1,
  },
} as const;
