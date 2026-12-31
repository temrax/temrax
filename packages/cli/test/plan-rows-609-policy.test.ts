import assert from 'node:assert/strict';
import { renameSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { qaResults, recordValidity } from '@temrax/gate';
import { mergeCommit } from '@temrax/vcs-github';
import {
  baseConfiguration,
  changedPaths,
  gitGovernanceStore,
  repositoryHead,
} from '@temrax/verify';
import { bothReviews, queueWorld } from '../../gate/test/support/queue-run-world.ts';
import { digestOf, profiles, roleResult, subject } from '../../gate/test/support/world.ts';
import { run } from '../src/cli.ts';
import { pairViews } from '../src/gate-views.ts';
import { jobSecurity, readView } from '../src/job-run.ts';
import { EXIT } from '../src/outcome.ts';
import { createPrivateFolder, placesOf } from '../src/places.ts';
import { storeQa } from '../src/qa.ts';
import { orderHash, templateBody } from './support/qa-order.ts';
import { author, decide, dependency, patch, review, source } from './support/review-content.ts';
import { CONFIG, NAME, PULL, git, onPlatform, type Platform } from './support/review-platform.ts';
import { gitPath } from './support/world.ts';

async function withoutGitObject(p: Platform, id: string, check: () => Promise<void>) {
  assert.match(id, /^[a-f0-9]{40}$/u);
  const file = join(p.world.repository, '.git', 'objects', id.slice(0, 2), id.slice(2));
  const held = join(p.world.root, 'held-object');
  renameSync(file, held);
  try {
    await check();
  } finally {
    renameSync(held, file);
  }
}

function policyLegacy(schemaVersion: 2 | 3, account: string) {
  test(`legacy v${schemaVersion} needs its original view and every direct import`, async (t) => {
    const { p, read } = await review(t);
    const recorded = p.verdicts()[0]!;
    assert.equal(recorded.schemaVersion, 4);
    const { toolRevision: _revision, contentKey: _key, ...old } = recorded;
    const store = gitGovernanceStore({ repository: p.world.repository, git: gitPath() }, 'verdict');
    const binding = { ...old.binding, assignment: { ...old.binding.assignment, round: 2 } };
    const legacy = { ...old, schemaVersion, team: { account }, binding };
    const { digest } = await store.add(legacy);
    assert.deepEqual((await store.list()).find((item) => item.digest === digest)?.record, legacy);

    p.head = read(...author, 'commit-tree', p.head + '^{tree}', '-p', p.tip, '-m', 'Replay');
    assert.notEqual(p.head, binding.head);
    assert.equal(read('diff', '--name-only', binding.head, p.head), '');
    assert.deepEqual((await decide(p)).inputs.verdicts, [digest]);

    p.tip = p.commitOn(p.tip, { [dependency]: 'export const y = 4;\n' });
    assert.equal(read('diff', '--name-only', binding.base, p.tip), dependency);
    const moved = await decide(p);
    assert.deepEqual(moved.inputs.verdicts, []);
    assert.ok(moved.reasons.some((r) => r.record === digest && r.code === 'record_stale'));

    p.tip = binding.base;
    await withoutGitObject(p, binding.head, async () => {
      const missing = await decide(p);
      assert.deepEqual(missing.inputs.verdicts, []);
      assert.ok(missing.reasons.some((r) => r.record === digest && r.code === 'validity_unknown'));
    });
    assert.deepEqual((await decide(p)).inputs.verdicts, [digest]);
  });
}

policyLegacy(2, 'example-developer');
policyLegacy(3, 'builder[bot]');

const policyFile = 'temrax.config.json';

function policyConfig(extra = '', caller = source) {
  const rule = (role: string, path: string) => ({
    role,
    paths: role === extra ? [path, 'z-unused.ts'] : [path],
  });
  return {
    ...CONFIG,
    schemaVersion: 8,
    models: [...CONFIG.models, profiles.opus],
    router: {
      ...CONFIG.router,
      assignments: [
        ...CONFIG.router.assignments,
        { role: 'other-review', profiles: ['sol'] },
        { role: 'qa', profiles: ['opus'] },
        { role: 'other-qa', profiles: ['opus'] },
      ],
    },
    review: {
      ...CONFIG.review,
      familyPolicy: [
        ...CONFIG.review.familyPolicy,
        { role: 'other-review', policy: 'other-family' },
      ],
      required: [rule('code-review', caller), rule('other-review', 'other-review.ts')],
    },
    qa: { required: [rule('qa', caller), rule('other-qa', 'other-qa.ts')] },
  };
}

async function policyWorld(t: TestContext, initial = policyConfig()) {
  const p = onPlatform(t, initial);
  const repo = { repository: p.world.repository, git: gitPath() };
  const read = (...args: string[]) => git(repo.repository, args);
  const places = placesOf(p.world.home);
  const order = JSON.stringify({ title: 'V9.9 TITLE-MARK', body: templateBody });
  const host: typeof p.host = {
    ...p.host,
    github: (gh) => ({
      run: async (args, input, limit) =>
        args[3] === `repos/${NAME}/pulls/${PULL}`
          ? { exit: 0, stdout: Buffer.from(order) }
          : p.host.github!(gh).run(args, input, limit),
    }),
  };
  const base = p.commitOn(p.world.base, {
    [source]: 'export const x = 0;\n',
    [dependency]: 'export const y = 1;\n',
  });
  p.tip = base;
  p.head = p.commitOn(base, patch);
  const approved = p.head;
  const entries = (head: string) => read('ls-tree', head, '--', source, dependency);
  const originalEntries = entries(approved);
  assert.equal(read('diff', '--name-only', base, approved), source);

  createPrivateFolder(places.state, host.platform, host.environment);
  const { config } = await baseConfiguration(repo, base);
  const view = await readView(
    host,
    places,
    { ...repo, base, candidate: base },
    jobSecurity(config, 'anthropic'),
    Date.now() + 60000,
    true,
  );
  assert.ok('view' in view);
  const original = roleResult({ repository: NAME, pullRequest: PULL, base, head: base });
  const body = 'finished\nPLAN-MARK\nCheck the negative example.';
  const plan = await storeQa(
    repo,
    {
      ...original,
      binding: {
        ...original.binding,
        request: orderHash,
        diff: digestOf(body),
        view: { sha256: view.view.sha256, paths: view.view.files.base.map((f) => f.path).sort() },
      },
    },
    body,
  );
  assert.equal(await run(p.args('run'), host), EXIT.passed, JSON.stringify(p.last()));
  assert.equal(p.last().status, 'written');
  assert.equal(p.api.requests, 1);
  assert.match(p.api.body, /PLAN-MARK/u);
  const calls = p.api.calls;
  const ref = 'refs/temrax/verdicts';
  const tip = read('rev-parse', ref);
  const digest = read('ls-tree', '--name-only', tip);
  const records = p.verdicts();
  assert.equal(records.length, 1);
  assert.equal(records[0]?.schemaVersion, 4);
  const gate = () => decide(p, { qaOrder: async () => orderHash });
  const check = async (status: 'effective' | 'stale' | 'unknown') => {
    const decision = await gate();
    assert.deepEqual(
      decision.required.assignments.map((a) => a.role),
      ['code-review', 'qa'],
    );
    assert.deepEqual(decision.inputs.verdicts, status === 'effective' ? [digest] : []);
    assert.deepEqual(decision.inputs.results, status === 'effective' ? [plan] : []);
    const reasons = { effective: [], stale: ['record_stale'], unknown: ['validity_unknown'] };
    for (const id of [digest, plan])
      assert.deepEqual(
        decision.reasons.filter((r) => r.record === id).map((r) => r.code),
        reasons[status],
      );
    const exit = status === 'unknown' ? EXIT.jobBlocked : EXIT.passed;
    assert.equal(await run(p.args('status'), host), exit, JSON.stringify(p.last()));
    assert.deepEqual(p.last().qa, [{ role: 'qa', status }]);
    assert.equal(p.api.calls, calls);
    assert.equal(p.api.requests, 1);
    assert.equal(read('rev-parse', ref), tip);
    assert.deepEqual(p.verdicts(), records);
    return p.last().plan;
  };
  const keep = async () => {
    assert.deepEqual(await check('effective'), { status: 'current', round: 1, digest });
    assert.equal(await run(p.args('run'), host), EXIT.passed);
    assert.equal(p.last().status, 'current');
    assert.equal(p.last().record.digest, digest);
    assert.equal(p.last().report.status, 'repeated');
    assert.equal(p.api.calls, calls);
    assert.equal(p.api.requests, 1);
    assert.equal(read('rev-parse', ref), tip);
    assert.deepEqual(p.verdicts(), records);
  };
  const integrate = async (next: ReturnType<typeof policyConfig>) => {
    p.tip = p.commitOn(base, { [policyFile]: JSON.stringify(next, null, 2) });
    assert.equal(read('diff', '--name-only', base, p.tip), policyFile);
    const merged = await mergeCommit(repo, p.tip, approved);
    assert.ok('commit' in merged);
    p.head = merged.commit;
    assert.equal(read('merge-base', p.tip, p.head), p.tip);
    assert.equal(read('diff', '--name-only', p.tip, p.head), source);
    assert.equal(entries(p.head), originalEntries);
  };
  assert.deepEqual(await check('effective'), { status: 'current', round: 1, digest });
  return { p, repo, places, base, read, check, keep, integrate, record: records[0]! };
}

for (const role of ['code-review', 'other-review', 'qa', 'other-qa']) {
  for (const action of ['add', 'remove']) {
    test(`${action} an unused ${role} path invalidates both decisions`, async (t) => {
      const w = await policyWorld(t, policyConfig(action === 'remove' ? role : ''));
      await w.integrate(policyConfig(action === 'add' ? role : ''));
      const next = await w.check('stale');
      assert.equal(next.status, 'review');
      assert.equal(next.round, 2);
    });
  }
}

test('candidate rules cannot remove either assignment from the base', async (t) => {
  const { p, read, keep } = await policyWorld(t);
  const approved = p.head;
  p.head = p.commitOn(approved, { [policyFile]: JSON.stringify(policyConfig('', dependency)) });
  assert.equal(read('diff', '--name-only', approved, p.head), policyFile);
  assert.equal(read('diff', '--name-only', p.tip, p.head), `${source}\n${policyFile}`);
  await keep();
});

test('both decisions need the historical policy and recover when its blob returns', async (t) => {
  const { p, repo, places, base, read, integrate, check, keep, record } = await policyWorld(t);
  const next = policyConfig();
  next.router.timeoutMs += 1000;
  await integrate(next);
  await keep();
  const subject = { base: p.tip, head: p.head };
  const { config } = await baseConfiguration(repo, p.tip);
  const views = pairViews(p.host, places, repo);
  const stored = await gitGovernanceStore(repo, 'role-result').list();
  const validity = async (expected: 'unknown' | 'effective') => {
    const result = await recordValidity(record, subject, {
      content: {
        config,
        contract: repositoryHead(),
        configAt: async (id) => (await baseConfiguration(repo, id)).config,
      },
      viewOf: (pair) => views(pair, config),
      changes: (from, to) => changedPaths(repo, from, to),
    });
    assert.equal(result.status, expected);
    const plans = await qaResults(repo, subject, config, orderHash, stored);
    assert.deepEqual(
      plans.map((item) => item.validity.status),
      [expected],
    );
  };
  const blob = read('rev-parse', `${base}:${policyFile}`);
  assert.notEqual(blob, read('rev-parse', `${p.tip}:${policyFile}`));
  await withoutGitObject(p, blob, async () => {
    await assert.rejects(baseConfiguration(repo, base));
    assert.equal(read('merge-base', base, p.head), base);
    const current = await views({ ...subject, provider: 'openai', operation: 'review' }, config);
    assert.equal(current.review?.candidate, p.head);
    await validity('unknown');
    assert.equal(await check('unknown'), null);
  });
  await validity('effective');
  await keep();
});

for (const path of ['src/b.ts', 'src/neighbour.ts']) {
  test(`queue checks both review digests after moving ${path}`, async (t) => {
    const world = await queueWorld(t, {
      delivery: { 'src/a.ts': "import {b} from './b.ts';\nexport const a=b;\n" },
      mainMove: { [path]: 'export const b = 2;\n' },
    });
    const originals = await bothReviews(world, { base: world.before });
    assert.equal(new Set(originals).size, 2);
    const { decision } = await world.run();
    assert.ok(decision);
    const stale = path === 'src/b.ts';
    assert.deepEqual(decision.record.inputs.verdicts, stale ? [] : originals);
    assert.deepEqual(
      decision.record.reasons
        .filter((r) => r.code === 'record_stale')
        .map((r) => r.record)
        .sort(),
      stale ? originals : [],
    );
  });
}
