// The conditions of a submission, all good, and one row for each way to break exactly one of them.
import {
  POLICY_VERSION,
  preliminarySubject,
  type ControllerEvent,
  type Decision,
  type EffectName,
  type EventBody,
  type Fact,
  type Handoff,
  type Pull,
  type ReadBack,
  type Result,
} from '../../delivery-controller/model.ts';
import { decide, reduce } from '../../delivery-controller/policy.ts';

export const TARGET = { repositoryId: 7, ref: 'refs/heads/main' };
export const HEAD = 'a'.repeat(40);
export const OLD_HEAD = 'b'.repeat(40);
export const BASE = 'c'.repeat(40);
export const OLD_BASE = 'd'.repeat(40);
export const LANDED = 'e'.repeat(40);

export const HANDOFF: Handoff = {
  target: TARGET,
  pullRequest: 10,
  head: HEAD,
  observedBase: BASE,
  policyVersion: POLICY_VERSION,
  pinVersion: 'pin-1',
  evidence: [],
  dependencies: [9],
  priority: null,
  owner: 'worker-1',
  attempt: '10-1',
};
const PULL: Pull = {
  pullRequest: 10,
  state: 'open',
  draft: false,
  head: HEAD,
  queued: false,
  landed: null,
};
const DEPENDENCY: Pull = { ...PULL, pullRequest: 9, state: 'merged', landed: LANDED };

export const pull = (changed: Partial<Pull> = {}): EventBody => ({
  type: 'pull',
  pull: { ...PULL, ...changed },
});
export function evidence(
  fact: Fact,
  subject: string,
  result: Result = 'green',
  attempt = 1,
): EventBody {
  const pullRequest = fact === 'audit' ? null : 10;
  return { type: 'evidence', evidence: { fact, pullRequest, subject, run: 5, attempt, result } };
}

export function withoutRun(result: Result): EventBody {
  const about = { fact: 'ci', pullRequest: 10, subject: HEAD, run: null, attempt: 1 } as const;
  return { type: 'evidence', evidence: { ...about, result } };
}

export function records(...listed: readonly [attempt: string, tip: string][]): EventBody {
  return { type: 'records', records: listed.map(([attempt, tip]) => ({ attempt, tip })) };
}

/** An effect of attempt 10-1 with its answer; without one it stays open. */
export function done(effect: EffectName, outcome?: ReadBack, tip: string | null = null) {
  const about = { effect, attempt: '10-1' };
  const events: EventBody[] = [{ type: 'intent', ...about, base: BASE }];
  if (outcome) events.push({ type: 'result', ...about, outcome, tip });
  return events;
}

/** Every condition by name; a row replaces one of them, and null leaves it out. */
export const GOOD = {
  handoff: { type: 'handoff', handoff: HANDOFF },
  pull: pull(),
  dependency: { type: 'pull', pull: DEPENDENCY },
  dependencyAudit: evidence('audit', LANDED),
  tip: { type: 'tip', commit: BASE },
  queue: { type: 'queue', entries: [] },
  ci: evidence('ci', HEAD),
  queueGate: evidence('queue_gate', HEAD),
  review: evidence('review', HEAD),
  preliminary: evidence('preliminary', preliminarySubject(HEAD, BASE, 'pin-1')),
  audit: evidence('audit', BASE),
} satisfies Record<string, EventBody>;

export type Change = Partial<Record<keyof typeof GOOD, EventBody | null>>;

/** One reading for each event, which begins when the events before it are stored. */
export function identified(bodies: readonly EventBody[]): ControllerEvent[] {
  return bodies.map((body, reading) => ({
    ...body,
    reading,
    id: `event-${reading}`,
    target: TARGET,
  }));
}

export function stateAfter(change: Change, later: readonly EventBody[] = []) {
  const bodies = Object.values({ ...GOOD, ...change }).filter((body) => body !== null);
  return reduce(identified([...bodies, ...later]));
}

export function decisionsAfter(change: Change, later: readonly EventBody[] = []) {
  return decide(stateAfter(change, later));
}

/** Every reason in the decisions with whose it is, in their order. */
export function reasonsIn(decisions: readonly Decision[]): string {
  return decisions
    .flatMap((d) => ('missing' in d ? d.missing : []))
    .map(({ reason, owner }) => `${reason} ${owner}`)
    .join(', ');
}

const other = { type: 'queue', entries: [{ pullRequest: 99, entry: 'x' }] } as const;

export const ROWS: readonly [reasons: string, change: Change, later?: readonly EventBody[]][] = [
  ['pull_missing machine', { pull: null }],
  ['pull_closed package_owner', { pull: pull({ state: 'closed' }) }],
  ['pull_other_target package_owner', { pull: pull({ state: 'other_target' }) }],
  ['pull_draft package_owner', { pull: pull({ draft: true }) }],
  ['head_moved package_owner', { pull: pull({ head: OLD_HEAD }) }],
  ['ci_missing machine', { ci: null }],
  ['ci_pending machine', { ci: evidence('ci', HEAD, 'pending') }],
  ['ci_red package_owner', { ci: evidence('ci', HEAD, 'red') }],
  ['ci_skipped package_owner', { ci: evidence('ci', HEAD, 'skipped') }],
  ['ci_ambiguous repository_owner', { ci: evidence('ci', HEAD, 'ambiguous') }],
  ['ci_superseded machine', { ci: evidence('ci', OLD_HEAD) }],
  ['ci_red package_owner', { ci: evidence('ci', HEAD, 'red', 2) }, [evidence('ci', HEAD)]],
  ['ci_ambiguous repository_owner', {}, [evidence('ci', HEAD, 'red')]],
  // Evidence without a run behind it can take an answer away, never turn a red run green.
  ['ci_red package_owner', { ci: evidence('ci', HEAD, 'red') }, [withoutRun('green')]],
  ['ci_unreadable machine', {}, [withoutRun('unreadable')]],
  [
    'ci_ambiguous repository_owner',
    { ci: evidence('ci', HEAD, 'red') },
    [withoutRun('unreadable'), evidence('ci', HEAD)],
  ],
  ['queue_gate_missing machine', { queueGate: null }],
  ['queue_gate_skipped package_owner', { queueGate: evidence('queue_gate', HEAD, 'skipped') }],
  ['review_missing reviewer', { review: null }],
  ['review_red package_owner', { review: evidence('review', HEAD, 'red') }],
  ['review_superseded reviewer', { review: evidence('review', OLD_HEAD) }],
  ['preliminary_missing machine', { preliminary: null }],
  [
    'preliminary_red package_owner',
    { preliminary: evidence('preliminary', preliminarySubject(HEAD, BASE, 'pin-1'), 'red') },
  ],
  [
    'preliminary_superseded machine',
    { preliminary: evidence('preliminary', preliminarySubject(HEAD, OLD_BASE, 'pin-1')) },
  ],
  [
    'preliminary_superseded machine',
    { preliminary: evidence('preliminary', preliminarySubject(HEAD, BASE, 'pin-2')) },
  ],
  ['dependency_not_audited machine', { dependencyAudit: evidence('audit', LANDED, 'pending') }],
  ['queue_missing machine', { queue: null }],
  ['foreign_queue_entry repository_owner, queue_busy machine', { queue: other }],
  // Reconciled by a person, the entry no longer stops the target; it still fills the queue.
  ['queue_busy machine', { queue: other }, [{ type: 'reconciled', by: 'owner', note: 'known' }]],
  ['foreign_record repository_owner', {}, [records(['unknown-1', 'tip-1'])]],
  ['audit_pending machine', { audit: evidence('audit', BASE, 'pending') }],
  ['audit_red repository_owner', { audit: evidence('audit', BASE, 'red') }],
  ['audit_superseded machine', { audit: evidence('audit', OLD_BASE) }],
];
