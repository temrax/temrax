// Host reads live here. Adapters see bounded records and checked attribution only.
import { createHash } from 'node:crypto';
import { basename, dirname, join } from 'node:path';
import type { TelemetryContext, TelemetryRecord } from '@temrax/core/observation';
import { storedRecords, type DeliveryMerge } from '@temrax/observer';
import { governanceRefs, parseGovernanceRecord } from '@temrax/schema/governance';
import { readObserverEvent } from '@temrax/schema/observer-event';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import {
  attemptSourceFor,
  evidenceIndex,
  gitMergeSource,
  readGreenSteps,
  localGateSource,
  queueBinding,
  queueGateSourceFor,
  readRecordFile,
  readTelemetryRecord,
  recordGap,
  recordLimit,
  roleResultSource,
  verdictSource,
} from '@temrax/telemetry';

type Observation = Omit<TelemetryContext, 'context'>;
interface RecordInput {
  readonly repository: string;
  readonly recordRepository: string | null;
  readonly queueRuns: readonly string[];
  readonly verifyEvidence: readonly string[];
}
interface Collection {
  readonly lines: string[];
  tally(adapter: string): { read: number; refused: number };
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
  reason: 'invalid_record' | 'missing_source',
  delivery?: string,
) {
  collection.tally(adapter).refused++;
  const context = delivery ? { delivery } : {};
  collection.lines.push(recordGap(adapter, { ...collection.telemetry, context }, identity, reason));
}

function landingOf(merges: readonly DeliveryMerge[], pullRequest: number) {
  const matches = merges.filter((merge) => merge.pullRequest === pullRequest);
  return matches.length === 1 ? matches[0] : undefined;
}

const stores = {
  'gate-decision': localGateSource,
  verdict: verdictSource,
  'role-result': roleResultSource,
};
type Store = keyof typeof stores;

async function collectStore(
  collection: Collection,
  input: RecordInput,
  merges: readonly DeliveryMerge[],
  kind: Store,
) {
  const source = stores[kind];
  const { adapter } = source;
  const counts = collection.tally(adapter);
  const rounds = new Map<
    string,
    { digest: string; delivery: string; lines: readonly string[]; conflict: boolean }
  >();
  try {
    for await (const { digest, text } of storedRecords(input.repository, governanceRefs[kind])) {
      if (text === null) {
        refuse(collection, adapter, digest, 'invalid_record');
        continue;
      }
      counts.read++;
      const record = bytesOf(text);
      let parsed;
      try {
        parsed = parseGovernanceRecord(text, kind);
      } catch {
        // Let the versioned reader distinguish an unlisted format from bad bytes.
        collection.lines.push(
          ...readTelemetryRecord(source, record, { ...collection.telemetry, context: {} }),
        );
        continue;
      }
      const binding = parsed.kind === 'gate-decision' ? parsed.subject : parsed.binding;
      const landing =
        binding.repository === input.recordRepository
          ? landingOf(merges, binding.pullRequest)
          : undefined;
      if (!landing) {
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
        collection.lines.push(
          ...readTelemetryRecord(source, record, {
            ...collection.telemetry,
            context: { delivery },
          }),
        );
        continue;
      }
      const { role, round } = parsed.binding.assignment;
      const key = JSON.stringify([binding.pullRequest, role, round]);
      const previous = rounds.get(key);
      if (previous) {
        if (previous.digest !== digest) previous.conflict = true;
        continue;
      }
      try {
        const lines = readTelemetryRecord(source, record, {
          ...collection.telemetry,
          context: { delivery, role },
        });
        rounds.set(key, { digest, delivery, lines, conflict: false });
      } catch {
        refuse(collection, adapter, digest, 'invalid_record', delivery);
      }
    }
  } catch {
    refuse(collection, adapter, governanceRefs[kind], 'missing_source');
  }
  for (const [key, round] of rounds) {
    if (round.conflict) refuse(collection, adapter, key, 'invalid_record', round.delivery);
    else collection.lines.push(...round.lines);
  }
}

interface Group {
  readonly delivery: string;
  readonly base: string;
  readonly tree: string;
  readonly head: string;
}
type Groups = Map<string, Group | null>;

function collectQueue(
  collection: Collection,
  input: RecordInput,
  merges: readonly DeliveryMerge[],
) {
  const groups: Groups = new Map();
  const adapter = 'gate-queue';
  for (const root of input.queueRuns) {
    const counts = collection.tally(adapter);
    for (const entry of collection.entries(root, (name) => name === 'queue-run.json')) {
      if (entry.kind === 'refused') {
        refuse(collection, adapter, 'unreadable-' + counts.refused, 'invalid_record');
        continue;
      }
      let record, paired;
      try {
        record = readRecordFile(root, entry.path, recordLimit);
        paired = readRecordFile(root, join(dirname(entry.path), 'decision.json'), recordLimit);
      } catch {
        refuse(
          collection,
          adapter,
          record ? digestOf(record) : 'unreadable-' + counts.refused,
          'missing_source',
        );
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
      const merge = landingOf(merges, pullRequest);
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

interface EvidenceFile {
  readonly root: string;
  readonly path: string;
}
interface Evidence {
  readonly green: Map<string, EvidenceFile>;
  readonly steps: Map<string, EvidenceFile>;
}
const digestName = /^[0-9a-f]{64}$/u;
function collectEvidence(collection: Collection, roots: readonly string[]) {
  // The store may cover many years. Keep locations, never all the evidence bytes.
  const byRun = new Map<string, Evidence>();
  for (const root of roots) {
    const counts = collection.tally('verify-step');
    for (const entry of collection.entries(
      root,
      (name) =>
        digestName.test(name) || name === 'green-record.json' || name === 'step-record.json',
    )) {
      try {
        if (entry.kind === 'refused') throw new Error('refused entry');
        const record = readRecordFile(root, entry.path, recordLimit);
        const index = evidenceIndex(record);
        if (!index) continue;
        const name = basename(entry.path);
        if (
          (digestName.test(name) && name !== index.digest) ||
          (!digestName.test(name) && name !== index.kind + '.json')
        ) {
          refuse(collection, 'verify-step', index.digest, 'invalid_record');
          continue;
        }
        counts.read++;
        const run = byRun.get(index.run) ?? { green: new Map(), steps: new Map() };
        (index.kind === 'green-record' ? run.green : run.steps).set(index.digest, {
          root,
          path: entry.path,
        });
        byRun.set(index.run, run);
      } catch {
        refuse(collection, 'verify-step', 'unreadable-' + counts.refused, 'invalid_record');
      }
    }
  }
  return byRun;
}

function loadEvidence(
  collection: Collection,
  files: ReadonlyMap<string, EvidenceFile>,
  delivery: string,
) {
  const records = new Map<string, TelemetryRecord>();
  for (const [digest, file] of files) {
    try {
      const record = readRecordFile(file.root, file.path, recordLimit);
      if (digestOf(record) === digest) records.set(digest, record);
      else refuse(collection, 'verify-step', digest, 'invalid_record', delivery);
    } catch {
      refuse(collection, 'verify-step', digest, 'missing_source', delivery);
    }
  }
  return records;
}

/** Optional witnesses cannot replace, suppress or alter a verification outcome. */
function writeSteps(
  collection: Collection,
  byRun: ReadonlyMap<string, Evidence>,
  record: TelemetryRecord,
  delivery: string,
) {
  const telemetry = { ...collection.telemetry, context: { delivery } };
  try {
    const result = parseVerifyResult(decode(record));
    const evidence = byRun.get(result.run);
    if (result.verdict === 'passed') {
      if (!evidence || evidence.green.size !== 1) {
        refuse(
          collection,
          'verify-step',
          result.run,
          evidence?.green.size ? 'invalid_record' : 'missing_source',
          delivery,
        );
        return;
      }
      const [green] = loadEvidence(collection, evidence.green, delivery).values();
      if (green)
        collection.lines.push(
          ...readGreenSteps(
            record,
            green,
            loadEvidence(collection, evidence.steps, delivery),
            telemetry,
          ),
        );
    } else if (evidence) {
      const source = attemptSourceFor(record);
      for (const step of loadEvidence(collection, evidence.steps, delivery).values())
        collection.lines.push(...readTelemetryRecord(source, step, telemetry));
    } else if (result.counts.fresh + result.counts.reused > 0) {
      refuse(collection, 'verify-step', result.run, 'missing_source', delivery);
    }
  } catch {
    refuse(collection, 'verify-step', digestOf(record), 'invalid_record', delivery);
  }
}

export async function collectRecords(
  collection: Collection,
  input: RecordInput,
  merges: readonly DeliveryMerge[],
) {
  if (input.recordRepository !== null) {
    const counts = collection.tally(gitMergeSource.adapter);
    for (const merge of merges) {
      const record = bytesOf(
        JSON.stringify({ ...merge, base: merge.base ?? null, repository: input.recordRepository }),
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
      await collectStore(collection, input, merges, kind);
  }
  const groups = collectQueue(collection, input, merges);
  const evidence = collectEvidence(collection, input.verifyEvidence);
  return {
    queueDelivery(record: TelemetryRecord, candidate: string) {
      const group = groups.get(candidate);
      if (group === undefined) return undefined;
      const result = parseVerifyResult(decode(record));
      if (group && result.base === group.base && result.tree === group.tree) return group.delivery;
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
      if (input.verifyEvidence.length) writeSteps(collection, evidence, record, delivery);
    },
  };
}
