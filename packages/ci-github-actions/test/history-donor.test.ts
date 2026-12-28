// The donor of the merge queue run's history (stage 1b, row M7.6b; `docs/design/queue-gate.md`,
// "Carried forward"): every condition holds, or there is no donor. Each condition fails alone beside
// the unchanged twin; a shadow, a pull request stage run and another required workflow are never a
// donor. The GitHub answers are invented and served by a stand-in API.
import assert from 'node:assert/strict';
import test from 'node:test';
import { CiRefusal } from '@temrax/core/ci';
import {
  previousGroupOutput,
  historyArtifactName,
  ownWorkflowUrl,
  type ActionsApi,
  type PreviousGroupRule,
  type RunArtifact,
  type WorkflowRun,
} from '../src/index.ts';
import { writeZip } from './support/zip.ts';
import { historyArtifact } from '../../verify/test/support/history.ts';

const B = 'e'.repeat(40);
const PARENT = 'b'.repeat(40);
const REF = 'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/main';
const rule: PreviousGroupRule = {
  repository: 'toy-owner/toy-repo',
  base: B,
  baseParent: PARENT,
  // The branch pin: the run's own workflow commit is B.
  workflow: { ref: REF, sha: B },
  workflowUrl: 'https://api.github.com/repos/toy-owner/toy-repo/actions/required_workflows/77',
};

function donorRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: '4711',
    repository: 'toy-owner/toy-repo',
    path: '.github/workflows/queue-gate.yml',
    event: 'merge_group',
    head: B,
    branch: `gh-readonly-queue/main/pr-7-${PARENT}`,
    title: 'Toy group',
    attempt: 1,
    status: 'completed',
    conclusion: 'success',
    workflowUrl: 'https://api.github.com/repos/toy-owner/toy-repo/actions/required_workflows/77',
    ...overrides,
  };
}

/** The donor's history artifact as an archive; `manifest` changes its manifest's fields. */
function archive(
  manifest: NonNullable<Parameters<typeof historyArtifact>[0]>['manifest'] = {},
): Uint8Array {
  const built = historyArtifact({ manifest });
  return writeZip([
    { name: 'manifest.json', bytes: new TextEncoder().encode(built.manifest) },
    ...[...built.files].map(([digest, bytes]) => ({ name: `evidence/${digest}`, bytes })),
  ]);
}

function api(
  runs: readonly WorkflowRun[],
  artifacts: readonly RunArtifact[],
  archives: Readonly<Record<string, Uint8Array>>,
): ActionsApi {
  return {
    repository: 'toy-owner/toy-repo',
    branchHead: () => Promise.reject(new Error('not used')),
    dispatchWorkflow: () => Promise.reject(new Error('not used')),
    workflowRuns: () => Promise.reject(new Error('not used')),
    queueRuns: async (head) => runs.filter((run) => run.head === head),
    runArtifacts: async (run) => artifacts.filter((artifact) => artifact.run === run),
    artifactArchive: async (id) => {
      const bytes = archives[id];
      if (bytes === undefined) throw new CiRefusal('invalid_response');
      return bytes;
    },
  };
}

function artifact(overrides: Partial<RunArtifact> = {}): RunArtifact {
  return {
    id: '91',
    name: historyArtifactName(1),
    size: 100,
    expired: false,
    run: '4711',
    head: B,
    ...overrides,
  };
}

const choose = (
  runs: readonly WorkflowRun[],
  artifacts: readonly RunArtifact[] = [artifact()],
  archives: Readonly<Record<string, Uint8Array>> = { '91': archive() },
  given: PreviousGroupRule = rule,
) => previousGroupOutput(api(runs, artifacts, archives), given);
const reason = async (answer: ReturnType<typeof choose>) => {
  const settled = await answer;
  return settled.outcome === 'previous' ? 'previous' : settled.reason;
};

test('the donor: a required merge_group run at B on the required path, its latest attempt green', async () => {
  const answer = await choose([donorRun()]);
  assert.equal(answer.outcome, 'previous');
  assert.equal(answer.outcome === 'previous' && answer.run.id, '4711');
  assert.ok(answer.outcome === 'previous' && answer.content.manifest.includes('ci-history-run'));
});

test('no run at B, or only runs that are no donor: a pull request stage run, a repository workflow, a shadow, another required workflow', async () => {
  assert.equal(await reason(choose([])), 'no_run');
  for (const [label, run] of [
    ['a pull request stage run', donorRun({ event: 'pull_request' })],
    [
      'the repository workflow at the same path',
      donorRun({
        workflowUrl: 'https://api.github.com/repos/toy-owner/toy-repo/actions/workflows/12',
      }),
    ],
    [
      'the shadow',
      donorRun({
        path: '.github/workflows/queue-gate-shadow.yml',
        workflowUrl: 'https://api.github.com/repos/toy-owner/toy-repo/actions/workflows/13',
      }),
    ],
    ['another required workflow', donorRun({ path: '.github/workflows/other-gate.yml' })],
    ['a run of another repository', donorRun({ repository: 'toy-owner/other-repo' })],
    ['a run without a workflow URL', donorRun({ workflowUrl: null })],
  ] as const)
    assert.equal(await reason(choose([run])), 'no_run', label);
  // The twin beside the others: the donor among them is still found.
  assert.equal(
    await reason(choose([donorRun({ event: 'pull_request', id: '4700' }), donorRun()])),
    'previous',
  );
});

test('two required runs at B are ambiguous; a run not completed green is no donor', async () => {
  assert.equal(await reason(choose([donorRun(), donorRun({ id: '4712' })])), 'ambiguous');
  assert.equal(await reason(choose([donorRun({ conclusion: 'failure' })])), 'not_succeeded');
  assert.equal(
    await reason(choose([donorRun({ status: 'in_progress', conclusion: null })])),
    'not_succeeded',
  );
});

test('the artifact of the latest attempt, listed for the run and head, readable', async () => {
  // Only an earlier attempt's artifact: the latest attempt (2) wrote none.
  assert.equal(await reason(choose([donorRun({ attempt: 2 })])), 'artifact_missing');
  assert.equal(
    await reason(choose([donorRun()], [artifact({ name: historyArtifactName(2) })])),
    'artifact_missing',
  );
  assert.equal(
    await reason(choose([donorRun()], [artifact({ expired: true })])),
    'artifact_expired',
  );
  // Duplicate latest-attempt artifacts are ambiguous, never missing.
  assert.equal(
    await reason(choose([donorRun()], [artifact({ id: '91' }), artifact({ id: '92' })])),
    'artifact_ambiguous',
  );
  // Binding checks (run/head) run before expired so misbound expired artifacts stay unreadable.
  const misboundRunApi: ActionsApi = {
    ...api([donorRun()], [], {}),
    runArtifacts: async () => [artifact({ run: '9999', expired: true })],
  };
  assert.equal(await reason(previousGroupOutput(misboundRunApi, rule)), 'artifact_unreadable');
  assert.equal(
    await reason(choose([donorRun()], [artifact({ head: 'a'.repeat(40), expired: true })])),
    'artifact_unreadable',
  );
  assert.equal(await reason(choose([donorRun()], [artifact()], {})), 'artifact_unreadable');
  assert.equal(
    await reason(choose([donorRun()], [artifact()], { '91': new Uint8Array([1, 2, 3]) })),
    'artifact_unreadable',
  );
});

test('the manifest agrees with the run object and this run’s source on every field', async () => {
  for (const [label, manifest] of [
    ['another run ID', { run: { id: '4712', attempt: 1 } }],
    ['another attempt', { run: { id: '4711', attempt: 2 } }],
    ['another group commit', { subject: { base: PARENT, group: 'f'.repeat(40) } }],
    ['another base', { subject: { base: 'a'.repeat(40), group: B } }],
    [
      'another workflow ref',
      { workflow: { ref: REF.replace('refs/heads/main', 'refs/heads/other'), sha: PARENT } },
    ],
    ['another workflow commit', { workflow: { ref: REF, sha: 'a'.repeat(40) } }],
    ['another repository', { repository: 'toy-owner/other-repo' }],
  ] as const)
    assert.equal(
      await reason(choose([donorRun()], [artifact()], { '91': archive(manifest) })),
      'manifest_mismatch',
      label,
    );
  // Under a pin to a commit the donor's workflow commit is that commit, not its base.
  const pinned: PreviousGroupRule = { ...rule, workflow: { ref: REF, sha: 'a'.repeat(40) } };
  assert.equal(
    await reason(choose([donorRun()], [artifact()], { '91': archive() }, pinned)),
    'manifest_mismatch',
  );
  assert.equal(
    await reason(
      choose(
        [donorRun()],
        [artifact()],
        { '91': archive({ workflow: { ref: REF, sha: 'a'.repeat(40) } }) },
        pinned,
      ),
    ),
    'previous',
  );
});

test('the donor runs the own required workflow of this run: another required workflow at the same path is none', async () => {
  const other = 'https://api.github.com/repos/toy-owner/toy-repo/actions/required_workflows/78';
  assert.equal(await reason(choose([donorRun({ workflowUrl: other })])), 'no_run');
  // Its twin: the same run with this run's own URL is the donor.
  assert.equal(await reason(choose([donorRun()])), 'previous');
  // A run that is not ruleset-required itself (its own URL a repository workflow's) has no donor.
  const shadowOwn = {
    ...rule,
    workflowUrl: 'https://api.github.com/repos/toy-owner/toy-repo/actions/workflows/12',
  };
  assert.equal(await reason(choose([donorRun()], undefined, undefined, shadowOwn)), 'no_run');
});

test('ownWorkflowUrl: the one merge_group run of this ID at the own group commit', async () => {
  const Q = 'f'.repeat(40);
  const url = 'https://api.github.com/repos/toy-owner/toy-repo/actions/required_workflows/77';
  const mine = donorRun({ id: '4712', head: Q, status: 'in_progress', conclusion: null });
  const lookup = (runs: readonly WorkflowRun[]) =>
    ownWorkflowUrl(api(runs, [], {}), { id: '4712', group: Q });
  assert.equal(await lookup([donorRun(), mine]), url);
  // Twins: no run of this ID at Q, a run of this ID of another repository, of another event.
  assert.equal(await lookup([donorRun()]), null);
  assert.equal(await lookup([{ ...mine, repository: 'toy-owner/other' }]), null);
  assert.equal(await lookup([{ ...mine, event: 'pull_request' }]), null);
  // A run without a workflow URL names none.
  assert.equal(await lookup([{ ...mine, workflowUrl: null }]), null);
});
