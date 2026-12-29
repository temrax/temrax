// Host reads live here. Adapters see bounded records and checked attribution only.
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import type { TelemetryRecord } from '@temrax/core/observation';
import { vcsAccountKind } from '@temrax/core/vcs';
import { GitReadFailure, type DeliveryMerge, type storedRecords } from '@temrax/observer';
import {
  governanceRefs,
  GovernanceRecordRefusal,
  VerdictLists,
  parseGovernanceRecord,
  type RoleResult,
  type Verdict,
} from '@temrax/schema/governance';
import { readObserverEvent, type ObserverEvent } from '@temrax/schema/observer-event';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import {
  gitMergeSource,
  localGateSource,
  queueBinding,
  queueGateSourceFor,
  readRecordFile,
  readTelemetryRecord,
  type ReadingContext,
  recordGap,
  recordLimit,
  roleResultSource,
  verdictSource,
  storedVerdictSource,
  teamReviewLines,
} from '@temrax/telemetry';
import type { LandedPull } from './observe-github.ts';
import { collectVerificationSteps } from './observe-evidence.ts';

type Observation = Omit<ReadingContext, 'context'>;
interface RecordInput {
  readonly repository: string;
  readonly recordRepository: string | null;
  /** The call or the host names the repository, so each of its stores is expected. */
  readonly recordsNamed: boolean;
  readonly queueRuns: readonly string[];
  readonly verifyEvidence: readonly string[];
}
interface Collection {
  newerRecord?(): void;
  readonly lines: string[];
  readonly storedRecords: typeof storedRecords;
  readonly preloadedDecisions?: readonly {
    readonly digest: string;
    readonly text: string | null;
  }[];
  tally(adapter: string): { read: number; refused: number };
  pending(path: string): void;
  entries(
    root: string,
    match: (name: string) => boolean,
  ): Iterable<{ path: string; kind: 'file' | 'refused' }>;
  readonly telemetry: Observation;
}

const bytesOf = (text: string) => ({ bytes: new TextEncoder().encode(text) });
const digestOf = (record: TelemetryRecord) =>
  createHash('sha256').update(record.bytes).digest('hex');
const decode = (record: TelemetryRecord) =>
  new TextDecoder('utf-8', { fatal: true }).decode(record.bytes);

function refuse(
  collection: Collection,
  adapter: string,
  identity: string,
  reason: 'invalid_record' | 'missing_source' | 'unknown_format_version',
  delivery?: string,
) {
  collection.tally(adapter).refused++;
  const context = delivery ? { delivery } : {};
  collection.lines.push(recordGap(adapter, { ...collection.telemetry, context }, identity, reason));
}

function indexMergesByPr(merges: readonly DeliveryMerge[]) {
  const byPr = new Map<number, DeliveryMerge | null>();
  for (const merge of merges)
    if (merge.pullRequest !== null)
      byPr.set(merge.pullRequest, byPr.has(merge.pullRequest) ? null : merge);
  return byPr;
}

function landingOf(byPr: ReadonlyMap<number, DeliveryMerge | null>, pullRequest: number) {
  return byPr.get(pullRequest) ?? undefined;
}

const stores = {
  'gate-decision': localGateSource,
  verdict: verdictSource,
  'role-result': roleResultSource,
};
type Store = keyof typeof stores;

interface ReviewWitness {
  readonly job: string;
  readonly base: string;
  readonly head: string;
  readonly delivery: string;
}

export interface BoundActivity {
  readonly digest: string;
  readonly delivery: string | undefined;
  readonly action: 'review' | 'submit';
  readonly contract?: string;
}

/**
 * Who reviewed or planned a landed pull request, as its stored records name them. Any head of the
 * pull request counts here, so this shows who worked and never what was approved.
 */
export interface StoredRuns {
  readonly events: ObserverEvent[];
  /** The kinds with a record that could not be read, so a missing one proves nothing. */
  readonly unread: Set<'verdict' | 'role-result'>;
}

/** The stored record of a QA plan. No delivery: its pull request has not landed yet. */
interface PlanWitness {
  readonly job: string;
  readonly delivery: string | null;
}

interface Bindings {
  readonly activities: BoundActivity[];
  readonly runs: StoredRuns;
  /** By the digest of the job's result. */
  readonly plans: Map<string, PlanWitness>;
  readonly reviews: Map<string, ReviewWitness | null>;
  readonly mergesByPr: ReadonlyMap<number, DeliveryMerge | null>;
  readonly heads: Map<string, string | null>;
  readonly landingsByHead: Map<string, string | null>;
  readonly accounts?: Set<string>;
  readonly greens: Map<string, Set<string>>;
  awaiting: number;
}

function bindHead(bindings: Bindings, commit: string, head: string) {
  // Preserve conflicts in both directions, even if another witness repeats an earlier claim.
  const previous = bindings.heads.get(commit);
  bindings.heads.set(commit, previous === undefined || previous === head ? head : null);
  const landing = bindings.landingsByHead.get(head);
  bindings.landingsByHead.set(head, landing === undefined || landing === commit ? commit : null);
}

function rememberGreen(bindings: Bindings, candidate: string, green: string | null) {
  if (green === null) return;
  const digests = bindings.greens.get(candidate) ?? new Set<string>();
  digests.add(green);
  bindings.greens.set(candidate, digests);
}

// Individual observation gaps must not hide healthy siblings. Only compact
// verdicts wait for other entries of this exact snapshot.
async function* resolveLists(
  records: ReturnType<typeof storedRecords> | NonNullable<Collection['preloadedDecisions']>,
  lists: VerdictLists | null,
): AsyncGenerator<{
  digest: string;
  text: string | null;
  verdict?: Verdict;
  newerVersion?: boolean;
}> {
  const pending: { digest: string; text: string; resolve: () => Verdict }[] = [];
  for await (const entry of records) {
    const { digest, text } = entry;
    if (!lists || text === null || !VerdictLists.shared(text)) {
      yield entry;
      continue;
    }
    try {
      const resolve = lists.read(text);
      if (resolve) pending.push({ digest, text, resolve });
    } catch (error) {
      yield {
        digest,
        text: null,
        newerVersion:
          error instanceof GovernanceRecordRefusal && error.code === 'unsupported_version',
      };
    }
  }
  for (const { digest, text, resolve } of pending) {
    try {
      yield { digest, text, verdict: resolve() };
    } catch {
      yield { digest, text: null };
    }
  }
  const orphan = lists?.orphan();
  if (orphan) yield { digest: orphan, text: null };
}

async function collectStore(
  collection: Collection,
  input: RecordInput,
  bindings: Bindings,
  kind: Store,
) {
  const source = stores[kind];
  const { adapter } = source;
  const counts = collection.tally(adapter);
  const rounds = new Map<
    string,
    {
      digest: string;
      delivery: string;
      lines: readonly string[];
      conflict: boolean;
      review?: { result: string; witness: ReviewWitness } | undefined;
    }
  >();
  try {
    const records =
      kind === 'gate-decision' && collection.preloadedDecisions !== undefined
        ? collection.preloadedDecisions
        : collection.storedRecords(input.repository, governanceRefs[kind]);
    const lists = kind === 'verdict' ? new VerdictLists() : null;
    const compactSource = lists && storedVerdictSource(lists);
    for await (const { digest, text, verdict, newerVersion } of resolveLists(records, lists)) {
      if (text === null) {
        if (kind !== 'gate-decision') bindings.runs.unread.add(kind);
        if (newerVersion) collection.newerRecord?.();
        refuse(
          collection,
          adapter,
          digest,
          newerVersion ? 'unknown_format_version' : 'invalid_record',
        );
        continue;
      }
      counts.read++;
      const record = bytesOf(text);
      let parsed;
      try {
        parsed = verdict ?? parseGovernanceRecord(text, kind);
      } catch (error) {
        if (error instanceof GovernanceRecordRefusal && error.code === 'unsupported_version')
          collection.newerRecord?.();
        if (kind !== 'gate-decision') bindings.runs.unread.add(kind);
        // Let the versioned reader distinguish an unlisted format from bad bytes.
        collection.lines.push(
          ...readTelemetryRecord(source, record, { ...collection.telemetry, context: {} }),
        );
        continue;
      }
      // Direct deliveries are bound by commit in readMainLine, never by a PR telemetry event.
      if (parsed.kind === 'gate-decision' && parsed.schemaVersion === 2) continue;
      const binding = parsed.kind === 'gate-decision' ? parsed.subject : parsed.binding;
      const landing = landingOf(bindings.mergesByPr, binding.pullRequest);
      const linesFor = (review: Verdict | RoleResult, delivery: string) => {
        const { role } = review.binding.assignment;
        const telemetry = { ...collection.telemetry, context: { delivery, role } };
        if (verdict && compactSource) return readTelemetryRecord(compactSource, record, telemetry);
        return bindings.accounts
          ? teamReviewLines(text, review.kind, telemetry)
          : readTelemetryRecord(source, record, telemetry);
      };
      if (
        parsed.kind !== 'gate-decision' &&
        landing &&
        binding.repository === input.recordRepository &&
        (!bindings.accounts || parsed.team)
      ) {
        const [run] = linesFor(parsed, landing.delivery).map((line) => readObserverEvent(line));
        if (run?.kind === 'review_outcome') bindings.runs.events.push(run);
        else bindings.runs.unread.add(parsed.kind);
      }
      // A QA plan judges no head: it is made for the merge base, before there is a change. The
      // delivery of its pull request is its own, whatever landed at that base.
      const plan = parsed.kind === 'role-result' && parsed.operation === 'qa' ? parsed.job : null;
      // A title is a lookup hint. Only a checked queue entry or pull timeline establishes H.
      if (
        binding.repository === input.recordRepository &&
        (!landing || (!plan && !bindings.heads.has(landing.commit)))
      ) {
        bindings.awaiting++;
        if (plan) bindings.plans.set(plan.result, { job: plan.id, delivery: null });
        if (parsed.kind === 'verdict' || parsed.kind === 'gate-decision')
          bindings.activities.push({
            digest,
            delivery: undefined,
            action: parsed.kind === 'verdict' ? 'review' : 'submit',
          });
        continue;
      }
      if (
        !landing ||
        binding.repository !== input.recordRepository ||
        (!plan && bindings.heads.get(landing.commit) !== binding.head)
      ) {
        collection.lines.push(
          recordGap(
            adapter,
            { ...collection.telemetry, context: {} },
            digest,
            'missing_source',
            'attribution',
          ),
        );
        continue;
      }
      const { delivery } = landing;
      if (parsed.kind === 'gate-decision') {
        bindings.activities.push({
          digest,
          delivery,
          action: 'submit',
          contract: parsed.inputs.contract,
        });
        rememberGreen(bindings, binding.head, parsed.inputs.verify);
        collection.lines.push(
          ...readTelemetryRecord(source, record, {
            ...collection.telemetry,
            context: { delivery },
          }),
        );
        continue;
      }
      if (bindings.accounts) {
        if (!parsed.team) {
          refuse(collection, adapter, digest, 'invalid_record', delivery);
          continue;
        }
        // An app can attest to the review, but only people write observation journals.
        if (vcsAccountKind(parsed.team.account) !== 'bot')
          bindings.accounts.add(parsed.team.account);
      }
      if (plan) bindings.plans.set(plan.result, { job: plan.id, delivery });
      const { role, round } = parsed.binding.assignment;
      const key = JSON.stringify([binding.pullRequest, role, round]);
      const previous = rounds.get(key);
      if (previous) {
        if (previous.digest !== digest) previous.conflict = true;
        continue;
      }
      try {
        const lines = linesFor(parsed, delivery);
        const review =
          parsed.kind === 'verdict'
            ? {
                result: parsed.job.result,
                witness: { job: parsed.job.id, base: binding.base, head: binding.head, delivery },
              }
            : undefined;
        rounds.set(key, { digest, delivery, lines, conflict: false, review });
      } catch {
        refuse(collection, adapter, digest, 'invalid_record', delivery);
      }
    }
  } catch (error) {
    // A project known by its origin alone holds only the stores that it uses.
    if (input.recordsNamed || !(error instanceof GitReadFailure))
      refuse(collection, adapter, governanceRefs[kind], 'missing_source');
  }
  for (const [key, round] of rounds) {
    if (round.conflict) refuse(collection, adapter, key, 'invalid_record', round.delivery);
    else {
      collection.lines.push(...round.lines);
      if (round.review) {
        const { result, witness } = round.review;
        bindings.reviews.set(result, bindings.reviews.has(result) ? null : witness);
      }
      if (
        kind === 'verdict' &&
        round.lines.some((line) => readObserverEvent(line).kind === 'review_outcome')
      )
        bindings.activities.push({
          digest: round.digest,
          delivery: round.delivery,
          action: 'review',
        });
    }
  }
}

interface Group {
  readonly delivery: string;
  readonly base: string;
  readonly tree: string;
  readonly head: string;
}
type Groups = Map<string, Group | null>;

function collectQueue(collection: Collection, input: RecordInput, bindings: Bindings) {
  const groups: Groups = new Map();
  const adapter = 'gate-queue';
  for (const root of input.queueRuns) {
    const counts = collection.tally(adapter);
    for (const entry of collection.entries(root, (name) => name === 'queue-run.json')) {
      if (entry.kind === 'refused') {
        refuse(collection, adapter, entry.path, 'invalid_record');
        continue;
      }
      let record, paired;
      try {
        record = readRecordFile(root, entry.path, recordLimit);
        paired = readRecordFile(root, join(dirname(entry.path), 'decision.json'), recordLimit);
      } catch {
        refuse(collection, adapter, record ? digestOf(record) : entry.path, 'missing_source');
        continue;
      }
      counts.read++;
      const source = queueGateSourceFor(paired);
      let binding;
      try {
        binding = queueBinding(record, paired);
      } catch {
        collection.lines.push(
          ...readTelemetryRecord(source, record, { ...collection.telemetry, context: {} }),
        );
        continue;
      }
      const { decision, group, run } = binding;
      const { repository, pullRequest, base, tree, head } = decision.subject;
      const merge = landingOf(bindings.mergesByPr, pullRequest);
      if (!merge && repository === input.recordRepository) {
        bindings.awaiting++;
        collection.pending(entry.path);
        continue;
      }
      if (
        !merge ||
        repository !== input.recordRepository ||
        merge.commit !== group ||
        merge.base !== base ||
        merge.tree !== tree
      ) {
        collection.lines.push(
          recordGap(
            adapter,
            { ...collection.telemetry, context: { run } },
            digestOf(record),
            'missing_source',
            'attribution',
          ),
        );
        continue;
      }
      const { delivery } = merge;
      const lines = readTelemetryRecord(source, record, {
        ...collection.telemetry,
        context: { delivery, run },
      });
      collection.lines.push(...lines);
      if (lines[0] && readObserverEvent(lines[0]).kind === 'gate_decision') {
        bindHead(bindings, group, head);
        rememberGreen(bindings, group, decision.inputs.verify);
        const previous = groups.get(group);
        groups.set(
          group,
          previous !== undefined && previous?.head !== head ? null : { delivery, base, tree, head },
        );
      }
    }
  }
  return groups;
}

export async function collectRecords(
  collection: Collection,
  input: RecordInput,
  merges: readonly DeliveryMerge[],
  pull: LandedPull | null,
  accounts?: Set<string>,
) {
  const mergesByPr = indexMergesByPr(merges);
  const bindings: Bindings = {
    activities: [],
    runs: { events: [], unread: new Set() },
    plans: new Map(),
    accounts,
    mergesByPr,
    reviews: new Map(),
    heads: new Map(),
    landingsByHead: new Map(),
    greens: new Map(),
    awaiting: 0,
  };
  if (
    pull &&
    pull.repository === input.recordRepository &&
    landingOf(mergesByPr, pull.pullRequest)?.commit === pull.commit
  )
    bindHead(bindings, pull.commit, pull.head);
  // The stored decision that let a change land names the head it judged.
  for (const { commit, decision } of merges)
    if (decision) bindHead(bindings, commit, decision.head);
  const groups = collectQueue(collection, input, bindings);
  if (input.recordRepository !== null) {
    const counts = collection.tally(gitMergeSource.adapter);
    for (const merge of merges) {
      if (merge.pullRequest === null) continue;
      const record = bytesOf(
        JSON.stringify({
          ...merge,
          base: merge.base ?? null,
          // The merge record states what Git holds; the gate's decision is a record of its own.
          decision: undefined,
          repository: input.recordRepository,
        }),
      );
      counts.read++;
      collection.lines.push(
        ...readTelemetryRecord(gitMergeSource, record, {
          ...collection.telemetry,
          context: { delivery: merge.delivery },
        }),
      );
    }
    for (const kind of ['gate-decision', 'verdict', 'role-result'] as const)
      await collectStore(collection, input, bindings, kind);
  }
  const landedHeads = merges.flatMap(({ commit, delivery, pullRequest }) => {
    const head = bindings.heads.get(commit);
    const own = head && head !== commit && bindings.landingsByHead.get(head) === commit;
    return own && pullRequest !== null ? [{ head, delivery, pullRequest, landing: commit }] : [];
  });
  return {
    reviews: bindings.reviews,
    /** `null`: no repository name was given, so no store was read. */
    runs: input.recordRepository === null ? null : bindings.runs,
    plans: bindings.plans,
    activities: bindings.activities,
    awaiting: bindings.awaiting,
    /**
     * The delivery of each head that a record of the queue or the pull request's timeline names.
     * Only the head itself: other work can already stand on the commits below it.
     */
    heads: new Map(landedHeads.map(({ head, delivery }) => [head, delivery])),
    landedHeads,
    // Router results name the reviewed head, whereas verification names the landed group.
    routerDelivery(candidate: string): string | null {
      const commit = bindings.landingsByHead.get(candidate);
      if (!commit || bindings.heads.get(commit) !== candidate) return null;
      const group = groups.get(commit);
      return group?.head === candidate ? group.delivery : null;
    },
    queueDelivery(record: TelemetryRecord, candidate: string) {
      const group = groups.get(candidate);
      if (group === undefined) return null;
      const result = parseVerifyResult(decode(record));
      if (
        group &&
        bindings.heads.get(candidate) === group.head &&
        result.base === group.base &&
        result.tree === group.tree
      )
        return group.delivery;
      collection.lines.push(
        recordGap(
          'verify-result',
          { ...collection.telemetry, context: {} },
          digestOf(record),
          'missing_source',
          'attribution',
        ),
      );
      return null;
    },
    steps(record: TelemetryRecord, delivery: string) {
      if (!input.verifyEvidence.length) return;
      const counts = collection.tally('verify-step');
      const telemetry = { ...collection.telemetry, context: { delivery } };
      try {
        const result = parseVerifyResult(decode(record));
        const evidence = collectVerificationSteps(
          record,
          result,
          input.verifyEvidence,
          bindings.greens.get(result.candidate),
          telemetry,
        );
        counts.read += evidence.read;
        counts.refused += evidence.refused;
        collection.lines.push(...evidence.lines);
      } catch {
        refuse(collection, 'verify-step', digestOf(record), 'invalid_record', delivery);
      }
    },
  };
}
