import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { judgePreliminary } from '@temrax/gate';
import { mergeCommit } from '@temrax/vcs-github';
import { recordDigest, repositoryHead } from '@temrax/verify';
import { pairViews } from '../../src/gate-views.ts';
import { placesOf } from '../../src/places.ts';
import { orderDigest } from '../../src/qa-order.ts';
import { answer, setup } from './qa-world.ts';
import { dependency, source } from './review-content.ts';
import { NAME, PULL } from './review-platform.ts';
import { gitPath } from './world.ts';

export const neighbourPath = 'packages/b/src/neighbour.ts';

type QaScope = 'narrow' | 'protected' | 'repository';
export type QaWorld = Awaited<ReturnType<typeof setup>>;

export async function setupCaller(t: TestContext, policy: QaScope) {
  const w = await setup(t);
  const { local, row, commit, config } = w;
  const required = [{ role: 'code-review', paths: [source] }];
  if (policy === 'protected') required.push({ role: 'qa-check', paths: [dependency] });
  const paths = policy === 'repository' ? 'repository' : required.flatMap((r) => r.paths);
  local('switch', '-qc', 'upstream', row.base);
  for (const file of [source, dependency])
    mkdirSync(dirname(join(w.work, file)), { recursive: true });
  commit(source, 'export const x = 0;\n');
  commit(dependency, 'export function y() { return 1; }\n');
  commit(neighbourPath, 'export const neighbour = 1;\n');
  row.base = commit(
    'temrax.config.json',
    JSON.stringify({
      ...config,
      review: { ...config.review, required },
      qa: { required: [{ role: 'qa', paths }] },
    }),
  );
  local('switch', '-qC', 'feature', row.base);
  row.head = commit(source, "import { y } from '../../b/src/y.ts';\nexport const x = y();\n");
  const entry = local('ls-tree', row.head, '--', source);
  const check = () => {
    assert.equal(local('diff', '--name-only', `${row.base}...${row.head}`), source);
    assert.equal(local('ls-tree', row.head, '--', source), entry);
  };
  check();
  function move(file = dependency) {
    const before = row.base;
    local('switch', '-q', 'upstream');
    row.base = commit(file, local('show', `${before}:${file}`).replace('1', '2') + '\n');
    local('switch', '-q', 'feature');
    assert.equal(local('diff', '--name-only', before, row.base), file);
    assert.equal(local('merge-base', row.base, row.head), before);
    check();
  }
  function integrate() {
    local('merge', '--no-edit', 'upstream');
    row.head = local('rev-parse', 'HEAD');
    assert.equal(local('merge-base', row.base, row.head), row.base);
    check();
  }
  return { ...w, move, integrate };
}

export function providerJobs(w: QaWorld) {
  return w.stub
    .calls()
    .filter(
      ({ args, input }) =>
        !args.includes('auth') && !input.startsWith('This is a file-access check'),
    )
    .map(({ input }) => (input.includes('TITLE-MARK') ? 'qa' : 'review'));
}

export async function finishPlan(w: QaWorld, round = 1) {
  const base = w.local('merge-base', w.row.base, w.row.head);
  await w.finish();
  const stored = await w.store.list();
  assert.equal(stored.length, round);
  const plan = stored.find(({ record }) => record.binding.assignment.round === round);
  assert.ok(plan);
  const { digest, record } = plan;
  assert.equal(record.operation, 'qa');
  assert.equal(record.state, 'finished');
  assert.deepEqual(record.binding.assignment, { role: 'qa', round });
  assert.deepEqual([record.binding.base, record.binding.head], [base, base]);
  assert.equal(w.last().base, base);
  assert.deepEqual(w.last().results, [{ role: 'qa', state: 'finished', digest, plan: answer }]);
  assert.deepEqual(
    providerJobs(w),
    Array.from({ length: round }, () => 'qa'),
  );
  return digest;
}

export async function checkCredit(w: QaWorld, digest: string, stale: boolean, verdicts: string[]) {
  const { base, head } = w.row;
  const git = { repository: w.work, git: gitPath() };
  const merged = await mergeCommit(git, base, head);
  assert.ok('commit' in merged);
  assert.ok(w.host.github);
  const runner = w.host.github(process.execPath);
  const gate = await judgePreliminary({
    git,
    subject: { repository: NAME, pullRequest: PULL, base, head, merge: merged.commit },
    contract: recordDigest(repositoryHead()),
    green: null,
    verification: null,
    viewOf: pairViews(w.host, placesOf(w.world.home), git),
    qaOrder: (number) => orderDigest(runner, NAME, number, 'github.com'),
  });
  assert.equal(gate.status, 'judged');
  assert.deepEqual(gate.judgement.counted.results, stale ? [] : [digest]);
  assert.deepEqual(gate.judgement.counted.verdicts, verdicts);
  const reasons = stale
    ? [{ code: 'record_stale', role: 'qa', surface: null, record: digest }]
    : [];
  assert.deepEqual(
    gate.judgement.reasons.filter((r) => r.role === 'qa'),
    reasons,
  );
  const cli = await w.invoke('gate', '--preliminary', ...w.common);
  assert.deepEqual(
    cli.line.reasons.filter((r: { role: string }) => r.role === 'qa'),
    reasons,
  );
  assert.deepEqual(
    (await w.store.list()).map((entry) => entry.digest),
    [digest],
  );
}

export async function readStatus(w: QaWorld, stale: boolean) {
  const { exit, line } = await w.invoke('review', 'status', ...w.common, '--role', 'code-review');
  assert.equal(exit, 0, JSON.stringify(line));
  assert.deepEqual(line.qa, [{ role: 'qa', status: stale ? 'stale' : 'effective' }]);
  return line.plan;
}

export async function checkSurvivingCredit(
  t: TestContext,
  policy: 'narrow' | 'repository',
  file: string,
): Promise<void> {
  const w = await setupCaller(t, policy);
  const digest = await finishPlan(w);
  w.row.draft = false;
  await w.review('Check the caller.');
  const verdict: string = w.last().record.digest;
  const tip = w.local('rev-parse', 'refs/temrax/verdicts');
  const calls = providerJobs(w);
  w.move(file);
  for (const phase of ['pending', 'integrated']) {
    if (phase === 'integrated') w.integrate();
    assert.deepEqual(await readStatus(w, false), {
      status: 'current',
      round: 1,
      digest: verdict,
    });
    await checkCredit(w, digest, false, [verdict]);
    const { exit, line } = await w.invoke(
      'review',
      'run',
      ...w.common,
      '--role',
      'code-review',
      '--authors',
      w.world.file(
        'authors-' + phase + '.json',
        JSON.stringify({
          candidate: w.row.head,
          entries: [{ kind: 'author', family: 'gpt', model: 'gpt-example-1' }],
        }),
      ),
      '--prompt-file',
      w.world.file('prompt-' + phase + '.txt', 'Check the caller.'),
      '--result',
      join(w.world.root, `${phase}.json`),
      '--claude',
      w.stub.executable,
    );
    assert.equal(exit, 0, JSON.stringify(line));
    assert.deepEqual(
      [line.status, line.record.digest, line.report.status],
      ['current', verdict, 'repeated'],
    );
    assert.deepEqual(providerJobs(w), calls);
    assert.equal(w.local('rev-parse', 'refs/temrax/verdicts'), tip);
    assert.equal(w.local('ls-tree', '--name-only', tip), verdict);
  }
}
