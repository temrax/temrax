// G writes a real history folder. The independent expectations are the two original entries,
// the tips we supply and the retention boundary. No checkout or candidate process is needed.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { chooseDonor, type ActionsApi } from '@temrax/ci-github-actions';
import type { QueueRunAnswer, QueueRunInput } from '@temrax/gate';
import { chooseBasis, readHistory } from '@temrax/verify';
import { writeZip } from '../../ci-github-actions/test/support/zip.ts';
import { builtEntry, historyArtifact, REPOSITORY } from '../../verify/test/support/history.ts';
import { makeHost } from './support/world.ts';

const now = '2026-12-12T12:00:00.000Z';
const parent = 'a'.repeat(40);
const base = 'b'.repeat(40);
const group = 'c'.repeat(40);
const tips = [{ ref: 'refs/temrax/contracts', commit: 'd'.repeat(40) }];
const workflow = '.github/workflows/queue-gate.yml';
const ref = REPOSITORY + '/' + workflow + '@refs/heads/main';
const required = 'https://api.github.com/repos/' + REPOSITORY + '/actions/required_workflows/77';

function archive(manifest: string, files: Map<string, Uint8Array>) {
  return writeZip([
    { name: 'manifest.json', bytes: Buffer.from(manifest) },
    ...[...files].map(([digest, bytes]) => ({ name: 'evidence/' + digest, bytes })),
  ]);
}

const archives = new Map<string, Uint8Array>();
const unexpected = (): never => {
  throw new Error('unexpected platform call');
};
function platform(path: string, workflowUrl: string): ActionsApi {
  return {
    repository: REPOSITORY,
    branchHead: unexpected,
    dispatchWorkflow: unexpected,
    workflowRuns: unexpected,
    queueRuns: async (head) => [
      {
        id: head === base ? '4711' : '4712',
        repository: REPOSITORY,
        path,
        workflowUrl,
        event: 'merge_group',
        head,
        branch: null,
        title: 'Group',
        attempt: 1,
        status: 'completed',
        conclusion: 'success',
      },
    ],
    runArtifacts: async (run) => [
      {
        id: run,
        name: 'temrax-history-1',
        size: archives.get(run)!.length,
        expired: false,
        run,
        head: run === '4711' ? base : group,
      },
    ],
    artifactArchive: async (id) => archives.get(id)!,
  };
}

// Only fresh instances of G and its donor lookup see the recorded answers.
export { collectPlanArtifacts, collectVerifyArtifacts } from '@temrax/ci-github-actions';
export { judgeServerVerify, QueueRunSeamRefusal, recordTipsOf } from '@temrax/gate';
export * from '@temrax/verify';
export const actionsApi = () => platform(workflow, required);
export function resolveCommit(_git: unknown, revision: string) {
  assert.equal(revision, base + '^1');
  return parent;
}
export function execFile(_git: string, args: string[], _options: unknown, done: () => void) {
  assert.equal(args[2], 'init');
  done();
}
export async function judgeQueueRun(input: QueueRunInput): Promise<QueueRunAnswer> {
  assert.equal(input.serverVerify, undefined);
  assert.deepEqual(await input.storeTips?.(tips), { outcome: 'grown' });
  return {
    outcome: 'void',
    repository: REPOSITORY,
    base,
    group,
    pullRequest: 7,
    head: group,
    tree: { group: null, merge: null },
    entry: { first: null, last: null },
    content: null,
    records: { tips, counts: {} },
    contract: null,
    decision: null,
    verify: null,
    reasons: [{ code: 'contract_unchosen', detail: {} }],
    judgements: 1,
  };
}

async function command(): Promise<typeof import('../src/gate-queue-run.ts').gateQueueRun> {
  const gate = new URL('../src/gate-queue-run.ts?history', import.meta.url).href;
  const plan = new URL('../src/gate-queue-plan.ts?history', import.meta.url).href;
  const hook = registerHooks({
    resolve(name, context, next) {
      const { parentURL } = context;
      if (parentURL === gate && name === './gate-queue-plan.ts')
        return { url: plan, shortCircuit: true };
      if (
        (parentURL === gate &&
          ['node:child_process', '@temrax/gate', '@temrax/ci-github-actions'].includes(name)) ||
        (parentURL === plan && name === '@temrax/verify')
      )
        return { url: import.meta.url, shortCircuit: true };
      return next(name, context);
    },
  });
  try {
    return (await import(gate)).gateQueueRun;
  } finally {
    hook.deregister();
  }
}

test('without P, G carries both live packages and the tips into the next required run', async (t) => {
  const world = makeHost(t, null);
  const gateQueueRun = await command();
  const { root } = world;
  const live = [
    builtEntry({ pack: 'TOY-1', head: '1'.repeat(40), finishedAt: '2026-09-13T12:00:00.000Z' }),
    builtEntry({ pack: 'TOY-2', head: '2'.repeat(40), finishedAt: '2026-12-11T12:00:00.000Z' }),
  ];
  const old = builtEntry({
    pack: 'TOY-1',
    head: '3'.repeat(40),
    finishedAt: '2026-09-13T11:59:59.999Z',
  });
  const previous = historyArtifact([...live, old], {
    manifest: { workflow: { ref, sha: parent }, subject: { base: parent, group: base } },
  });
  archives.set('4711', archive(previous.manifest, previous.files));
  const folder = join(root, 'history');
  const args = Object.entries({
    '--remote': root,
    '--repository-name': REPOSITORY,
    '--base': base,
    '--group': group,
    '--run': '4712',
    '--attempt': '1',
    '--enforcing': 'scripts/ci/',
    '--gh': join(root, 'gh'),
    '--git': join(root, 'git'),
    '--workflow-ref': ref,
    '--workflow-sha': base,
    '--pin-tag': 'pin-12',
    '--pin-commit': base,
    '--history-out': folder,
    '--out': join(root, 'out'),
  }).flat();
  const host = { ...world.host, now: () => new Date(now) };
  await assert.rejects(gateQueueRun([...args, '--part-digest', '1:' + 'a'.repeat(64)], host), {
    code: 'invalid_option',
  });
  await gateQueueRun(args, host);
  const evidence = join(folder, 'evidence');
  const files = new Map(readdirSync(evidence).map((id) => [id, readFileSync(join(evidence, id))]));
  const manifest = readFileSync(join(folder, 'manifest.json'), 'utf8');
  archives.set('4712', archive(manifest, files));
  const next = (path: string, workflowUrl: string) =>
    chooseDonor(platform(path, workflowUrl), {
      repository: REPOSITORY,
      base: group,
      baseParent: base,
      workflow: { ref: ref.replace(workflow, path), sha: group },
      workflowUrl,
    });
  const donor = await next(workflow, required);
  assert.equal(donor.outcome, 'donor');
  const history = readHistory(donor.content.manifest, donor.content.files);
  assert.deepEqual(
    history.index.entries,
    live.map((item) => item.entry),
  );
  assert.deepEqual(history.index.recordTips, tips);
  for (const pack of ['TOY-1', 'TOY-2'])
    assert.equal(chooseBasis(history, pack, now).case, 'found');

  // Match even the path and source. Only the required-workflow identity is missing.
  const shadow = '.github/workflows/queue-gate-shadow.yml';
  archives.set('4712', archive(manifest.replace(workflow, shadow), files));
  assert.deepEqual(await next(shadow, required.replace('required_workflows', 'workflows')), {
    outcome: 'none',
    reason: 'no_run',
  });
});
