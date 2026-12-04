// The GitHub Actions CI adapter (REQ-VCS-008): dispatch verify obligations to a bound workflow, find
// the run by its nonce, and collect its shards' results and evidence. See the design note
// `docs/design/ci-github-actions.md` for the rules this file implements.
import { createHash, randomBytes } from 'node:crypto';
import {
  CiRefusal,
  type CiAdapter,
  type CiBlockedReason,
  type CiCollection,
  type CiDispatchRecord,
  type CiObligation,
} from '@temrax/core/ci';
import { writeEvidence, type EvidenceStore } from '@temrax/core/evidence';
import { fixedSecretPatterns } from '@temrax/schema/config';
import {
  CiRecordRefusal,
  ciRecordLimits,
  parseCiRecord,
  type CiShardResult,
} from '@temrax/schema/ci';
import { archiveLimits, manifestName, readArchive } from './archive.ts';
import { forms, type ActionsApi, type RunArtifact, type WorkflowRun } from './github.ts';

/** What trusted configuration binds the adapter to. */
export interface GitHubActionsBinding {
  /** `owner/name`; the API client must be bound to the same repository. */
  readonly repository: string;
  /** File name of the workflow below `.github/workflows/`. */
  readonly workflow: string;
  /** The branch the workflow runs on; the dispatched head must be its head. */
  readonly ref: string;
  /** Most shards of one run, 1 to 32. */
  readonly shards: number;
}
export interface GitHubActionsOptions {
  /** 32 hex digits for a dispatch; tests may fix it, the default draws 128 random bits. */
  readonly nonce?: () => string;
}

/** Title the template gives a dispatched run; the nonce makes it this dispatch's alone. */
export const runTitle = (nonce: string) => `temrax verify ${nonce}`;
/** Name of shard `index`'s artifact. */
export const artifactName = (nonce: string, index: number) => `temrax-${nonce}-${index}`;

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const sameRepository = (left: string, right: string) => left.toLowerCase() === right.toLowerCase();
const evidencePrefix = 'evidence/';
const resultConclusions = new Set(['success', 'failure']);

/** Sorted steps dealt in turn onto at most `shards` shards, each shard sorted. */
export function dealShards(obligations: readonly string[], shards: number): string[][] {
  const sorted = [...obligations].sort();
  const count = Math.min(shards, sorted.length);
  const dealt = Array.from({ length: count }, () => [] as string[]);
  sorted.forEach((step, index) => dealt[index % count]!.push(step));
  return dealt;
}

function checkBinding(binding: GitHubActionsBinding, api: ActionsApi): void {
  const { repository, workflow, ref, shards } = binding;
  if (
    !forms.repository.test(repository) ||
    !forms.workflow.test(workflow) ||
    !forms.branch.test(ref) ||
    !Number.isSafeInteger(shards) ||
    shards < 1 ||
    shards > 32 ||
    api.repository !== repository
  )
    throw new CiRefusal('invalid_request');
}

function hasSecret(bytes: Uint8Array): boolean {
  const text = Buffer.from(bytes).toString('latin1');
  return fixedSecretPatterns.some((pattern) => pattern.test(text));
}

interface ShardReading {
  readonly result: CiShardResult;
  readonly evidence: ReadonlyMap<string, Uint8Array>;
}

/** Reads and binds one shard's archive; anything that does not belong refuses. */
function readShard(
  bytes: Uint8Array,
  dispatch: CiDispatchRecord,
  run: WorkflowRun,
  index: number,
): ShardReading {
  const files = readArchive(bytes);
  const manifest = files.get(manifestName);
  if (manifest === undefined) throw new CiRefusal('result_invalid');
  let result: CiShardResult;
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(manifest);
    result = parseCiRecord(text, 'ci-shard-result');
  } catch (error) {
    if (error instanceof CiRecordRefusal && error.code === 'secret_value')
      throw new CiRefusal('secret_in_artifact');
    throw new CiRefusal('result_invalid');
  }
  const assigned = dispatch.shards[index - 1]!;
  const steps = result.obligations.map(({ step }) => step);
  if (
    !sameRepository(result.repository, dispatch.repository) ||
    result.head !== dispatch.head ||
    result.nonce !== dispatch.nonce ||
    result.run !== run.id ||
    result.shard !== index ||
    result.shards !== dispatch.shards.length ||
    steps.length !== assigned.length ||
    steps.some((step, position) => step !== assigned[position])
  )
    throw new CiRefusal('result_mismatch');
  const named = new Set(result.obligations.flatMap(({ evidence }) => evidence));
  const evidence = new Map<string, Uint8Array>();
  for (const [name, content] of files) {
    if (name === manifestName) continue;
    const digest = name.slice(evidencePrefix.length);
    if (sha256(content) !== digest) throw new CiRefusal('evidence_mismatch');
    if (!named.has(digest)) throw new CiRefusal('evidence_unnamed');
    if (hasSecret(content)) throw new CiRefusal('secret_in_artifact');
    evidence.set(digest, content);
  }
  for (const digest of named) if (!evidence.has(digest)) throw new CiRefusal('evidence_mismatch');
  return { result, evidence };
}

/** The one run of a dispatch among the listed runs; `null` while there is none. */
function findRun(runs: readonly WorkflowRun[], dispatch: CiDispatchRecord): WorkflowRun | null {
  const ours = runs.filter((run) => run.title === runTitle(dispatch.nonce));
  if (ours.length > 1) throw new CiRefusal('run_ambiguous');
  const run = ours[0];
  if (run === undefined) return null;
  if (
    run.event !== 'workflow_dispatch' ||
    run.path !== `.github/workflows/${dispatch.workflow}` ||
    run.head !== dispatch.head ||
    run.branch !== dispatch.ref ||
    !sameRepository(run.repository, dispatch.repository)
  )
    throw new CiRefusal('result_mismatch');
  // A rerun replaces outcomes outside the retry rule; only the first attempt counts.
  if (run.attempt !== 1) throw new CiRefusal('run_rerun');
  return run;
}

/** The artifact of each shard, or `null` when it is missing or expired. */
function shardArtifacts(
  artifacts: readonly RunArtifact[],
  dispatch: CiDispatchRecord,
  run: WorkflowRun,
): (RunArtifact | null)[] {
  const prefix = `temrax-${dispatch.nonce}-`;
  const byShard: (RunArtifact | null)[] = dispatch.shards.map(() => null);
  for (const artifact of artifacts) {
    if (!artifact.name.startsWith(prefix)) continue;
    const index = byShard.findIndex(
      (_, slot) => artifact.name === artifactName(dispatch.nonce, slot + 1),
    );
    if (index < 0) throw new CiRefusal('artifact_unexpected');
    if (byShard[index] !== null) throw new CiRefusal('artifact_ambiguous');
    if (artifact.run !== run.id || artifact.head !== dispatch.head)
      throw new CiRefusal('artifact_foreign');
    if (artifact.size > archiveLimits.entry) throw new CiRefusal('artifact_too_large');
    byShard[index] = artifact;
  }
  return byShard.map((artifact) => (artifact === null || artifact.expired ? null : artifact));
}

const blocked = (step: string, reason: CiBlockedReason): CiObligation => ({
  step,
  outcome: 'blocked',
  reason,
  evidence: [],
});

/** The GitHub Actions adapter bound to `binding`, calling GitHub through `api`. */
export function githubActionsCi(
  binding: GitHubActionsBinding,
  api: ActionsApi,
  options: GitHubActionsOptions = {},
): CiAdapter {
  checkBinding(binding, api);
  const { repository, workflow, ref, shards } = binding;
  const nonce = options.nonce ?? (() => randomBytes(16).toString('hex'));

  async function dispatch(head: string, obligations: readonly string[]) {
    if (
      typeof head !== 'string' ||
      !forms.commit.test(head) ||
      !Array.isArray(obligations) ||
      obligations.length === 0 ||
      obligations.length > 4096 ||
      !obligations.every((step) => typeof step === 'string' && forms.step.test(step)) ||
      new Set(obligations).size !== obligations.length
    )
      throw new CiRefusal('invalid_request');
    const record: CiDispatchRecord = {
      schemaVersion: 1,
      kind: 'ci-dispatch',
      provider: 'github-actions',
      repository,
      workflow,
      ref,
      head,
      nonce: nonce(),
      shards: dealShards(obligations, shards),
    };
    const text = JSON.stringify(record);
    if (Buffer.byteLength(text, 'utf8') > ciRecordLimits['ci-dispatch'])
      throw new CiRefusal('request_too_large');
    try {
      parseCiRecord(text, 'ci-dispatch');
    } catch {
      throw new CiRefusal('invalid_request');
    }
    // The branch must point at the head now; the run's own head is checked again on collection.
    if ((await api.branchHead(ref)) !== head) throw new CiRefusal('ref_moved');
    const indexes = JSON.stringify(record.shards.map((_, index) => index + 1));
    await api.dispatchWorkflow(workflow, ref, {
      request: text,
      nonce: record.nonce,
      shards: indexes,
    });
    return record;
  }

  async function collect(record: CiDispatchRecord, store: EvidenceStore): Promise<CiCollection> {
    if (
      record.provider !== 'github-actions' ||
      record.repository !== repository ||
      record.workflow !== workflow ||
      record.ref !== ref
    )
      throw new CiRefusal('unbound_dispatch');
    const run = findRun(await api.workflowRuns(workflow, record.head), record);
    if (run === null) return { state: 'pending', run: null };
    if (run.status !== 'completed' || run.conclusion === null)
      return { state: 'pending', run: run.id };
    const conclusion = run.conclusion;
    const steps = record.shards.flat().sort();
    if (!resultConclusions.has(conclusion)) {
      // No results are read from a run that ended without one.
      const reason = `run_${conclusion}` as CiBlockedReason;
      return {
        state: 'completed',
        run: run.id,
        conclusion,
        green: false,
        obligations: steps.map((step) => blocked(step, reason)),
      };
    }
    const artifacts = shardArtifacts(await api.runArtifacts(run.id), record, run);
    const readings: (ShardReading | null)[] = [];
    for (const [slot, artifact] of artifacts.entries())
      readings.push(
        artifact === null
          ? null
          : readShard(
              await api.artifactArchive(artifact.id, archiveLimits.entry),
              record,
              run,
              slot + 1,
            ),
      );
    // Every shard is read and bound before anything is written.
    for (const reading of readings)
      for (const bytes of reading?.evidence.values() ?? []) await writeEvidence(store, bytes);
    const obligations: CiObligation[] = [];
    for (const [slot, reading] of readings.entries()) {
      if (reading === null) {
        for (const step of record.shards[slot]!)
          obligations.push(blocked(step, 'artifact_missing'));
        continue;
      }
      for (const { step, outcome, evidence } of reading.result.obligations)
        obligations.push({
          step,
          outcome,
          reason: outcome === 'blocked' ? 'reported_blocked' : null,
          evidence: [...evidence],
        });
    }
    obligations.sort((left, right) => (left.step < right.step ? -1 : 1));
    const green =
      conclusion === 'success' &&
      obligations.length === steps.length &&
      obligations.every(({ outcome, evidence }) => outcome === 'passed' && evidence.length > 0);
    return { state: 'completed', run: run.id, conclusion, green, obligations };
  }

  return Object.freeze<CiAdapter>({ provider: 'github-actions', dispatch, collect });
}
