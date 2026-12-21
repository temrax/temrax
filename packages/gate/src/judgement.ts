// The judgement (REQ-GATE-002 to -007): every received record against the required set, reviews by
// their verdict line and required fixes, QA and role results by domain state, binding and family on records
// only, and every required surface against the acceptances. Closed by default: the gate is open
// only when no check gave a reason, and no input or setting skips a check. `docs/design/gate.md`
// is the note.
import { reviewAccount } from '@temrax/core/vcs';
import { operationSettings, fromVersion5, fromVersion8 } from '@temrax/core/config';
import { reviewSettings } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import { declaredFor, eligibleUse, verdictOutcome } from '@temrax/review';
import type { ReviewedModel } from '@temrax/review';
import type { RoleResult, Verdict } from '@temrax/schema/governance';
import { prefixCovers } from '@temrax/verify';
import { judgeAcceptances } from './acceptance.ts';
import { coveredPaths, deriveRequired } from './required.ts';
import type {
  GateDisclosure,
  GateReason,
  Judgement,
  JudgementInput,
  ReasonCode,
  Received,
  RequiredAssignment,
} from './types.ts';

type ReviewRecord = Verdict | RoleResult;

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sortedUnique = <T extends string>(values: readonly T[]): T[] =>
  [...new Set(values)].sort(byString);
// `null` sorts before any value.
const byNullable = (a: string | null, b: string | null) =>
  a === b ? 0 : a === null ? -1 : b === null ? 1 : byString(a, b);

function reason(
  code: ReasonCode,
  fields: { role?: string; surface?: string; record?: string } = {},
): GateReason {
  return {
    code,
    role: fields.role ?? null,
    surface: fields.surface ?? null,
    record: fields.record ?? null,
  };
}

function sortedReasons(reasons: readonly GateReason[]): GateReason[] {
  const unique = new Map(
    reasons.map((entry) => [
      JSON.stringify([entry.code, entry.role, entry.surface, entry.record]),
      entry,
    ]),
  );
  return [...unique.values()].sort(
    (a, b) =>
      byString(a.code, b.code) ||
      byNullable(a.role, b.role) ||
      byNullable(a.surface, b.surface) ||
      byNullable(a.record, b.record),
  );
}

// One entry per digest: the same record received twice is one record.
function uniqueByDigest<R>(received: readonly Received<R>[]): Received<R>[] {
  return [...new Map(received.map((entry) => [entry.digest, entry])).values()];
}

// Whether an omission item (`base:` or `candidate:` with a path, a folder ending in `/`) names one
// of the paths.
function omits(item: string, paths: readonly string[]): boolean {
  const separator = item.indexOf(':');
  const omitted = item.slice(separator + 1);
  return paths.some((path) => prefixCovers(omitted, path));
}

// The changed paths a role needs reviewed: the covered paths of its path class, every changed path
// for a risk tag.
function neededPaths(
  assignment: RequiredAssignment,
  config: EffectiveConfig,
  changed: readonly string[],
): string[] {
  if (assignment.tags.length > 0) return [...changed];
  const entry = reviewSettings(config).required.find((item) => item.role === assignment.role);
  return entry ? coveredPaths(entry.paths, changed) : [];
}

const resultStates: Readonly<Record<string, ReasonCode | null>> = {
  finished: null,
  owner_needed: 'result_owner_needed',
  blocked: 'result_blocked',
};
const outcomeOf = (table: Readonly<Record<string, ReasonCode | null>>, value: string) =>
  Object.hasOwn(table, value) ? table[value]! : 'state_unknown';

interface RoleOutcome {
  readonly reasons: readonly GateReason[];
  readonly counted: { readonly kind: 'verdict' | 'result'; readonly digest: string } | null;
  readonly disclosures: readonly GateDisclosure[];
  readonly firstReview: ReviewedModel | null;
}

// The record of the highest round decides; records sharing a round conflict.
function decidingRecord<R extends ReviewRecord>(
  role: string,
  records: readonly Received<R>[],
): Received<R> | GateReason[] {
  const rounds = new Map<number, Received<R>[]>();
  for (const entry of records) {
    const round = entry.record.binding.assignment.round;
    rounds.set(round, [...(rounds.get(round) ?? []), entry]);
  }
  const conflicts = [...rounds.values()].filter((entries) => entries.length > 1).flat();
  if (conflicts.length > 0)
    return conflicts.map((entry) => reason('round_conflict', { role, record: entry.digest }));
  const highest = Math.max(...rounds.keys());
  return rounds.get(highest)![0]!;
}

function judgeQa(role: string, input: JudgementInput, config: EffectiveConfig): RoleOutcome {
  const none = { counted: null, disclosures: [], firstReview: null };
  const blocked = (code: ReasonCode, record?: string) => ({
    ...none,
    reasons: [reason(code, record ? { role, record } : { role })],
  });
  if (input.qaOrderUnreadable) return blocked('qa_order_unreadable');
  const records = uniqueByDigest(input.results)
    .filter(({ record }) => record.operation === 'qa' && record.binding.assignment.role === role)
    .sort((a, b) => b.record.binding.assignment.round - a.record.binding.assignment.round);
  const applicable = records.filter(({ validity }) => validity.status !== 'stale');
  if (!applicable.length)
    return records.length
      ? blocked('record_stale', records[0]!.digest)
      : blocked('assignment_missing');
  const current = decidingRecord(role, applicable);
  if (Array.isArray(current)) return { ...none, reasons: current };
  const { digest, record, validity, standing } = current;
  if (
    record.binding.repository !== input.subject.repository ||
    record.binding.pullRequest !== input.subject.pullRequest ||
    (operationSettings(config).mode === 'team' && reviewAccount(record) === null)
  )
    return blocked('binding_mismatch', digest);
  if (validity.status !== 'effective') return blocked('validity_unknown', digest);
  if (!standing.counts) return blocked('non_strict_review', digest);
  const state = outcomeOf(resultStates, record.state);
  if (state !== null) return blocked(state, digest);
  return {
    reasons: [],
    firstReview: null,
    counted: { kind: 'result', digest },
    disclosures: standing.disclosure ? [standing.disclosure] : [],
  };
}

function judgeRole(
  assignment: RequiredAssignment,
  input: JudgementInput,
  config: EffectiveConfig,
  needsVerdict: boolean,
  firstReviews: readonly ReviewedModel[],
): RoleOutcome {
  const { role } = assignment;
  const ofRole = <R extends ReviewRecord>(received: readonly Received<R>[]) =>
    uniqueByDigest(received).filter((entry) => entry.record.binding.assignment.role === role);
  const verdicts = ofRole(input.verdicts);
  const results = ofRole(input.results).filter(
    ({ record }) =>
      !fromVersion8(config) ||
      !config.qa?.required.some((entry) => entry.role === role) ||
      record.operation !== 'qa',
  );
  const none = { counted: null, disclosures: [], firstReview: null };
  if (verdicts.length === 0 && (needsVerdict || results.length === 0))
    return { ...none, reasons: [reason('assignment_missing', { role })] };
  if (verdicts.length > 0 && results.length > 0)
    return { ...none, reasons: [reason('kinds_mixed', { role })] };
  const deciding =
    verdicts.length > 0 ? decidingRecord(role, verdicts) : decidingRecord(role, results);
  if (Array.isArray(deciding)) return { ...none, reasons: deciding };

  const { digest, record, validity, standing } = deciding;
  const { binding } = record;
  const at = { role, record: digest };
  const reasons: GateReason[] = [];
  const disclosures: GateDisclosure[] = [];
  if (
    binding.repository !== input.subject.repository ||
    binding.pullRequest !== input.subject.pullRequest ||
    (operationSettings(config).mode === 'team' && reviewAccount(record) === null)
  )
    reasons.push(reason('binding_mismatch', at));
  if (validity.status === 'unknown') reasons.push(reason('validity_unknown', at));
  else if (validity.status !== 'effective') reasons.push(reason('record_stale', at));
  if (!standing.counts) reasons.push(reason('non_strict_review', at));
  else if (standing.disclosure !== null) disclosures.push(standing.disclosure);
  const needed = neededPaths(assignment, config, input.changed);
  const viewed = new Set(binding.view.paths);
  if (
    needed.some((path) => !viewed.has(path)) ||
    binding.omissions.some((omission) => omits(omission.item, needed))
  )
    reasons.push(reason('content_omitted', at));

  let firstReview: ReviewedModel | null = null;
  if (record.kind === 'verdict') {
    if (
      record.verdictLine !== 'VERDICT: APPROVE' &&
      record.verdictLine !== 'VERDICT: REQUEST_CHANGES'
    )
      reasons.push(reason('state_unknown', at));
    else if (verdictOutcome(record, reviewSettings(config).fixLevels).outcome === 'changes')
      reasons.push(reason('changes_requested', at));
    const use = eligibleUse(
      {
        role,
        authors: declaredFor(
          record,
          input.verdicts.map((v) => v.record),
          input.authors,
        ),
        used: record.profile.used,
        firstReviews,
      },
      config,
    );
    if (use.status === 'eligible') {
      if (use.disclosure !== null) disclosures.push(use.disclosure);
    } else if (
      use.cause === 'review_unconfigured' ||
      use.cause === 'role_without_policy' ||
      use.cause === 'role_unassigned'
    )
      reasons.push(reason('role_unconfigured', at));
    else if (use.cause === 'first_review_missing') reasons.push(reason('first_review_missing', at));
    else reasons.push(reason('family_ineligible', at));
    firstReview = { family: record.profile.used.family, model: record.profile.used.model };
  } else {
    const state = outcomeOf(resultStates, record.state);
    if (state !== null) reasons.push(reason(state, at));
  }
  if (reasons.length > 0) return { ...none, reasons };
  return {
    reasons,
    counted: { kind: record.kind === 'verdict' ? 'verdict' : 'result', digest },
    disclosures,
    firstReview,
  };
}

// The reasons of the delivery as a whole: configuration, contract and verify.
function deliveryReasons(input: JudgementInput, config: EffectiveConfig): GateReason[] {
  const reasons: GateReason[] = [];
  if (!fromVersion5(config)) reasons.push(reason('gate_unconfigured'));
  const { contract, verify } = input;
  if (contract.head === null || contract.head.schemaVersion !== 2)
    reasons.push(reason('contract_unknown', { record: contract.digest }));
  else if (!contract.authorized)
    reasons.push(reason('contract_unauthorized', { record: contract.digest }));
  if (verify === null) reasons.push(reason('verify_missing'));
  else {
    const at = { record: verify.digest };
    if (verify.mode !== 'required') reasons.push(reason('verify_observing', at));
    if (verify.recheck.outcome !== 'holds') reasons.push(reason('verify_stale', at));
    if (verify.contract !== contract.digest) reasons.push(reason('verify_contract_mismatch', at));
  }
  return reasons;
}

/**
 * Judges a delivery. `config` is the effective configuration of the base, resolved without a per-run
 * override. Pure; never throws for a domain case.
 */
export function judgeDelivery(input: JudgementInput, config: EffectiveConfig): Judgement {
  const { contract } = input;
  const usable =
    contract.authorized && contract.head !== null && contract.head.schemaVersion === 2
      ? contract.head
      : null;
  const required = deriveRequired({ contract: usable, config, changed: input.changed });
  const reasons = deliveryReasons(input, config);
  const accepted = judgeAcceptances(required.acceptances, input, config);
  reasons.push(...accepted.reasons);

  // Roles with an `other-model` policy last: their first reviews are the counted verdicts of the
  // required `other-family` roles.
  const policies = new Map(
    reviewSettings(config).familyPolicy.map((entry) => [entry.role, entry.policy]),
  );
  const isSecond = (assignment: RequiredAssignment) =>
    policies.get(assignment.role) === 'other-model';
  const counted = { verdicts: [] as string[], results: [] as string[] };
  const disclosures: GateDisclosure[] = [];
  const firstReviews: ReviewedModel[] = [];
  for (const assignment of [
    ...required.assignments.filter((entry) => !isSecond(entry)),
    ...required.assignments.filter(isSecond),
  ]) {
    if (assignment.qa) {
      const qa = judgeQa(assignment.role, input, config);
      reasons.push(...qa.reasons);
      disclosures.push(...qa.disclosures);
      if (qa.counted) counted.results.push(qa.counted.digest);
      if (assignment.qa === 'only') continue;
    }
    const outcome = judgeRole(
      assignment,
      input,
      config,
      policies.has(assignment.role),
      isSecond(assignment) ? firstReviews : [],
    );
    reasons.push(...outcome.reasons);
    disclosures.push(...outcome.disclosures);
    if (outcome.counted !== null)
      (outcome.counted.kind === 'verdict' ? counted.verdicts : counted.results).push(
        outcome.counted.digest,
      );
    if (outcome.firstReview !== null && policies.get(assignment.role) === 'other-family')
      firstReviews.push(outcome.firstReview);
  }
  const sorted = sortedReasons(reasons);
  return {
    open: sorted.length === 0,
    required,
    counted: {
      verdicts: sortedUnique(counted.verdicts),
      results: sortedUnique(counted.results),
      acceptances: accepted.counted,
    },
    verify: input.verify?.digest ?? null,
    disclosures: sortedUnique(disclosures),
    reasons: sorted,
  };
}
