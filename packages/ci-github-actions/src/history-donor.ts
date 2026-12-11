// The donor of the merge queue run's history (stage 1b, row M7.6b; `docs/design/queue-gate.md`,
// "Carried forward"): the earlier run whose history artifact this run takes. Every condition must
// hold, else there is no donor and every growth basis is `missing`; no identity transition is
// allowed. The donor is found through the run's own listing calls, never by a name or ID a job
// reported, and its artifact is read by the archive reader; the history itself is read exactly by
// `readHistory` of `@temrax/verify`.
import { CiRecordRefusal, parseCiRecord } from '@temrax/schema/ci';
import type { ActionsApi, WorkflowRun } from './github.ts';
import { collectHistoryArtifacts, historyArtifactPrefix } from './run-artifacts.ts';

/** The name of G's history artifact for one attempt of a run. */
export const historyArtifactName = (attempt: number) => `${historyArtifactPrefix}${attempt}`;

/** What this run knows of itself, which the donor must match. */
export interface DonorRule {
  /** `owner/name` of the repository. */
  readonly repository: string;
  /** B, this run's base: the donor's group commit. */
  readonly base: string;
  /** B's first parent: the donor's own base. */
  readonly baseParent: string;
  /** This run's `GITHUB_WORKFLOW_REF` and `GITHUB_WORKFLOW_SHA`. */
  readonly workflow: { readonly ref: string; readonly sha: string };
  /**
   * This run's own workflow URL (`ownWorkflowUrl`): the donor is a run of the same required
   * workflow, never of another one, even at the same path.
   */
  readonly workflowUrl: string;
}

export type DonorChoice =
  | {
      readonly outcome: 'donor';
      readonly run: WorkflowRun;
      /** The donor's history artifact: its manifest text and its record files by digest. */
      readonly content: {
        readonly manifest: string;
        readonly files: ReadonlyMap<string, Uint8Array>;
      };
    }
  | {
      readonly outcome: 'none';
      readonly reason:
        | 'own_run_unknown'
        | 'no_run'
        | 'ambiguous'
        | 'not_succeeded'
        | 'artifact_missing'
        | 'artifact_unreadable'
        | 'manifest_mismatch';
    };

/** A ruleset-required run's workflow URL (`queue-gate.md`, fact 2). */
const requiredWorkflowUrl = /\/actions\/required_workflows\/[1-9][0-9]{0,15}$/u;

/** The workflow path a `GITHUB_WORKFLOW_REF` names: `<owner>/<name>/<path>@<ref>`. */
function pathOf(ref: string): string | null {
  const match = /^[^/]+\/[^/]+\/(\.github\/workflows\/[^@]+)@refs\/.+$/u.exec(ref);
  return match === null ? null : match[1]!;
}

/**
 * This run's own workflow URL, read from the repository's `merge_group` runs at its own group
 * commit: the one run with this run's ID there, of this repository, or `null` (then there is no
 * donor). A run that is not ruleset-required has a URL of its own that no donor matches.
 */
export async function ownWorkflowUrl(
  api: ActionsApi,
  own: { readonly id: string; readonly group: string },
): Promise<string | null> {
  const runs = (await api.queueRuns(own.group)).filter(
    (run) =>
      run.id === own.id &&
      run.event === 'merge_group' &&
      run.head === own.group &&
      run.repository === api.repository,
  );
  return runs.length === 1 ? runs[0]!.workflowUrl : null;
}

/**
 * The donor run of this run, or why there is none. The donor is the `merge_group` run of this
 * repository whose head is B; it is a run of this run's own required workflow (the same workflow
 * URL, under `required_workflows`) on this run's required path; it is the run's latest attempt and
 * that attempt succeeded; its
 * history artifact of that attempt is listed for that run and head; and its manifest agrees with
 * the run object and with this run's source on every field: repository, run ID and attempt, group
 * commit B, its base B's first parent, the same workflow ref, and the workflow commit the entry
 * names applied to that run (under the branch pin, where this run's workflow commit is B, the
 * donor's is its own base; under a pin to a commit, the same commit).
 */
export async function chooseDonor(api: ActionsApi, rule: DonorRule): Promise<DonorChoice> {
  const path = pathOf(rule.workflow.ref);
  const runs = (await api.queueRuns(rule.base)).filter(
    (run) =>
      run.event === 'merge_group' &&
      run.head === rule.base &&
      run.repository === rule.repository &&
      run.workflowUrl !== null &&
      requiredWorkflowUrl.test(run.workflowUrl) &&
      run.workflowUrl === rule.workflowUrl &&
      run.path === path,
  );
  if (runs.length === 0) return { outcome: 'none', reason: 'no_run' };
  if (runs.length > 1) return { outcome: 'none', reason: 'ambiguous' };
  const run = runs[0]!;
  if (run.status !== 'completed' || run.conclusion !== 'success')
    return { outcome: 'none', reason: 'not_succeeded' };
  const named = (await collectHistoryArtifacts(api, { id: run.id, head: run.head })).filter(
    (artifact) => artifact.name === historyArtifactName(run.attempt),
  );
  if (named.length !== 1) return { outcome: 'none', reason: 'artifact_missing' };
  const content = named[0]!.content;
  if (content === 'unreadable') return { outcome: 'none', reason: 'artifact_unreadable' };
  let manifest;
  try {
    manifest = parseCiRecord(content.manifest, 'ci-history-run');
  } catch (error) {
    if (error instanceof CiRecordRefusal) return { outcome: 'none', reason: 'artifact_unreadable' };
    throw error;
  }
  const branchPin = rule.workflow.sha === rule.base;
  const source = branchPin ? rule.baseParent : rule.workflow.sha;
  if (
    manifest.repository !== rule.repository ||
    manifest.run.id !== run.id ||
    manifest.run.attempt !== run.attempt ||
    manifest.subject.group !== rule.base ||
    manifest.subject.base !== rule.baseParent ||
    manifest.workflow.ref !== rule.workflow.ref ||
    manifest.workflow.sha !== source
  )
    return { outcome: 'none', reason: 'manifest_mismatch' };
  return { outcome: 'donor', run, content };
}
