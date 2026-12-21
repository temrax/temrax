// REQ-VERIFY-017 and claim 11. The expected sides come from the rule for a delivery,
// independently of the adapter's classes and of either implementation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { basename, join } from 'node:path';
import { existsSync, readdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { gitPath } from './support/world.ts';
import teamProject from '../../core/test/fixtures/team-project.json' with { type: 'json' };
import { resolveConfig } from '@temrax/core/config';
import { classifyChange } from '@temrax/gate';
import { classifyPath } from '@temrax/stack-node';
import { mixedChangeGuard } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { queueWorld } from './support/queue-world.ts';
import { APPROVE, PROJECT } from './support/verify.ts';

function approvalRef(repository: string) {
  return execFileSync(gitPath(), ['-C', repository, 'for-each-ref', 'refs/temrax/approvals'], {
    encoding: 'utf8',
  }).trim();
}

const pin = 'temrax.pin.json';
const config = 'temrax.config.json';
const doc = 'docs/delivery/self-hosting.md';
const evidence = 'scripts/test/self-hosting.test.ts';
const settings = '.claude/settings.json';
const source = 'packages/cli/src/example.ts';
const caseVariant = 'Packages/cli/src/verify.ts';
const workflow = '.github/workflows/ci.yml';
const script = 'scripts/queue-gate/v5/enforcing.ts';
const base = {
  schemaVersion: 5,
  review: { required: [{ role: 'review', paths: ['packages/cli/src/', 'scripts/queue-gate/'] }] },
};
const effective = resolveConfig({ project: JSON.stringify(base) });
const candidate = {
  ...PROJECT,
  [config]: JSON.stringify({ schemaVersion: 5, review: { required: [] } }),
  [script]: 'export const ENFORCING = [];\n',
  [source]: 'export const example = true;\n',
};
const selfQualification = {
  changed: ['example.ts', ...Object.keys(candidate)].sort(),
  kind: 'mixed',
  rule: [script, config],
  product: [source],
} as const;

const cases = [
  { changed: [pin, doc, evidence], kind: 'rule', rule: [pin], product: [] },
  { changed: [config, source], kind: 'mixed', rule: [config], product: [source] },
  { changed: [config, caseVariant], kind: 'mixed', rule: [config], product: [caseVariant] },
  { changed: [config, doc], kind: 'rule', rule: [config], product: [] },
  { changed: [settings, evidence], kind: 'rule', rule: [settings], product: [] },
  { changed: [source], kind: 'product', rule: [], product: [source] },
  { changed: [doc], kind: 'none', rule: [], product: [] },
  { changed: [workflow, source], kind: 'mixed', rule: [workflow], product: [source] },
  { changed: [script, doc], kind: 'rule', rule: [script], product: [] },
  { changed: [script, source], kind: 'mixed', rule: [script], product: [source] },
  { changed: [config, doc, evidence], kind: 'rule', rule: [config], product: [] },
  selfQualification,
] as const;

test('the guard and queue gate agree with the expected kind and sides of each change', () => {
  const tests = new Set([evidence, 'test/a.test.mjs']);
  const enforcing = ['scripts/queue-gate/'];
  for (const { changed, kind, rule, product } of cases) {
    const layout = changed.map((path) => ({ path, class: classifyPath(path, tests) }));
    const label = changed.join(', ');
    assert.deepEqual(classifyChange(changed, effective, enforcing), { kind, rule, product }, label);
    assert.deepEqual(
      mixedChangeGuard(changed, layout, effective, enforcing),
      kind === 'mixed'
        ? { outcome: 'refused', reason: 'mixed_change', rules: rule, product }
        : { outcome: 'passed', kind },
      label,
    );
  }
});

test('confirmation and run admission reject the last row even when the head drops both lists', async (t) => {
  // The pinned checkout supplies its own wrapper. A packaged CLI takes the caller's prefixes.
  const prefixes = import.meta.resolve('../src/cli.ts').endsWith('.js')
    ? ['--enforcing', 'scripts/queue-gate/']
    : [];
  const world = queueWorld(t, { ...base, ...teamProject }, candidate);
  execFileSync(gitPath(), [
    '-C',
    world.repository,
    'config',
    '--local',
    'temrax.account',
    'toy-owner',
  ]);
  const { rule: rules, product } = selfQualification;
  const refusal = { outcome: 'refused', reason: 'mixed_change', rules, product };
  await refusedBeforeListing(world, prefixes, refusal);
  const confirm = [
    'verify',
    'confirm',
    ...world.shared(),
    ...prefixes,
    '--head',
    world.candidate,
    ...APPROVE,
  ];
  assert.equal(await run(confirm, world.host), EXIT.domainBlocked, JSON.stringify(world.line()));
  assert.deepEqual(world.line().admission, refusal);
  // Admission checks the paths before it looks up the approval. Job V takes this same run path.
  for (const active of [world, queueWorld(t, base, candidate)]) {
    await run(
      ['verify', 'run', ...active.shared(), ...prefixes, '--approval', 'e'.repeat(64)],
      active.host,
    );
    assert.equal(active.line().stopped, 'admission');
    assert.deepEqual(active.line().admission, refusal);
  }
});

async function refusedBeforeListing(
  world: ReturnType<typeof queueWorld>,
  flags: string[],
  expected: unknown,
) {
  const host = {
    ...world.host,
    execution(slot: string) {
      assert.notEqual(basename(slot), 'listing');
      return world.host.execution(slot);
    },
  };
  for (const args of [['plan'], ['approve', ...APPROVE]]) {
    assert.equal(
      await run(['verify', ...args, ...world.shared(), ...flags], host),
      EXIT.domainBlocked,
      JSON.stringify(world.line()),
    );
    assert.deepEqual(world.line().admission, expected);
    assert.equal(approvalRef(world.repository), '');
    const journal = join(world.state, 'journal');
    if (existsSync(journal)) assert.deepEqual(readdirSync(journal), []);
  }
}

// A real listable step makes a zero-start assertion distinguish early and late refusal.
const listable = {
  'package.json': JSON.stringify({ devDependencies: { vitest: '5.1.2' } }),
  'src/view.test.ts': 'test',
  'node_modules/vitest/package.json': JSON.stringify({
    name: 'vitest',
    version: '5.1.2',
    bin: { vitest: './vitest.mjs' },
  }),
  'node_modules/vitest/vitest.mjs': `import { resolve } from 'node:path';
if (process.argv[2] !== 'list') process.exit(1);
const file=resolve('src/view.test.ts').split(String.fromCharCode(92)).join('/');
console.log(JSON.stringify([{name:'view',file,location:{line:1,column:1}}]));`,
};

test('the caller can supply enforcing paths to plan and approve, including in a package', async (t) => {
  const world = queueWorld(t, base, { ...listable, [source]: 'source', [script]: 'rule' });
  await refusedBeforeListing(world, ['--enforcing', 'scripts/queue-gate/'], {
    outcome: 'refused',
    reason: 'mixed_change',
    rules: [script],
    product: [source],
  });
});

test('product-only planning still lists tests and stores exactly one approval', async (t) => {
  const world = queueWorld(t, base, { ...listable, [source]: 'source' });
  let starts = 0;
  const host: typeof world.host = {
    ...world.host,
    execution(slot) {
      const execute = world.host.execution(slot);
      return async (request) => {
        if (basename(slot) === 'listing') starts++;
        return execute(request);
      };
    },
  };
  for (const [args, outcome] of [
    [['plan'], 'planned'],
    [['approve', ...APPROVE], 'approved'],
  ] as const) {
    assert.equal(
      await run(['verify', ...args, ...world.shared()], host),
      EXIT.passed,
      JSON.stringify(world.line()),
    );
    assert.equal(world.line().outcome, outcome);
    assert.equal(Boolean(approvalRef(world.repository)), outcome === 'approved');
  }
  assert.ok(starts > 0);
  assert.equal(
    execFileSync(
      gitPath(),
      ['-C', world.repository, 'rev-list', '--count', 'refs/temrax/approvals'],
      { encoding: 'utf8' },
    ).trim(),
    '1',
  );
});
