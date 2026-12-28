import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { recordValidity, reviewContent } from '@temrax/gate';
import { contentKey } from '@temrax/review';
import { buildView } from '@temrax/router';
import { baseConfiguration } from '@temrax/verify';
import { configOf, contractHead, verdict } from '../../gate/test/support/world.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { readJobView } from '../src/job-run.ts';
import { placesOf } from '../src/places.ts';
import {
  callReview,
  reviewGit,
  scopedReview,
  upstreamEdit,
  watchApproval,
} from './support/plan-rows-609-core.ts';
import { decide, dependency, review, source } from './support/review-content.ts';
import { git } from './support/review-platform.ts';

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
