// The conditions of a submission, all good, and one row for each way to break exactly one of them.
// Everything goes through a journal, as complete readings and as what is said in between.
import { openJournal, recordNext, type Journal } from '../../delivery-controller/journal.ts';
import {
  POLICY_VERSION,
  preliminarySubject,
  type Decision,
  type EffectName,
  type Evidence,
  type Fact,
  type Handoff,
  type OwnBody,
  type Pull,
  type ReadBack,
  type Reading,
  type Result,
} from '../../delivery-controller/model.ts';
import { decide } from '../../delivery-controller/policy.ts';
import { memoryStorage } from '../../delivery-controller/simulated.ts';

export const TARGET = { repositoryId: 7, ref: 'refs/heads/main' };
export const HEAD = 'a'.repeat(40);
export const OLD_HEAD = 'b'.repeat(40);
export const BASE = 'c'.repeat(40);
export const OLD_BASE = 'd'.repeat(40);
export const LANDED = 'e'.repeat(40);

/** What a reading says, without when and where it was read. */
export type Seen = Omit<Reading, 'type' | 'id' | 'target' | 'basedOn'>;
/** Something said or done, or a new reading in which this differs from the one before. */
export type Step = OwnBody | Partial<Seen>;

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

export const pull = (changed: Partial<Pull> = {}): Partial<Seen> => ({
  pulls: [{ ...PULL, ...changed }, DEPENDENCY],
});

export function evidence(
  fact: Fact,
  subject: string,
  result: Result = 'green',
  attempt = 1,
): Evidence {
  const pullRequest = fact === 'audit' ? null : 10;
  return { fact, pullRequest, subject, run: 5, attempt, result };
}

const CHECKS = {
  ci: evidence('ci', HEAD),
  queueGate: evidence('queue_gate', HEAD),
  review: evidence('review', HEAD),
  preliminary: evidence('preliminary', preliminarySubject(HEAD, BASE, 'pin-1')),
  audit: evidence('audit', BASE),
  dependencyAudit: evidence('audit', LANDED),
};

/** All checks green but for these; null leaves one out. */
export function checks(
  changed: Partial<Record<keyof typeof CHECKS, Evidence | null>>,
): Partial<Seen> {
  return { evidence: Object.values({ ...CHECKS, ...changed }).filter((one) => one !== null) };
}

const GOOD: Seen = {
  tip: BASE,
  limits: null,
  queue: [],
  records: [],
  pulls: [PULL, DEPENDENCY],
  evidence: Object.values(CHECKS),
};

const ciWithoutRun = (result: Result) =>
  checks({ ci: { ...evidence('ci', HEAD, result), run: null } });

export const records = (...tips: string[]): Partial<Seen> => ({
  records: tips.map((tip) => ({ attempt: '10-1', tip })),
});

/** An effect of attempt 10-1 with its answer; without one it stays open. */
export function done(effect: EffectName, outcome?: ReadBack, found?: string | null): OwnBody[] {
  const tip = effect === 'enqueue' ? null : 'tip-1';
  const about = { effect, attempt: '10-1' };
  const events: OwnBody[] = [{ type: 'intent', ...about, base: BASE, tip }];
  if (outcome) events.push({ type: 'result', ...about, outcome, tip: found ?? tip });
  return events;
}

/** A journal of attempt 10-1, and the world as its next reading will find it. */
export interface Play {
  readonly journal: Journal;
  seen: Seen;
}

export function play(...steps: readonly Step[]): Play {
  const on = { journal: openJournal(memoryStorage()), seen: GOOD };
  go(on, { type: 'handoff', handoff: HANDOFF }, ...steps);
  return on;
}

export function go(on: Play, ...steps: readonly Step[]): void {
  for (const step of steps)
    if ('type' in step) recordNext(on.journal, TARGET, step);
    else on.journal.record(begin(on, step));
}

let readings = 0;
/** A reading that begins now. It counts only if nothing else is recorded before it. */
export function begin(on: Play, changed: Partial<Seen> = {}): Reading {
  readings += 1;
  on.seen = { ...on.seen, ...changed };
  const about = { id: `reading-${readings}`, target: TARGET, basedOn: on.journal.length };
  return { type: 'reading', ...about, ...on.seen };
}

export const decisionsOf = ({ journal }: Play): Decision[] => decide(journal.state);
export const isSubmitted = (on: Play): boolean =>
  decisionsOf(on).some(({ kind }) => kind === 'submit');

/** Every reason in the decisions with whose it is, in their order. */
export function reasonsIn(decisions: readonly Decision[]): string {
  return decisions
    .flatMap((d) => ('missing' in d ? d.missing : []))
    .map(({ reason, owner }) => `${reason} ${owner}`)
    .join(', ');
}

const known: OwnBody = { type: 'reconciled', by: 'owner', note: 'known' };
const red = evidence('ci', HEAD, 'red', 2);
const good = checks({});

/** What is missing, and the readings that lead there; the last step is always a reading. */
export const ROWS: readonly (readonly [reasons: string, ...steps: Step[]])[] = [
  ['pull_missing machine', { pulls: [DEPENDENCY] }],
  ['pull_closed package_owner', pull({ state: 'closed' })],
  ['pull_other_target package_owner', pull({ state: 'other_target' })],
  ['pull_draft package_owner', pull({ draft: true })],
  ['head_moved package_owner', pull({ head: OLD_HEAD })],
  ['ci_missing machine', checks({ ci: null })],
  // What an earlier reading said is not taken for what this one leaves out.
  ['ci_missing machine', {}, checks({ ci: null })],
  ['ci_pending machine', checks({ ci: evidence('ci', HEAD, 'pending', 2) })],
  ['ci_red package_owner', checks({ ci: red })],
  ['ci_skipped package_owner', checks({ ci: evidence('ci', HEAD, 'skipped', 2) })],
  ['ci_ambiguous repository_owner', checks({ ci: evidence('ci', HEAD, 'ambiguous') })],
  ['ci_superseded machine', checks({ ci: evidence('ci', OLD_HEAD) })],
  // An attempt that is known to be old turns nothing green, whatever became of the newer one.
  ['ci_superseded machine', checks({ ci: red }), good],
  ['ci_superseded machine', checks({ ci: evidence('ci', HEAD, 'unreadable', 3) }), good],
  ['ci_ambiguous repository_owner', {}, checks({ ci: evidence('ci', HEAD, 'red') })],
  // One reading may say several things about one head: the place in it decides nothing.
  ['ci_red package_owner', { evidence: [red, ...Object.values(CHECKS)] }],
  ['ci_red package_owner', { evidence: [...Object.values(CHECKS), red] }],
  [
    'ci_ambiguous repository_owner',
    { evidence: [...Object.values(CHECKS), evidence('ci', HEAD, 'red')] },
  ],
  // Evidence without a run behind it can take an answer away, never turn a red run green.
  ['ci_superseded machine', checks({ ci: red }), ciWithoutRun('green')],
  ['ci_unreadable machine', {}, ciWithoutRun('unreadable')],
  [
    'ci_ambiguous repository_owner',
    checks({ ci: evidence('ci', HEAD, 'red') }),
    ciWithoutRun('unreadable'),
    good,
  ],
  ['queue_gate_missing machine', checks({ queueGate: null })],
  [
    'queue_gate_skipped package_owner',
    checks({ queueGate: evidence('queue_gate', HEAD, 'skipped', 2) }),
  ],
  ['review_missing reviewer', checks({ review: null })],
  ['review_red package_owner', checks({ review: evidence('review', HEAD, 'red', 2) })],
  ['review_superseded reviewer', checks({ review: evidence('review', OLD_HEAD) })],
  ['preliminary_missing machine', checks({ preliminary: null })],
  [
    'preliminary_red package_owner',
    checks({ preliminary: { ...CHECKS.preliminary, attempt: 2, result: 'red' } }),
  ],
  [
    'preliminary_superseded machine',
    checks({ preliminary: evidence('preliminary', preliminarySubject(HEAD, OLD_BASE, 'pin-1')) }),
  ],
  [
    'preliminary_superseded machine',
    checks({ preliminary: evidence('preliminary', preliminarySubject(HEAD, BASE, 'pin-2')) }),
  ],
  [
    'dependency_not_audited machine',
    checks({ dependencyAudit: evidence('audit', LANDED, 'pending', 2) }),
  ],
  [
    'foreign_queue_entry repository_owner, queue_busy machine',
    { queue: [{ pullRequest: 99, entry: 'x' }] },
  ],
  // Reconciled by a person, the entry no longer stops the target; it still fills the queue.
  ['queue_busy machine', { queue: [{ pullRequest: 99, entry: 'x' }] }, known, {}],
  ['foreign_record repository_owner', { records: [{ attempt: 'unknown-1', tip: 'tip-1' }] }],
  ['audit_pending machine', checks({ audit: evidence('audit', BASE, 'pending', 2) })],
  ['audit_red repository_owner', checks({ audit: evidence('audit', BASE, 'red', 2) })],
  ['audit_superseded machine', checks({ audit: evidence('audit', OLD_BASE) })],
];
