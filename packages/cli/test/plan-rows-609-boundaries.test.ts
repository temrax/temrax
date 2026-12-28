import assert from 'node:assert/strict';
import test from 'node:test';
import { governanceRecordDigest } from '@temrax/schema/governance';
import { repositoryHead } from '@temrax/verify';
import {
  callReview,
  otherRole,
  otherSource,
  primaryRole,
  protectedHelper,
  scopedReview,
  upstreamEdit,
  watchApproval,
} from './support/plan-rows-609-core.ts';
import { decide, dependency, patch, review, source } from './support/review-content.ts';
import { CONFIG } from './support/review-platform.ts';
import { RELEASE } from './support/world.ts';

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
