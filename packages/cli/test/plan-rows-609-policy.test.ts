import assert from 'node:assert/strict';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { judgeDelivery, qaResults, recordValidity } from '@temrax/gate';
import { mergeCommit } from '@temrax/vcs-github';
import {
  baseConfiguration,
  changedPaths,
  gitGovernanceStore,
  repositoryHead,
} from '@temrax/verify';
import { bothReviews, queueWorld } from '../../gate/test/support/queue-run-world.ts';
import { gateRepository, type GateRepository } from '../../gate/test/support/repository.ts';
import {
  contractHead,
  contractInput,
  deliveryOf,
  digestOf,
  profiles,
  projectText,
  received,
  roleResult,
  standard,
  subject,
  type ConfigOptions,
} from '../../gate/test/support/world.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { run } from '../src/cli.ts';
import { pairViews } from '../src/gate-views.ts';
import { jobSecurity, readView } from '../src/job-run.ts';
import { EXIT } from '../src/outcome.ts';
import { createPrivateFolder, placesOf } from '../src/places.ts';
import { storeQa } from '../src/qa.ts';
import { orderHash, templateBody } from './support/qa-order.ts';
import { answer, setup } from './support/qa-world.ts';
import { author, decide, dependency, patch, review, source } from './support/review-content.ts';
import { CONFIG, NAME, PULL, git, onPlatform, type Platform } from './support/review-platform.ts';
import { gitPath } from './support/world.ts';
import {
  neighbourPath,
  type QaWorld,
  setupCaller,
  providerJobs,
  finishPlan,
  checkCredit,
  readStatus,
} from './support/plan-rows-609.ts';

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

type PlanStatus = 'effective' | 'stale' | 'unknown';

function checkQaPlan(repo: GateRepository, bound = repo.base) {
  const plan = received(roleResult({ base: bound, head: bound }));
  const { digest } = plan;
  return async (
    base: string,
    head: string,
    files: readonly string[],
    expected: PlanStatus,
    order = plan.record.binding.request,
  ) => {
    const changed = repo.run('diff', '--name-only', `${base}...${head}`).split('\n');
    assert.deepEqual(changed, files);
    const config = resolveConfig({ project: repo.run('show', `${base}:temrax.config.json`) });
    const results = await qaResults(repo.git, { base, head }, config, order, [plan]);
    assert.deepEqual(
      results.map((r) => [r.digest, r.validity.status]),
      [[digest, expected]],
    );
    const input = deliveryOf({
      subject: { ...subject, base, head, tree: repo.run('merge-tree', '--write-tree', base, head) },
      contract: contractInput(contractHead({ risks: [] })),
      changed,
      verdicts: [],
      results,
    });
    const gate = judgeDelivery(input, config);
    assert.deepEqual(gate.counted.results, expected === 'effective' ? [digest] : []);
    const code = expected === 'unknown' ? 'validity_unknown' : 'record_stale';
    assert.deepEqual(
      gate.reasons.filter((reason) => reason.role === 'qa'),
      expected === 'effective' ? [] : [{ code, role: 'qa', surface: null, record: digest }],
    );
  };
}

const qaCaller = "import { value } from '../../b/src/y.ts';\nexport const x = value();\n";
const helperBody = (n: number) => `export function value() { return ${n}; }\n`;

function directImport(t: TestContext, paths: string[] | 'repository', protect = false) {
  const repo = gateRepository(t, {
    config: {
      version: 8,
      required: [
        { role: 'review', paths: [source] },
        ...(protect ? [{ role: 'second-review', paths: [dependency] }] : []),
      ],
      extra: { qa: { required: [{ role: 'qa', paths }] } },
    },
    baseFiles: {
      [source]: 'export const x = 0;\n',
      [dependency]: helperBody(1),
      [neighbourPath]: helperBody(1),
    },
    delivery: { [source]: qaCaller },
  });
  const check = checkQaPlan(repo);
  const original = repo.run('ls-tree', repo.head, '--', source);
  const move = async (file: string, expected: PlanStatus) => {
    const base = repo.commitOn(repo.base, { [file]: helperBody(2) });
    assert.equal(repo.run('diff', '--name-only', repo.base, base), file);
    await check(base, repo.head, [source], expected);
    const merged = repo.mergeOf(base, repo.head);
    assert.equal(repo.run('merge-base', base, merged), base);
    assert.equal(repo.run('ls-tree', merged, '--', source), original);
    await check(base, merged, [source], expected);
    return { base, merged };
  };
  return { repo, check, move };
}

test('609/11,13: scoped QA keeps inherited imports but rejects authored overlap', async (t) => {
  const { repo, check, move } = directImport(t, [source]);
  await check(repo.base, repo.head, [source], 'effective');
  const edit = repo.commitOn(repo.head, { [source]: qaCaller.replace('value();', 'value() + 1;') });
  await check(repo.base, edit, [source], 'effective');
  const { base, merged } = await move(dependency, 'effective');
  const authored = repo.commitOn(merged, { [dependency]: helperBody(3) });
  assert.equal(repo.run('merge-base', base, authored), base);
  assert.equal(repo.run('show', `${authored}:${source}`), qaCaller.trim());
  await check(base, authored, [source, dependency], 'stale');
});

test('609/11: another required review role protects the aligned QA import', async (t) => {
  const { repo, check, move } = directImport(t, [source, dependency], true);
  await check(repo.base, repo.head, [source], 'effective');
  await move(dependency, 'stale');
});

test('609/15: repository QA keeps a reviewed caller’s unprotected import and neighbour', async (t) => {
  const { move } = directImport(t, 'repository');
  await move(dependency, 'effective');
  await move(neighbourPath, 'effective');
});

const qaRules = {
  version: 8,
  required: [{ role: 'review', paths: ['src/'] }],
  assignments: { ...standard.assignments, qa: ['opus', 'fable'] },
  extra: { qa: { required: [{ role: 'qa', paths: ['src/'] }] } },
} satisfies ConfigOptions;

test('609/14: QA binds the first profile, concept, order and judged file', async (t) => {
  const file = 'src/a.ts';
  const concept = '.temrax/test-concept.md';
  const body = 'export const a = 1;\n\n// implementation\n\nexport const b = 1;\n';
  const repo = gateRepository(t, {
    config: qaRules,
    baseFiles: { [file]: body, [concept]: 'Original\n' },
    delivery: { [file]: body.replace('b = 1', 'b = 2') },
  });
  const check = checkQaPlan(repo);
  await check(repo.base, repo.head, [file], 'effective');
  await check(repo.base, repo.head, [file], 'stale', '0'.repeat(64));
  await checkQaPlan(repo, 'f'.repeat(40))(repo.base, repo.head, [file], 'unknown');
  for (const [id, expected] of [
    ['opus', 'stale'],
    ['fable', 'effective'],
  ] as const) {
    const models = Object.values(profiles).map((p) => (p.id === id ? { ...p, effort: 'low' } : p));
    const project = projectText({ ...qaRules, extra: { ...qaRules.extra, models } });
    const base = repo.commitOn(repo.base, { 'temrax.config.json': project });
    await check(base, repo.mergeOf(base, repo.head), [file], expected);
  }
  for (const [path, text] of [
    [concept, 'Revised\n'],
    [file, body.replace('a = 1', 'a = 2')],
  ] as const) {
    const base = repo.commitOn(repo.base, { [path]: text });
    await check(base, repo.mergeOf(base, repo.head), [file], 'stale');
  }
});

test('609/14: uncertain references on either side fall back only inside the QA role', async (t) => {
  const ts = 'src/probe.ts';
  const py = 'src/probe.py';
  const inside = 'src/neighbour.ts';
  const outside = 'docs/note.md';
  const repo = gateRepository(t, {
    config: qaRules,
    baseFiles: {
      [ts]: '',
      [py]: '',
      [inside]: 'old',
      [outside]: 'old',
      'src/target.ts': helperBody(1),
      'src/target.py': 'value = 1\n',
    },
    delivery: {},
  });
  const { run } = repo;
  const put = (parent: string, file: string, bytes: string | Buffer, mode = '100644') => {
    writeFileSync(join(repo.git.repository, 'payload'), bytes);
    const blob = run('hash-object', '-w', 'payload');
    run('read-tree', parent);
    run('update-index', '--add', '--cacheinfo', mode, blob, file);
    return run('commit-tree', run('write-tree'), '-p', parent, '-m', file);
  };
  const anchor = put(repo.base, 'src/link.ts', 'target.ts', '120000');
  assert.match(run('ls-tree', anchor, '--', 'src/link.ts'), /^120000 blob /u);
  assert.equal(run('show', `${anchor}:src/link.ts`), 'target.ts');
  const cases: [string, string | Buffer, PlanStatus][] = [
    [ts, 'require(target);', 'stale'],
    [ts, "import 'unknown-package';", 'stale'],
    [py, 'bad import shop.price\n', 'stale'],
    [ts, "import './link.ts';", 'stale'],
    [ts, 'plain\0binary', 'stale'],
    [ts, Buffer.from([0xff, 0xfe, 0x61]), 'stale'],
    [ts, "import './target.ts';", 'effective'],
    [py, 'from .target import value\n', 'effective'],
  ];
  const candidatePlan = checkQaPlan(repo, anchor);
  const movedInside = put(anchor, inside, 'new');
  const movedOutside = put(anchor, outside, 'new');
  for (const [file, bytes, expected] of cases) {
    const variant = put(anchor, file, bytes);
    await candidatePlan(movedInside, variant, [file], expected);
    await candidatePlan(movedOutside, variant, [file], 'effective');
    const basePlan = checkQaPlan(repo, variant);
    const cleared = put(variant, file, '');
    await basePlan(put(variant, inside, 'new'), cleared, [file], expected);
    await basePlan(put(variant, outside, 'new'), cleared, [file], 'effective');
  }
});

for (const policy of ['narrow', 'protected'] as const) {
  const stale = policy === 'protected';
  test(`${policy} QA reaches the prompt and delivery`, compiledToyOptions(), async (t) => {
    const w = await setupCaller(t, policy);
    const digest = await finishPlan(w);
    w.row.draft = false;
    w.move();
    await checkCredit(w, digest, stale, []);
    w.integrate();
    await readStatus(w, stale);
    const prompt = await w.review('Check the caller.');
    const missing = 'No current QA plan.';
    assert.equal(prompt.split(answer).length - 1, stale ? 0 : 1);
    assert.equal(prompt.split(missing).length - 1, stale ? 1 : 0);
    assert.equal(prompt.includes('PLAN-MARK'), !stale);
    await checkCredit(w, digest, stale, [w.last().record.digest]);
    const { exit, line } = await w.invoke('deliver');
    assert.equal(exit, stale ? EXIT.domainBlocked : EXIT.passed, JSON.stringify(line));
    assert.equal(line.outcome, stale ? 'blocked' : 'merged');
    assert.deepEqual(
      line.decision.reasons,
      stale ? [{ code: 'record_stale', role: 'qa', surface: null, record: digest }] : [],
    );
    assert.deepEqual(
      w.service.advances().map(({ variables }) => [variables.base, variables.head]),
      stale ? [] : [[w.row.base, w.row.head]],
    );
    assert.deepEqual(providerJobs(w), ['qa', 'review']);
  });
}

test('uncovered helper movement permits planning at the fork', compiledToyOptions(), async (t) => {
  const w = await setupCaller(t, 'narrow');
  w.move();
  await finishPlan(w);
});

async function checkRefusal(w: QaWorld) {
  const before = await w.store.list();
  const calls = providerJobs(w);
  const { exit, line } = await w.invoke('qa');
  assert.equal(exit, 3);
  assert.equal(line.refusal, 'base_moved_in_view');
  assert.equal(
    line.message,
    'The base branch changed a QA input since the merge base; merge it first.',
  );
  assert.deepEqual(providerJobs(w), calls);
  assert.deepEqual(await w.store.list(), before);
}

test(
  'protected helper movement refuses planning until integration',
  compiledToyOptions(),
  async (t) => {
    const w = await setupCaller(t, 'protected');
    w.move();
    await checkRefusal(w);
    assert.deepEqual(w.stub.calls(), []);
    assert.deepEqual(await w.store.list(), []);
    w.integrate();
    await finishPlan(w);
  },
);

test('empty draft refusal preserves the outside-move plan', compiledToyOptions(), async (t) => {
  const w = await setup(t);
  w.local('switch', '-qC', 'feature', w.row.base);
  w.local('commit', '--allow-empty', '-qm', 'Empty draft');
  w.row.head = w.local('rev-parse', 'HEAD');
  w.local('switch', '-qc', 'upstream', w.row.base);
  w.row.base = w.commit('docs/note.md', 'Outside');
  w.local('switch', '-q', 'feature');
  await finishPlan(w);
  w.local('switch', '-q', 'upstream');
  w.row.base = w.commit('src/a.ts', 'Inside');
  w.local('switch', '-q', 'feature');
  await checkRefusal(w);
  w.local('merge', '--no-edit', 'upstream');
  w.row.head = w.local('rev-parse', 'HEAD');
  await finishPlan(w, 2);
});
