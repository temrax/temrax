// P, V and G across two queue groups: current-plan binding and history snapshots.
import assert from 'node:assert/strict';
import { cpSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { parseCiRecord } from '@temrax/schema/ci';
import { parseRecordTips } from '@temrax/schema/governance';
import { parseVerifyRecord } from '@temrax/schema/verify';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { writeZip } from '../../ci-github-actions/test/support/zip.ts';
import { entry, queueAnswer, queuePlatform } from '../../vcs-github/test/support/queue-world.ts';
import { ok } from '../../vcs-github/test/support/world.ts';
import {
  cloneAt,
  commitOnto,
  git,
  groupCommit,
  groupCommitOn,
  planLine,
  REPOSITORY,
  WORKFLOW_REF,
} from './support/gate-queue-plan.ts';
import { queueWorld } from './support/queue-world.ts';
import { gitPath } from './support/world.ts';

test('P and V use only the current plan and G keeps one snapshot across two groups', async (t) => {
  const world = queueWorld(t);
  const head = world.candidate;
  const { group } = groupCommit(world, head);
  git(world, 'update-ref', 'refs/heads/toy-group', group);
  // P.
  const planFolder = join(world.root, 'plan');
  assert.equal(await run(planLine(world, head, group, planFolder), world.host), EXIT.passed);
  const planDigest = world.line().manifest as string;
  // V, in a throwaway clone at the group commit.
  const checkout = join(world.root, 'v');
  cloneAt(world, checkout, group);
  const elsewhere = join(world.root, 'v-elsewhere');
  cpSync(checkout, elsewhere, { recursive: true });
  // Put a genuine host run at the same commit with the same repository contract
  // in this very checkout. The server must still produce its own dispatches.
  assert.equal(
    await run(
      ['verify', 'run', '--repository', checkout, '--git', gitPath(), '--base', world.base],
      world.host,
    ),
    EXIT.passed,
    JSON.stringify(world.line()),
  );
  const hostGreen = world.line().green;
  assert.match(hostGreen, /^[a-f0-9]{64}$/u);
  const vOut = join(world.root, 'v-artifact');
  const vRun = (repository: string, plan: string, out: string) => [
    'verify',
    'queue-run',
    '--repository',
    repository,
    '--plan',
    plan,
    '--out',
    out,
    '--attempt',
    '1',
    '--git',
    gitPath(),
  ];
  // Twins before the run: a checkout that is not the group commit; a plan record not under its digest.
  assert.equal(
    await run(vRun(world.repository, planFolder, join(world.root, 'v-wrong')), world.host),
    EXIT.refused,
  );
  assert.equal(world.line().refusal, 'checkout_mismatch');
  const tampered = join(world.root, 'plan-tampered');
  cpSync(planFolder, tampered, { recursive: true });
  const someRecord = readdirSync(join(tampered, 'evidence'))[0]!;
  writeFileSync(join(tampered, 'evidence', someRecord), '{}');
  assert.equal(
    await run(vRun(checkout, tampered, join(world.root, 'v-tampered')), world.host),
    EXIT.refused,
  );
  assert.equal(world.line().refusal, 'plan_unreadable');
  assert.equal(
    await run(vRun(checkout, planFolder, vOut), world.host),
    EXIT.passed,
    JSON.stringify(world.line()),
  );
  assert.equal(world.line().outcome, 'ran');
  const green = world.line().green as string;
  assert.notEqual(green, hostGreen);
  const ownGreen = parseVerifyRecord(
    readFileSync(join(vOut, 'evidence', green), 'utf8'),
    'green-record',
  );
  const prior = parseVerifyRecord(
    readFileSync(join(world.state, 'evidence', hostGreen.slice(0, 2), hostGreen), 'utf8'),
    'green-record',
  );
  assert.equal(prior.binding.tree, ownGreen.binding.tree);
  assert.equal(prior.binding.contract, ownGreen.binding.contract);
  assert.notEqual(prior.run, ownGreen.run);
  assert.ok(ownGreen.steps.length > 0);
  assert.deepEqual(
    ownGreen.steps.map((s) => s.step),
    prior.steps.map((s) => s.step),
  );
  for (const step of ownGreen.steps) {
    const record = parseVerifyRecord(
      readFileSync(join(vOut, 'evidence', step.record), 'utf8'),
      'step-record',
    );
    assert.equal(record.origin, 'fresh');
    assert.equal(record.run, ownGreen.run);
  }
  // Its twin: V in another environment than the one P's binding names. The server binds its own
  // profile, one for P and V: V's run checks it before any dispatch, blocks, and its manifest
  // names no green record.
  const otherHost: Host = {
    ...world.host,
    environment: {
      ...world.host.environment,
      ...(world.host.platform === 'win32' ? { OS: 'Toy_Other' } : { LANG: 'toy-other' }),
    },
  };
  const elsewhereOut = join(world.root, 'v-elsewhere-artifact');
  assert.equal(
    await run(vRun(elsewhere, planFolder, elsewhereOut), otherHost),
    EXIT.domainBlocked,
    JSON.stringify(world.line()),
  );
  assert.equal(world.line().outcome, 'failed');
  assert.equal(
    parseCiRecord(readFileSync(join(elsewhereOut, 'manifest.json'), 'utf8'), 'ci-verify-run').green,
    null,
  );
  // G, through the queue-run command: the toy repository is the remote; GitHub answers the queue
  // read and the run's artifact list with recorded answers, P's and V's folders as their archives.
  git(world, 'update-ref', `refs/heads/gh-readonly-queue/main/pr-7-${world.base}`, group);
  const zipOf = (folder: string) =>
    writeZip([
      { name: 'manifest.json', bytes: new Uint8Array(readFileSync(join(folder, 'manifest.json'))) },
      ...readdirSync(join(folder, 'evidence')).map((name) => ({
        name: `evidence/${name}`,
        bytes: new Uint8Array(readFileSync(join(folder, 'evidence', name))),
      })),
    ]);
  const archives: Record<string, Uint8Array> = { '11': zipOf(planFolder), '12': zipOf(vOut) };
  const listed = (name: string, id: string) => ({
    id: Number(id),
    name,
    size_in_bytes: archives[id]!.length,
    expired: false,
    workflow_run: { id: 4711, head_sha: group },
  });
  const listing = JSON.stringify({
    total_count: 2,
    artifacts: [listed('temrax-plan-1', '11'), listed('temrax-verify-1', '12')],
  });
  const queue = queuePlatform(() =>
    ok(
      queueAnswer(
        [
          entry({
            group: { commit: group, parents: [world.base] },
            base: world.base,
            pull: { number: 7, head },
          }),
        ],
        world.base,
      ),
    ),
  );
  const requests: string[] = [];
  const host: Host = {
    ...world.host,
    github: () => ({
      run: async (args, input, limit) => {
        const path = args.at(-1)!;
        if (path.endsWith('/actions/runs/4711/artifacts?per_page=100')) {
          requests.push('list');
          return { exit: 0, stdout: new TextEncoder().encode(listing) };
        }
        const zip = /\/actions\/artifacts\/([0-9]+)\/zip$/u.exec(path);
        if (zip !== null) {
          requests.push(`archive ${zip[1]}`);
          return { exit: 0, stdout: archives[zip[1]!]! };
        }
        return queue.runner.run(args, input, limit);
      },
    }),
  };
  const gLine = (digest: string, out: string, history = out + '-history') => [
    'gate',
    'queue-run',
    '--remote',
    world.repository,
    '--repository-name',
    REPOSITORY,
    '--base',
    world.base,
    '--group',
    group,
    '--run',
    '4711',
    '--attempt',
    '1',
    '--out',
    out,
    '--gh',
    join(world.root, 'gh-stand-in'),
    '--git',
    gitPath(),
    '--enforcing',
    'scripts/ci/',
    '--plan-digest',
    digest,
    '--workflow-ref',
    WORKFLOW_REF,
    '--workflow-sha',
    world.base,
    '--pin-tag',
    'pin-12',
    '--pin-commit',
    world.base,
    '--history-out',
    history,
  ];
  // The toy project's configuration is of version 4, so the gate's records check stops the run
  // before a decision (`configuration_unsupported`); G's judgement of V comes first and is
  // reported. How the decision counts it is the gate's queue run test (stage 1b).
  await run(gLine(planDigest, join(world.root, 'g')), host);
  const judged = world.line();
  assert.deepEqual(judged.verify, { status: 'verified', green }, JSON.stringify(judged));
  assert.deepEqual(requests, ['list', 'archive 11', 'list', 'archive 12']);
  // Its twin: a plan digest that is not P's binds no V.
  await run(gLine('f'.repeat(64), join(world.root, 'g-twin')), host);
  assert.deepEqual(world.line().verify, { status: 'refused', code: 'plan_missing' });
  // The artifact holds just the tips G observed.
  const firstHistory = join(world.root, 'g-history');
  const firstManifest = parseCiRecord(
    readFileSync(join(firstHistory, 'manifest.json'), 'utf8'),
    'ci-history-run',
  );
  assert.deepEqual(firstManifest.run, { id: '4711', attempt: 1 });
  assert.deepEqual(firstManifest.subject, { base: world.base, group });
  const firstTips = parseRecordTips(
    readFileSync(join(firstHistory, 'evidence', firstManifest.index), 'utf8'),
  );
  assert.equal(firstTips.repository, REPOSITORY);
  assert.deepEqual(firstManifest.records, [firstManifest.index]);
  assert.deepEqual(readdirSync(join(firstHistory, 'evidence')).sort(), firstManifest.records);

  // Run 2, after run 1 landed: its base is Q1, and the next pull request's head H2 changes a note
  // on it. Only G needs the previous snapshot.
  const base2 = group;
  const head2 = commitOnto(world, base2, { 'notes.md': 'A note.\n' });
  const { group: group2 } = groupCommitOn(world, base2, head2);
  git(world, 'update-ref', 'refs/heads/toy-head-two', head2);
  git(world, 'update-ref', 'refs/heads/toy-group-two', group2);
  archives['13'] = zipOf(firstHistory);
  const runObject = (id: number, headSha: string) => ({
    id,
    repository: { full_name: REPOSITORY },
    path: '.github/workflows/queue-gate.yml',
    event: 'merge_group',
    head_sha: headSha,
    head_branch: `gh-readonly-queue/main/pr-7-${world.base}`,
    display_title: 'Toy group',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    workflow_url: `https://api.github.com/repos/${REPOSITORY}/actions/required_workflows/77`,
  });
  const listedFor = (name: string, id: string, runId: number, headSha: string) => ({
    id: Number(id),
    name,
    size_in_bytes: archives[id]!.length,
    expired: false,
    workflow_run: { id: runId, head_sha: headSha },
  });
  const plan2Folder = join(world.root, 'plan2');
  const v2Out = join(world.root, 'v2-artifact');
  const checkout2 = join(world.root, 'v2');
  const queue2 = queuePlatform(() =>
    ok(
      queueAnswer(
        [
          entry({
            group: { commit: group2, parents: [base2] },
            base: base2,
            pull: { number: 7, head: head2 },
          }),
        ],
        base2,
      ),
    ),
  );
  const host2: Host = {
    ...world.host,
    github: () => ({
      run: async (args, input, limit) => {
        const path = args.at(-1)!;
        const json = (value: unknown) => ({
          exit: 0,
          stdout: new TextEncoder().encode(JSON.stringify(value)),
        });
        if (path.endsWith(`/actions/runs?event=merge_group&head_sha=${base2}&per_page=100`))
          return json({ total_count: 1, workflow_runs: [runObject(4711, base2)] });
        // Both runs use the same required workflow.
        if (path.endsWith(`/actions/runs?event=merge_group&head_sha=${group2}&per_page=100`))
          return json({
            total_count: 1,
            workflow_runs: [
              { ...runObject(4712, group2), status: 'in_progress', conclusion: null },
            ],
          });
        if (path.endsWith('/actions/runs/4711/artifacts?per_page=100'))
          return json({
            total_count: 3,
            artifacts: [
              listedFor('temrax-plan-1', '11', 4711, base2),
              listedFor('temrax-verify-1', '12', 4711, base2),
              listedFor('temrax-history-1', '13', 4711, base2),
            ],
          });
        if (path.endsWith('/actions/runs/4712/artifacts?per_page=100'))
          return json({
            total_count: 2,
            artifacts: [
              listedFor('temrax-plan-1', '21', 4712, group2),
              listedFor('temrax-verify-1', '22', 4712, group2),
            ],
          });
        const zip = /\/actions\/artifacts\/([0-9]+)\/zip$/u.exec(path);
        if (zip !== null) return { exit: 0, stdout: archives[zip[1]!]! };
        return queue2.runner.run(args, input, limit);
      },
    }),
  };
  const p2 = planLine(world, head2, group2, plan2Folder);
  p2[p2.indexOf('--base') + 1] = base2;
  p2[p2.indexOf('--run-id') + 1] = '4712';
  p2[p2.indexOf('--workflow-sha') + 1] = base2;
  p2.push('--gh', join(world.root, 'gh-stand-in'));
  assert.equal(await run(p2, host2), EXIT.passed, JSON.stringify(world.line()));
  const planned2 = world.line();
  assert.equal(planned2.path, 'correspondence');
  assert.equal('history' in planned2, false);
  const carriedKinds = readdirSync(join(plan2Folder, 'evidence'))
    .map((name) => JSON.parse(readFileSync(join(plan2Folder, 'evidence', name), 'utf8')).kind)
    .sort();
  for (const kind of [
    'history-index',
    'record-tips',
    'green-record',
    'step-record',
    'dispatch',
    'ci-history-run',
  ])
    assert.ok(!carriedKinds.includes(kind), kind);
  cloneAt(world, checkout2, group2);
  assert.equal(
    await run(vRun(checkout2, plan2Folder, v2Out), world.host),
    EXIT.passed,
    JSON.stringify(world.line()),
  );
  const green2 = world.line().green as string;
  archives['21'] = zipOf(plan2Folder);
  archives['22'] = zipOf(v2Out);
  const g2 = gLine(planned2.manifest as string, join(world.root, 'g2'));
  g2[g2.indexOf('--base') + 1] = base2;
  g2[g2.indexOf('--group') + 1] = group2;
  g2[g2.indexOf('--run') + 1] = '4712';
  g2[g2.indexOf('--workflow-sha') + 1] = base2;
  await run(g2, host2);
  assert.deepEqual(world.line().verify, { status: 'verified', green: green2 });
  const secondManifest = parseCiRecord(
    readFileSync(join(world.root, 'g2-history', 'manifest.json'), 'utf8'),
    'ci-history-run',
  );
  const secondTips = parseRecordTips(
    readFileSync(join(world.root, 'g2-history', 'evidence', secondManifest.index), 'utf8'),
  );
  assert.equal(secondTips.repository, REPOSITORY);
  assert.deepEqual(secondManifest.records, [secondManifest.index]);
});
