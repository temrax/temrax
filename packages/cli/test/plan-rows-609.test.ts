import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { recordValidity, reviewContent } from '@temrax/gate';
import { contentKey } from '@temrax/review';
import { buildView } from '@temrax/router';
import { governanceRecordDigest } from '@temrax/schema/governance';
import { mergeCommit } from '@temrax/vcs-github';
import { baseConfiguration, repositoryHead, storeContract } from '@temrax/verify';
import { configOf, contractHead, verdict } from '../../gate/test/support/world.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { run } from '../src/cli.ts';
import { readJobView } from '../src/job-run.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { decide, dependency, patch, review, source } from './support/review-content.ts';
import { CONFIG, git, onPlatform, type Platform } from './support/review-platform.ts';
import { RELEASE, gitPath } from './support/world.ts';

for (const target of ['lib', 'lib-old']) {
  test(`an excluded directory import of ${target} binds only its own protected index`, async () => {
    const objects = memoryObjects();
    const file = 'src/x.ts';
    const input = (body: string) => {
      const files = { 'lib/index.ts': body, 'lib-old/index.ts': 'unchanged' };
      return buildView({
        objects,
        base: objects.commit({ ...files, [file]: 'old' }),
        candidate: objects.commit({ ...files, [file]: `import '../${target}';` }),
        security: { exclude: ['lib', 'lib-old'], secretPatterns: [] },
      });
    };
    const before = await input('before');
    const after = await input('after');
    const role = 'review';
    const config = configOf({ version: 8, required: [{ role, paths: ['LIB/index.ts', file] }] });
    const contract = contractHead();
    const stored = verdict({ role, base: before.base, head: before.candidate });
    const key = contentKey(reviewContent(before, config, role, contract), stored.profile.used);
    const result = await recordValidity(
      { ...stored, schemaVersion: 4, team: null, toolRevision: '1.0.0', contentKey: key },
      { base: after.base, head: after.candidate },
      {
        content: { config, contract, configAt: async () => config },
        viewOf: async ({ base }) => {
          const review = base === before.base ? before : after;
          return { sha256: review.sha256, paths: [], review };
        },
        changes: async () => assert.fail('unexpected pair fallback'),
      },
    );
    assert.deepEqual(
      [key.imports.map((unit) => unit.path), result.status],
      [[target + '/'], target === 'lib' ? 'stale' : 'effective'],
    );
  });
}

const primaryRole = 'code-review';
const otherRole = 'second-review';
const protectedHelper = 'packages/b/src/z.ts';
const otherSource = 'packages/c/src/w.ts';
const upstreamEdit = { [dependency]: 'export const y = 4;\n' };
const reviewGit = (p: Platform) => ({ repository: p.world.repository, git: gitPath() });

async function callReview(
  p: Platform,
  action: 'status' | 'run',
  role = primaryRole,
  extra: string[] = [],
) {
  const args = p.args(action, extra);
  args[args.indexOf('--role') + 1] = role;
  assert.equal(await run(args, p.host), EXIT.passed, JSON.stringify(p.last()));
  assert.equal(p.last().role, role);
  return p.last();
}

async function mergeReview(p: Platform) {
  const merged = await mergeCommit(reviewGit(p), p.tip, p.head);
  assert.ok('commit' in merged);
  return merged;
}

async function watchApproval(p: Platform, paths = [source], roles = [primaryRole]) {
  const read = (...args: string[]) => git(p.world.repository, args);
  const entry = () => read('ls-tree', p.head, '--', source);
  const original = entry();
  assert.match(original, /^100644 blob [a-f0-9]+\t/u);
  const pr = (expected = paths) => {
    assert.equal(
      read('diff', '--name-only', p.tip + '...' + p.head),
      [...expected].sort().join('\n'),
    );
    assert.equal(entry(), original);
  };
  pr();
  const records = p.verdicts();
  const ref = read('rev-parse', 'refs/temrax/verdicts');
  const calls = p.api.calls;
  const record = (role = primaryRole) => {
    const found = records.find((v) => v.binding.assignment.role === role);
    assert.ok(found && found.schemaVersion === 4);
    assert.equal(found.binding.assignment.round, 1);
    return found;
  };
  const digest = (role = primaryRole) => governanceRecordDigest(record(role));
  const unchanged = () => {
    assert.equal(p.api.requests, roles.length);
    assert.equal(p.api.calls, calls);
    assert.equal(records.length, roles.length);
    assert.deepEqual(p.verdicts(), records);
    assert.equal(read('rev-parse', 'refs/temrax/verdicts'), ref);
  };
  const fields: { contract?: string } = {};
  const extra: string[] = [];
  const order = async (head: ReturnType<typeof repositoryHead>) => {
    fields.contract = await storeContract(
      { ...reviewGit(p), ref: 'refs/temrax/contracts' },
      head,
      [],
    );
    extra.push('--contract', p.world.file('changed-order.json', JSON.stringify(head)));
  };
  const gate = async (expected: string[]) => {
    const decision = await decide(p, fields);
    assert.deepEqual(
      decision.required.assignments,
      roles.map((role) => ({ role, paths: true, tags: [] })),
    );
    assert.deepEqual(
      decision.inputs.verdicts,
      [...expected].sort(),
      JSON.stringify(decision.reasons),
    );
    unchanged();
    return decision;
  };
  await gate(roles.map((role) => digest(role)));
  const keep = async () => {
    const status = await callReview(p, 'status', primaryRole, extra);
    assert.deepEqual(status.plan, { status: 'current', round: 1, digest: digest() });
    unchanged();
    const merged = await mergeReview(p);
    const decision = await gate([digest()]);
    assert.equal(decision.subject.tree, merged.tree);
    const again = await callReview(p, 'run', primaryRole, extra);
    assert.equal(again.status, 'current');
    assert.equal(again.record.digest, digest());
    assert.deepEqual(again.report, { status: 'repeated' });
    unchanged();
    return merged.commit;
  };
  const stale = async (path: string, role = primaryRole, counted: string[] = []) => {
    const decision = await gate(counted);
    assert.ok(
      decision.reasons.some(
        (r) => r.code === 'record_stale' && r.record === digest(role) && r.role === role,
      ),
    );
    const { plan } = await callReview(p, 'status', role, extra);
    assert.deepEqual([plan.status, plan.round, plan.delta], ['review', 2, [path]]);
    unchanged();
  };
  const integrate = async (files: Record<string, string>) => {
    const base = p.tip;
    p.tip = p.commitOn(base, files);
    assert.equal(read('diff', '--name-only', base, p.tip), Object.keys(files).sort().join('\n'));
    p.head = (await mergeReview(p)).commit;
    assert.equal(read('merge-base', p.tip, p.head), p.tip);
    pr();
  };
  return { pr, record, digest, order, keep, stale, integrate };
}

test('609/01–02: inherited Y keeps both readings, an authored edit ends credit', async (t) => {
  const { p, read } = await review(t);
  const w = await watchApproval(p);
  const v = w.record();
  const { config } = await baseConfiguration(reviewGit(p), p.tip);
  const job = await readJobView(
    p.host,
    placesOf(p.world.home),
    { ...reviewGit(p), base: p.tip, candidate: p.head },
    config,
    Date.now() + 60000,
    v.profile.used.provider,
  );
  assert.ok('view' in job);
  assert.equal(job.view.sha256, v.binding.view.sha256);
  assert.ok(v.binding.view.paths.includes(dependency));
  const side = (name: 'base' | 'candidate', commit: string) => {
    const [mode, , id] = read('ls-tree', commit, '--', dependency).split(/[ \t]/u);
    assert.ok(mode && id);
    const file = job.view.files[name].find((f) => f.path === dependency);
    assert.ok(file);
    assert.deepEqual([file.mode, file.id, file.text], [mode, id, 'export const y = 1;\n']);
    return createHash('sha256')
      .update(JSON.stringify([dependency, mode, id]))
      .digest('hex');
  };
  assert.deepEqual(v.contentKey.imports, [
    { path: dependency, base: side('base', p.tip), candidate: side('candidate', p.head) },
  ]);
  const base = p.tip;
  p.tip = p.commitOn(base, upstreamEdit);
  assert.equal(read('diff', '--name-only', base, p.tip), dependency);
  assert.equal(read('merge-base', p.tip, p.head), base);
  w.pr();
  p.head = await w.keep();
  assert.equal(read('merge-base', p.tip, p.head), p.tip);
  w.pr();
  await w.keep();
  p.head = p.commitOn(p.head, { [dependency]: 'export const y = 5;\n' });
  w.pr([source, dependency]);
  await w.stale(dependency);
});

test('609/02: replay retains authored Y, restoring the base entry removes credit', async (t) => {
  const { p, read, rebase } = await review(t, [source], { [dependency]: 'export const y = 3;\n' });
  const w = await watchApproval(p, [source, dependency]);
  const head = p.head;
  p.tip = p.commitOn(p.tip, { 'docs/replay.md': 'unrelated\n' });
  rebase();
  assert.notEqual(p.head, head);
  assert.equal(read('ls-tree', p.head, '--', dependency), read('ls-tree', head, '--', dependency));
  w.pr();
  await w.keep();
  p.head = p.commitOn(p.head, { [dependency]: 'export const y = 1;\n' });
  w.pr([source]);
  await w.stale(dependency);
});

test('609/02: a fresh push of Y alone requires round two', async (t) => {
  const { p } = await review(t);
  const w = await watchApproval(p);
  p.head = p.commitOn(p.head, upstreamEdit);
  w.pr([source, dependency]);
  await w.stale(dependency);
});

async function scopedReview(
  t: TestContext,
  paths: string[] | 'repository',
  other: string[],
  edits: Record<string, string> = patch,
) {
  const required = [
    { role: primaryRole, paths },
    ...other.map((path) => ({ role: otherRole, paths: [path] })),
  ];
  const assignments = [...CONFIG.router.assignments, { role: otherRole, profiles: ['sol'] }];
  const familyPolicy = [...CONFIG.review.familyPolicy, { role: otherRole, policy: 'other-family' }];
  const second = { role: otherRole, tags: ['security'] };
  assert.deepEqual(repositoryHead().risks, []);
  const p = onPlatform(t, {
    ...CONFIG,
    router: { ...CONFIG.router, assignments },
    review: { ...CONFIG.review, required, familyPolicy, second },
  });
  p.tip = p.commitOn(p.world.base, {
    [source]: 'export const x = 0;\n',
    [dependency]: 'export const y = 1;\n',
    [protectedHelper]: 'export const z = 1;\n',
    [otherSource]: 'export const w = 0;\n',
  });
  p.head = p.commitOn(p.tip, edits);
  assert.equal((await callReview(p, 'run')).status, 'written');
  return p;
}

const protectionCases: [string, string[] | 'repository', string[]][] = [
  ['exact', [source, dependency], []],
  ['directory', [source, 'packages/b/src/'], []],
  ['folded directory', ['PACKAGES/B/SRC/', source], []],
  ['second role without a PR edit', [source], [dependency]],
  ['repository', 'repository', []],
];
for (const [name, paths, other] of protectionCases)
  test('609/03: Y is protected by ' + name, async (t) => {
    const p = await scopedReview(t, paths, other);
    const w = await watchApproval(p);
    await w.integrate(upstreamEdit);
    await w.stale(dependency);
  });

test('a covered import refreshes the approval before integration', async (t) => {
  const p = await scopedReview(t, ['PACKAGES/B/SRC/', source], []);
  const w = await watchApproval(p);
  const original = p.tip;
  p.tip = p.commitOn(original, upstreamEdit);
  assert.equal(git(p.world.repository, ['merge-base', p.tip, p.head]), original);
  w.pr();
  await w.stale(dependency);
  const next = await callReview(p, 'run');
  assert.deepEqual([next.status, next.record.round, p.api.requests], ['written', 2, 2]);
  assert.notEqual(next.record.digest, w.digest());
  assert.deepEqual((await decide(p)).inputs.verdicts, [next.record.digest]);
});

test('609/03: a sibling prefix does not protect Y', async (t) => {
  const { p } = await review(t, [source, 'packages/b/src-old/']);
  const w = await watchApproval(p);
  await w.integrate(upstreamEdit);
  await w.keep();
});

test('609/03: a covered neighbour outside the imports keeps credit', async (t) => {
  const w = await watchApproval(await scopedReview(t, [source, 'packages/b/src/'], []));
  assert.deepEqual(
    w.record().contentKey.imports.map((u) => u.path),
    [dependency],
  );
  await w.integrate({ [protectedHelper]: 'export const z = 2;\n' });
  await w.keep();
});

const twoImports = {
  [source]: "import { z } from '../../b/src/z.ts';\n" + patch[source].replace('x = y', 'x = y + z'),
};
for (const moveZ of [false, true])
  test('609/04: only the covered import contributes, Z moved: ' + moveZ, async (t) => {
    const w = await watchApproval(await scopedReview(t, [source, protectedHelper], [], twoImports));
    assert.deepEqual(
      w.record().contentKey.imports.map((u) => u.path),
      [dependency, protectedHelper],
    );
    await w.integrate(
      moveZ ? { ...upstreamEdit, [protectedHelper]: 'export const z = 2;\n' } : upstreamEdit,
    );
    await (moveZ ? w.stale(protectedHelper) : w.keep());
  });

test('609/04: disjoint roles reassess only W', async (t) => {
  const p = await scopedReview(t, [source], [otherSource], {
    ...patch,
    [otherSource]: 'export const w = 1;\n',
  });
  assert.equal((await callReview(p, 'run', otherRole)).status, 'written');
  const w = await watchApproval(p, [source, otherSource], [primaryRole, otherRole]);
  assert.deepEqual(
    w.record().contentKey.judged.map((u) => u.path),
    [source],
  );
  assert.deepEqual(
    w.record(otherRole).contentKey.judged.map((u) => u.path),
    [otherSource],
  );
  p.head = p.commitOn(p.head, { [otherSource]: 'export const w = 2;\n' });
  w.pr();
  await w.keep();
  await w.stale(otherSource, otherRole, [w.digest()]);
});

test('609/05: changing X writes a distinct second approval', async (t) => {
  const { p, digest } = await review(t);
  const w = await watchApproval(p);
  p.head = p.commitOn(p.head, { [source]: patch[source].replace('x = y', 'x = y + 1') });
  await w.stale(source);
  assert.equal(p.api.requests, 1);
  const next = await callReview(p, 'run');
  assert.deepEqual([next.status, next.record.round, p.api.requests], ['written', 2, 2]);
  assert.notEqual(next.record.digest, digest);
  const records = p
    .verdicts()
    .sort((a, b) => a.binding.assignment.round - b.binding.assignment.round);
  assert.deepEqual(
    records.map((v) => v.binding.assignment.round),
    [1, 2],
  );
  assert.deepEqual(records.map(governanceRecordDigest), [digest, next.record.digest]);
  assert.deepEqual((await decide(p)).inputs.verdicts, [next.record.digest]);
});

test('609/09: changing only the package label keeps credit', async (t) => {
  const w = await watchApproval((await review(t)).p);
  await w.order({ ...repositoryHead(), package: 'relabeled' });
  await w.keep();
});

test('609/09: adding a criterion ends credit', async (t) => {
  const w = await watchApproval((await review(t)).p);
  await w.order({ ...repositoryHead(), criteria: [{ id: 'works', tests: ['test/one.ts'] }] });
  await w.stale(source);
});

for (const factor of ['effort', 'release'])
  test('609/09: changing only the used reviewer’s ' + factor + ' ends credit', async (t) => {
    const w = await watchApproval((await review(t)).p);
    const { id, provider, effort } = w.record().profile.used;
    assert.deepEqual([id, provider, effort], ['sol', 'openai', 'high']);
    const models = CONFIG.models.map((m) => (m.id === id ? { ...m, effort: 'medium' } : m));
    const providerData = RELEASE.map((r) =>
      r.provider === provider ? { ...r, exclude: ['unused.ts'] } : r,
    );
    const config = {
      ...CONFIG,
      review: { ...CONFIG.review, required: [{ role: primaryRole, paths: [source] }] },
      ...(factor === 'effort' ? { models } : { security: { providerData } }),
    };
    await w.integrate({ 'temrax.config.json': JSON.stringify(config) });
    await w.stale(source);
  });
