// What a change holds for the merge queue run (`docs/design/queue-gate.md`, "Rule pull requests"):
// the rule side (the guard's rule paths and the enforcing paths the caller names), product code (a
// required review of the base covers it outside the rule side) and neutral paths. A rule pull
// request changes rules without product code (REQ-PROC-010); both together are `mixed`
// (REQ-VERIFY-017). Each case has its twin. Paths are invented or this repository's own.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { enforcingCovers } from '../src/content.ts';
import { classifyChange } from '../src/index.ts';
import { configOf } from './support/world.ts';

/** The enforcing paths of this repository, with the wrapper and every reviewed script. */
const ENFORCING = [
  '.github/workflows/',
  '.githooks/',
  'scripts/ci/',
  'scripts/pinned-review.ts',
  'scripts/pinned-gate.ts',
  'scripts/checked-gh.ts',
  'scripts/queue-gate/',
  'scripts/contract-head.ts',
  'scripts/gh-guard.ts',
];
/** Shipped code needs a review; tests, documents and other scripts do not. */
const config = configOf({
  required: [{ role: 'review', paths: ['packages/cli/src/', 'packages/gate/src/', 'scripts/ci/'] }],
});

test('the mixed-change case of the note: an enforcing path and a package file are refused together, each alone passes', () => {
  assert.deepEqual(
    classifyChange(['packages/gate/src/judgement.ts', 'scripts/ci/gate.ts'], config, ENFORCING),
    {
      kind: 'mixed',
      rule: ['scripts/ci/gate.ts'],
      product: ['packages/gate/src/judgement.ts'],
    },
  );
  assert.deepEqual(classifyChange(['scripts/ci/gate.ts'], config, ENFORCING), {
    kind: 'rule',
    rule: ['scripts/ci/gate.ts'],
    product: [],
  });
  assert.deepEqual(classifyChange(['packages/gate/src/judgement.ts'], config, ENFORCING), {
    kind: 'product',
    rule: [],
    product: ['packages/gate/src/judgement.ts'],
  });
});

test("the guard's rule paths count without an enforcing list; an unlisted script is no rule path", () => {
  for (const path of [
    'temrax.config.json',
    'temrax.pin.json',
    '.github/workflows/queue-gate.yml',
    '.githooks/pre-push',
    'AGENTS.md',
    'docs/CLAUDE.md',
  ])
    assert.equal(classifyChange([path], config, []).kind, 'rule', path);
  // Covered by a required review, but on no list: product code.
  assert.equal(classifyChange(['scripts/ci/gate.ts'], config, []).kind, 'product');
  // On no list and not covered: neutral.
  assert.equal(classifyChange(['scripts/other.ts'], config, ENFORCING).kind, 'none');
});

test('documents and tests are neutral: a rule change with them is a rule pull request, as M5.10 and M7.R were', () => {
  // The paths of the pin-8 rule pull request (154).
  const pin8 = [
    'AGENTS.md',
    'docs/delivery/contract-heads.md',
    'docs/delivery/packages.md',
    'docs/delivery/self-hosting.md',
    'packages/core/test/evidence.test.ts',
    'scripts/contract-head.ts',
    'scripts/test/contract-head.test.ts',
    'temrax.config.json',
    'temrax.pin.json',
  ];
  assert.deepEqual(classifyChange(pin8, config, ENFORCING), {
    kind: 'rule',
    rule: ['AGENTS.md', 'scripts/contract-head.ts', 'temrax.config.json', 'temrax.pin.json'],
    product: [],
  });
  // The neutral review role (157).
  const neutralRole = [
    'docs/delivery/self-hosting.md',
    'docs/design/review-starter.md',
    'scripts/pinned-review.ts',
    'scripts/test/pinned-review.test.ts',
    'temrax.config.json',
  ];
  assert.equal(classifyChange(neutralRole, config, ENFORCING).kind, 'rule');
  // Its twin with a shipped source file beside it is mixed.
  assert.deepEqual(
    classifyChange([...neutralRole, 'packages/cli/src/review.ts'], config, ENFORCING).product,
    ['packages/cli/src/review.ts'],
  );
  // Documents and tests alone change nothing of either side.
  assert.equal(
    classifyChange(['docs/design/gate.md', 'packages/gate/test/x.test.ts'], config, ENFORCING).kind,
    'none',
  );
});

test('the required file, the shadow, the wrapper, the pin record and the stage plan are all on the rule side', () => {
  const protectedFiles = [
    '.github/workflows/queue-gate.yml',
    '.github/workflows/queue-gate-shadow.yml',
    'scripts/queue-gate/v3/main.ts',
    'temrax.pin.json',
    'temrax.config.json',
  ];
  const changed = classifyChange(protectedFiles, config, ENFORCING);
  assert.deepEqual(changed, { kind: 'rule', rule: protectedFiles, product: [] });
  // Outside a rule pull request, beside product code, each is refused.
  for (const path of protectedFiles)
    assert.equal(
      classifyChange([path, 'packages/gate/src/a.ts'].sort(), config, ENFORCING).kind,
      'mixed',
      path,
    );
});

test('enforcing paths compare folded, as the guard reads its rule paths; a folder prefix covers the folder itself', () => {
  for (const path of [
    'scripts/ci/gate.ts',
    'Scripts/CI/gate.ts',
    'scripts/ci./gate.ts',
    'scripts/ci /gate.ts',
    'scripts/ci',
    'scripts/pinned-gate.ts',
    'SCRIPTS/Pinned-Gate.TS.',
  ])
    assert.ok(
      enforcingCovers('scripts/ci/', path) || enforcingCovers('scripts/pinned-gate.ts', path),
      path,
    );
  // Twins: a neighbour of the folder, a file below an exact prefix, a longer name.
  for (const path of [
    'scripts/cid/gate.ts',
    'scripts/ci-other.ts',
    'scripts/pinned-gate.ts/x',
    'scripts/pinned-gate.tsx',
  ])
    assert.ok(
      !enforcingCovers('scripts/ci/', path) && !enforcingCovers('scripts/pinned-gate.ts', path),
      path,
    );
});

test('the scope `repository` makes every path outside the rule side product code; before version 5 nothing is', () => {
  const everything = configOf({ required: [{ role: 'review', paths: 'repository' }] });
  assert.deepEqual(classifyChange(['docs/a.md', 'temrax.pin.json'], everything, []), {
    kind: 'mixed',
    rule: ['temrax.pin.json'],
    product: ['docs/a.md'],
  });
  const old = configOf({ version: 4 });
  assert.equal(classifyChange(['packages/gate/src/a.ts', 'temrax.pin.json'], old, []).kind, 'rule');
  assert.equal(classifyChange([], config, ENFORCING).kind, 'none');
});
