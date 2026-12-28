// The five queue attempts of the project's 90-minute pilot on 27 December 2026, from public data.
// Recorded are the first eight digits of each commit; the zeros behind them are invented padding.
// Owners are neutral names. Times are UTC and are shown only: the policy knows no clock.
import { POLICY_VERSION, type Handoff, type Target } from './model.ts';
import { PILOT_PIN, type SimulatedPull } from './simulated.ts';

/** A valid commit ID from a recorded or invented beginning. */
export function padded(beginning: string): string {
  return beginning.padEnd(40, '0');
}

export const PILOT_TARGET: Target = { repositoryId: 1, ref: 'refs/heads/main' };
export const PILOT_BASE = padded('270d5f33');

interface RecordedAttempt extends SimulatedPull {
  readonly owner: string;
  /** Launcher start, queue entry, end of the merge group, end of the audit. */
  readonly times: string;
}

export const PILOT: readonly RecordedAttempt[] = [
  {
    pullRequest: 711,
    head: padded('d9adba51'),
    group: padded('5c4d4e19'),
    dropped: 'merge group red (Windows)',
    owner: 'worker-1',
    times: 'launcher 23:08:08, queued 23:10:32, group started 23:10:50, red 23:22:26',
  },
  {
    pullRequest: 714,
    head: padded('a52d9851'),
    group: padded('97ce7fea'),
    owner: 'worker-2',
    times: 'launcher 23:33:57, queued 23:36:34, merged 23:48:55, audit green 23:50:15',
  },
  {
    pullRequest: 713,
    head: padded('67eceed7'),
    group: padded('29618fa7'),
    owner: 'worker-3',
    times: 'launcher 23:50:27, queued 23:54:00, merged 00:05:11, audit green 00:06:49',
  },
  {
    pullRequest: 715,
    head: padded('950395b8'),
    group: padded('1aa32f58'),
    owner: 'worker-4',
    times: 'launcher 00:07:05, queued 00:09:22, merged 00:21:30, audit green 00:23:32',
  },
  {
    pullRequest: 716,
    head: padded('075e626a'),
    group: padded('21816f73'),
    dropped: 'merge group red (Windows)',
    owner: 'worker-5',
    times: 'launcher 00:23:49, queued 00:25:45, red 00:37:00',
  },
];

export function pilotPull(pullRequest: number): RecordedAttempt {
  const found = PILOT.find((attempt) => attempt.pullRequest === pullRequest);
  if (!found) throw new Error(`the pilot has no attempt of #${pullRequest}`);
  return { ...found };
}

export function handoffOf(
  { pullRequest, head }: SimulatedPull,
  owner: string,
  changed: Partial<Handoff> = {},
): Handoff {
  return {
    target: PILOT_TARGET,
    pullRequest,
    head,
    observedBase: PILOT_BASE,
    policyVersion: POLICY_VERSION,
    pinVersion: PILOT_PIN,
    evidence: [],
    dependencies: [],
    priority: null,
    owner,
    attempt: `${pullRequest}-1`,
    ...changed,
  };
}
