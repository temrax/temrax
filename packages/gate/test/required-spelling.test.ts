import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { classifyChange, deriveRequired, imageOf, judgeDelivery, qaResults } from '../src/index.ts';
import { gateRepository } from './support/repository.ts';
import {
  configOf,
  contractHead,
  contractInput,
  deliveryOf,
  projectText,
  received,
  reviewView,
  roleResult,
  screens,
  verdict,
} from './support/world.ts';

const object = 'a'.repeat(40);
const changed = 'b'.repeat(40);
const digest = (entries: string[][]) =>
  createHash('sha256').update(JSON.stringify(entries)).digest('hex');

// Expected membership is literal. Paths are Git entries, independent of the host filesystem.
for (const [prefix, path, covered] of [
  ['.codex/hooks.json', '.Codex/hooks.json', true],
  ['.codex/hooks.json', '.codex/other.json', false],
  ['.githooks/', '.GitHooks/pre-push', true],
  ['ui/', 'UI/screen.tsx', true],
  ['ui/', 'ui', true],
  ['ui/', 'uix/a.ts', false],
  ['src/', 'SRC/a.ts', true],
  ['src/', 'src./a.ts', true],
  ['src/', 'src /a.ts', true],
  ['src/', 'src', true],
  ['src/', 'srcx/a.ts', false],
  ['src/', 'SRCX/a.ts', false],
  ['src/', 'src-old/a.ts', false],
  ['docs/guide.md', 'docs/Guide.MD', true],
  ['docs/guide.md', 'Docs. /Guide.MD. ', true],
  ['docs/guide.md', 'docs/guide.md.bak', false],
  ['docs/guide.md', 'docs/guide2.md', false],
  ['Src/', 'src/a.ts', true],
  ['baselines/ui/', 'baselines/ui', true],
] as const) {
  const paths = [prefix];
  const config = configOf({
    version: 8,
    required: [{ role: 'review', paths }],
    extra: { qa: { required: [{ role: 'qa', paths }] } },
  });
  const contract = contractHead({
    risks: [],
    surfaces: [
      { ...screens, id: 'content', paths, baseline: ['other/'] },
      { ...screens, id: 'image', paths: ['other/'], baseline: paths },
    ],
  });
  const expected = covered
    ? [
        { role: 'qa', paths: true, tags: [], qa: 'only' },
        { role: 'review', paths: true, tags: [] },
      ]
    : [];
  test(`requirements for ${prefix} with ${path}`, () => {
    const required = deriveRequired({ contract, config, changed: [path] });
    assert.deepEqual(required.assignments, expected);
    assert.deepEqual(required.acceptances, covered ? ['content', 'image'] : []);
  });
  test(`image for ${prefix} with ${path}`, () => {
    const mode = ['src', 'ui', 'baselines/ui'].includes(path) ? '120000' : '100644';
    for (const id of [object, changed]) {
      const entries = [
        { path, mode, object: id },
        { path: 'unrelated.txt', mode: '100644', object: id },
      ];
      assert.equal(imageOf(entries, paths), digest(covered ? [[path, mode, id]] : []));
    }
  });
}

test('a required path must appear in the review with its Git spelling', () => {
  const config = configOf({ required: [{ role: 'review', paths: ['src/'] }] });
  const contract = contractInput(contractHead({ risks: [] }));
  const decide = (path: string) => {
    const review = received(verdict({ view: { ...reviewView, paths: [path] } }));
    const result = judgeDelivery(
      deliveryOf({ contract, changed: ['SRC/a.ts'], verdicts: [review] }),
      config,
    );
    return { result, digest: review.digest };
  };
  const wrong = decide('src/a.ts');
  assert.deepEqual(wrong.result.reasons, [
    { code: 'content_omitted', role: 'review', surface: null, record: wrong.digest },
  ]);
  assert.deepEqual(wrong.result.counted.verdicts, []);
  const twin = decide('SRC/a.ts');
  assert.equal(twin.result.open, true);
  assert.deepEqual(twin.result.counted.verdicts, [twin.digest]);
});

test('QA rejects a change in either required list even before the branch catches up', async (t) => {
  const rule = { role: 'qa', paths: ['tests/'] };
  const options = {
    version: 8,
    required: [{ role: 'review', paths: ['src/'] }],
    extra: { qa: { required: [rule] } },
  } as const;
  const repo = gateRepository(t, { config: options });
  const plan = received(roleResult({ base: repo.base, head: repo.base }));
  for (const next of [
    { ...options, required: [{ role: 'review', paths: ['more/', 'src/'] }] },
    { ...options, extra: { qa: { required: [{ ...rule, paths: ['more/', 'tests/'] }] } } },
  ]) {
    const base = repo.commitOn(repo.base, { 'temrax.config.json': projectText(next) });
    for (const head of [repo.head, base]) {
      const [result] = await qaResults(
        repo.git,
        { base, head },
        configOf(next),
        plan.record.binding.request,
        [plan],
      );
      assert.equal(result?.validity.status, 'stale');
    }
  }
});

test('a base change in a QA path invalidates the plan even with different case', async (t) => {
  const options = {
    version: 8,
    extra: { qa: { required: [{ role: 'qa', paths: ['tests/'] }] } },
  } as const;
  const repo = gateRepository(t, { config: options, delivery: { 'Tests/a.ts': 'delivery' } });
  const plan = received(roleResult({ base: repo.base, head: repo.base }));
  for (const [path, status] of [
    ['Tests/a.ts', 'stale'],
    ['Tests-extra/a.ts', 'effective'],
  ] as const) {
    const base = repo.commitOn(repo.base, { [path]: 'test' });
    const heads = [repo.head, repo.commitOn(base, { [path]: 'delivery' })];
    if (path !== 'Tests/a.ts') heads.push(repo.commitOn(base, { 'Tests/a.ts': 'delivery' }));
    for (const head of heads) {
      const [result] = await qaResults(
        repo.git,
        { base, head },
        configOf(options),
        plan.record.binding.request,
        [plan],
      );
      assert.equal(result?.validity.status, status);
    }
  }
});

test('the queue also treats a link replacing a required folder as product code', () => {
  const config = configOf({ required: [{ role: 'review', paths: ['ui/'] }] });
  assert.deepEqual(classifyChange(['UI', 'temrax.pin.json', 'uix'], config, []), {
    kind: 'mixed',
    product: ['UI'],
    rule: ['temrax.pin.json'],
  });
});

test('baseline images sort Git spellings and ignore changes outside the folder', () => {
  const image = (variant: string, sibling: string, unrelated: string) =>
    imageOf(
      [
        { path: 'src/a.ts', mode: '100644', object },
        { path: 'srcx/c.ts', mode: '100644', object: sibling },
        { path: 'SRC/b.ts', mode: '100644', object: variant },
        { path: 'other.txt', mode: '100644', object: unrelated },
      ],
      ['src/'],
    );

  // Uppercase S precedes lowercase s. Sorting folded paths would put a.ts first.
  const before = digest([
    ['SRC/b.ts', '100644', object],
    ['src/a.ts', '100644', object],
  ]);
  assert.equal(image(object, object, object), before);
  assert.equal(image(object, changed, object), before);
  assert.equal(image(object, object, changed), before);
  assert.equal(
    image(changed, object, object),
    digest([
      ['SRC/b.ts', '100644', changed],
      ['src/a.ts', '100644', object],
    ]),
  );
});
