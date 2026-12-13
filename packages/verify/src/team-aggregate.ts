// REQ-VERIFY-014 and REQ-VERIFY-015. The protected marker is both the history cursor
// and the lock. Nothing that can import a test runs before its conditional update.
import {
  mergeGovernanceSettings,
  operationSettings,
  type EffectiveConfig,
} from '@temrax/core/config';
import { evidenceDefaults, evidenceSettings } from '@temrax/core/evidence';
import { isVcsAccount, type AggregateJob, type AggregateVcs } from '@temrax/core/vcs';
import type {
  BasePlan,
  GreenRecord,
  PathScope,
  PlanBinding,
  TeamMarker,
} from '@temrax/schema/verify';
import { assignmentPath, type AggregateHistory, type Publication } from './aggregate-history.ts';
import { bindingDifferences } from './binding.ts';
import {
  canonicalJson,
  canonicalText,
  checkedRecord,
  readCanonicalRecord,
  recordDigest,
  sha256,
} from './canonical.ts';
import { scopeCovers } from './scope.ts';

interface AggregateExecution {
  readonly verdict: 'passed' | 'failed' | 'blocked';
  /** Only the record returned by checkGreenRecord, with all groups and receipts. */
  readonly checked: GreenRecord | null;
  readonly confirmedEnd: boolean;
}
export interface AggregatePlan {
  readonly plan: BasePlan;
  readonly binding: PlanBinding;
  readonly approval: string;
  execute(run: string): Promise<AggregateExecution>;
}
interface AggregateInput {
  readonly vcs: AggregateVcs;
  readonly history: AggregateHistory;
  readonly now: () => Date;
  readonly run: string;
  policy(tip: string): Promise<EffectiveConfig>;
  prepare(start: string, tip: string): Promise<AggregatePlan | null>;
}

type Reason =
  | 'aggregate_context_invalid'
  | 'marker_store_broken'
  | 'aggregate_running'
  | 'marker_moved'
  | 'unassigned'
  | 'assignment_invalid'
  | 'since_not_ancestor'
  | 'aggregate_not_due'
  | 'breadth_unknown'
  | 'assignment_scope_exceeded'
  | 'end_unconfirmed'
  | 'not_green'
  | 'green_unbound';
const blocked = (reason: Reason) => ({ outcome: 'blocked', reason }) as const;

function covered(scope: PathScope, paths: readonly string[], plan: BasePlan): boolean {
  if (scope === 'repository') return true;
  const covers = (path: string) => scopeCovers(scope, path);
  // Publisher proof covers the assignment as a change only, never as a step input.
  const coveredChange = (path: string) => path === assignmentPath || covers(path);
  return (
    paths.every(coveredChange) &&
    plan.changed.every(coveredChange) &&
    plan.steps.every(
      (step) =>
        covers(step.command.cwd + '/') &&
        step.members.every(covers) &&
        step.outputs.every(covers) &&
        step.inputs !== 'repository' &&
        step.inputs.every(covers),
    )
  );
}

async function sameJob(input: AggregateInput, job: AggregateJob) {
  const current = await input.vcs.currentJob().catch(() => null);
  return current !== null && canonicalJson(current) === canonicalJson(job);
}

function validAt({ assignment }: Publication, time: Date) {
  return (
    Date.parse(assignment.validFrom) <= time.getTime() &&
    time.getTime() < Date.parse(assignment.validUntil)
  );
}

async function authorized(
  input: AggregateInput,
  job: AggregateJob,
  config: EffectiveConfig,
  publication: Publication,
) {
  const { assignment } = publication;
  const actor = await input.vcs.publisher(publication).catch(() => null);
  return (
    isVcsAccount(actor) &&
    actor.toLowerCase() === assignment.approver.account.toLowerCase() &&
    mergeGovernanceSettings(config).approvers.some(
      (name) => name.toLowerCase() === actor.toLowerCase(),
    ) &&
    assignment.repository === job.repository &&
    assignment.target === job.target &&
    validAt(publication, input.now())
  );
}

function markerText(record: TeamMarker) {
  return canonicalText(checkedRecord(record, 'marker'));
}

async function acquireAndRun(
  input: AggregateInput,
  job: AggregateJob,
  previous: string | null,
  running: TeamMarker,
  publication: Publication,
  plan: AggregatePlan,
) {
  const { markers } = input.vcs;
  const held = markerText(running);
  if (!(await markers.compareAndSet(previous, held))) return blocked('marker_moved');

  // The remote write can take time. Check the protected tip and deadline on
  // the winning side too, before any listing. A changed tip revokes this job.
  const refusal = !(await sameJob(input, job))
    ? 'aggregate_context_invalid'
    : !validAt(publication, input.now())
      ? 'assignment_invalid'
      : null;
  if (refusal) {
    const idle = markerText({
      ...running,
      revision: running.revision + 1,
      running: null,
      updatedAt: input.now().toISOString(),
    });
    return blocked((await markers.compareAndSet(held, idle)) ? refusal : 'marker_moved');
  }

  // A lost reply, thrown execution or unresolved process leaves the holder for recovery.
  const result = await plan.execute(input.run).catch(() => null);
  if (!result?.confirmedEnd) return blocked('end_unconfirmed');
  const { checked } = result;
  const advance =
    result.verdict === 'passed' &&
    checked !== null &&
    checked.mode === 'required' &&
    checked.run === input.run &&
    checked.approval === plan.approval &&
    bindingDifferences(checked.binding, plan.binding).length === 0 &&
    checked.steps.length === plan.plan.steps.length &&
    plan.plan.steps.every((step, i) => checked.steps[i]?.step === step.id);
  const next = markerText({
    ...running,
    revision: running.revision + 1,
    running: null,
    start: advance ? job.candidate : running.start,
    lastGreen: advance ? job.candidate : running.lastGreen,
    updatedAt: input.now().toISOString(),
  });
  if (!(await markers.compareAndSet(held, next))) return blocked('marker_moved');
  if (!advance) return blocked(result.verdict === 'passed' ? 'green_unbound' : 'not_green');
  return { outcome: 'advanced', lastGreen: job.candidate, green: recordDigest(checked) } as const;
}

export async function runTeamAggregate(input: AggregateInput) {
  const { vcs, history } = input;
  const job = await vcs.currentJob().catch(() => null);
  if (!job) return blocked('aggregate_context_invalid');
  const tip = job.candidate;
  const policy = await input.policy(tip).catch(() => null);
  if (!policy || operationSettings(policy).mode !== 'team')
    return blocked('aggregate_context_invalid');
  const settings = evidenceSettings(policy);
  if (settings.git.markerRef !== evidenceDefaults.git.markerRef)
    return blocked('marker_store_broken');

  let previous: string | null;
  let marker: TeamMarker | null = null;
  try {
    previous = await vcs.markers.read();
    if (previous !== null) {
      const stored = readCanonicalRecord(previous, 'marker');
      if (
        stored.schemaVersion !== 2 ||
        stored.repository !== job.repository ||
        stored.revision > Number.MAX_SAFE_INTEGER - 2
      )
        return blocked('marker_store_broken');
      if (stored.running) return blocked('aggregate_running');
      marker = stored;
    }
  } catch {
    return blocked('marker_store_broken');
  }

  // Only the first count needs the assignment's initial base. It conveys no authority yet.
  const read = () => history.publication(tip).catch(() => undefined);
  const initial = marker ? null : await read();
  const start = marker?.start ?? initial?.assignment.initialBase;
  if (!start) return blocked(initial === null ? 'unassigned' : 'assignment_invalid');
  const commits = await history.commits(start, tip).catch(() => null);
  if (!commits) return blocked('since_not_ancestor');
  if (commits.length < settings.collection.recommendAfter) return blocked('aggregate_not_due');

  const publication = initial ?? (await read());
  if (publication === null) return blocked('unassigned');
  if (!publication || !(await authorized(input, job, policy, publication)))
    return blocked('assignment_invalid');
  const paths = await history.paths(start, commits).catch(() => null);
  const prepared = await input.prepare(start, tip).catch(() => null);
  if (
    !paths ||
    !prepared ||
    !prepared.plan.steps.length ||
    prepared.binding.head !== tip ||
    prepared.plan.base !== start ||
    prepared.binding.base !== start ||
    prepared.binding.basePlan !== recordDigest(prepared.plan)
  )
    return blocked('breadth_unknown');
  if (!covered(publication.assignment.scope, paths, prepared.plan))
    return blocked('assignment_scope_exceeded');

  if (!(await sameJob(input, job))) return blocked('aggregate_context_invalid');
  const active = await read();
  if (active === null) return blocked('unassigned');
  if (
    !active ||
    active.digest !== publication.digest ||
    active.commit !== publication.commit ||
    !(await authorized(input, job, policy, active))
  )
    return blocked('assignment_invalid');

  const at = input.now().toISOString();
  const running: TeamMarker = {
    kind: 'marker',
    schemaVersion: 2,
    repository: job.repository,
    start,
    lastGreen: marker?.lastGreen ?? null,
    revision: (marker?.revision ?? 0) + 1,
    updatedAt: at,
    running: {
      run: input.run,
      job: job.job,
      attempt: job.attempt,
      candidate: tip,
      since: at,
      assignment: active.digest,
      plan: sha256(canonicalJson(prepared.binding)),
    },
  };
  return acquireAndRun(input, job, previous, running, active, prepared).catch(() =>
    blocked('marker_store_broken'),
  );
}
