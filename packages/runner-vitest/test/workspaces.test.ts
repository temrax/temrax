// Where the `vitest` runner reads Vitest's declaration: the root, the workspace declaration and every
// member. Each form it does not read completely is unknown; a project read completely without
// Vitest has none of its tests; a workspace in the fixed form gives one suite per declaring member,
// run in that member. Claims 4 and 18 at the runner boundary. Projects and paths are invented.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep, type StepDraft } from '@temrax/core/evidence';
import { stepDraftIsCanonical } from '@temrax/schema/verify';
import { readVitestSuites, vitestRunner } from '@temrax/runner-vitest';

const declared = JSON.stringify({ devDependencies: { vitest: '4.1.10' } });
const launcher = 'node_modules/vitest/vitest.mjs';
/** Vitest installed in `folder` as pnpm links it for a member: below the member's own `node_modules`. */
const vitestIn = (folder: string) => ({
  [`${folder}/node_modules/vitest/package.json`]: JSON.stringify({
    name: 'vitest',
    version: '4.1.10',
    bin: { vitest: './vitest.mjs' },
  }),
  [`${folder}/${launcher}`]: '',
});
const workspace = { 'pnpm-workspace.yaml': 'packages:\n  - packages/*\n' };

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-vitest-workspaces-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

/** The shape the plan comparison found: Vitest only in members, none at the root. */
const membersOnly = (extra: Readonly<Record<string, string>> = {}) => ({
  'package.json': '{}',
  ...workspace,
  'packages/alpha/package.json': declared,
  ...vitestIn('packages/alpha'),
  'packages/alpha/src/one.test.ts': '',
  'packages/alpha/src/two.spec.tsx': '',
  'packages/beta/package.json': '{}',
  'packages/beta/src/plain.test.ts': '',
  'packages/gamma/package.json': JSON.stringify({ dependencies: { vitest: 'catalog:' } }),
  ...vitestIn('packages/gamma'),
  'packages/gamma/lib/three.test.mjs': '',
  'src/root.test.ts': '',
  ...extra,
});

const without = (files: Readonly<Record<string, string>>, path: string) =>
  Object.fromEntries(Object.entries(files).filter(([name]) => name !== path));

test('every form the runner does not read completely is unknown, never no tests', (t) => {
  const cases: readonly (readonly [string, Readonly<Record<string, string>>, string])[] = [
    [
      'workspace list outside the fixed form',
      membersOnly({ 'pnpm-workspace.yaml': 'packages: [packages/*]\n' }),
      'workspace_unread',
    ],
    [
      'workspace pattern with **',
      membersOnly({ 'pnpm-workspace.yaml': "packages:\n  - 'packages/**'\n" }),
      'workspace_unread',
    ],
    [
      'workspace field and workspace file both',
      membersOnly({ 'package.json': JSON.stringify({ workspaces: ['packages/*'] }) }),
      'workspace_unread',
    ],
    ['a foreign declaration file', membersOnly({ 'lerna.json': '{}' }), 'workspace_unread'],
    [
      'a broken member manifest',
      membersOnly({ 'packages/beta/package.json': '{' }),
      'manifest_unread',
    ],
    [
      'Vitest as a member’s peer dependency',
      membersOnly({
        'packages/beta/package.json': JSON.stringify({ peerDependencies: { vitest: '4.1.10' } }),
      }),
      'manifest_unread',
    ],
    [
      'Vitest at the root and in a member',
      membersOnly({ 'package.json': declared, ...vitestIn('.') }),
      'two_declarations',
    ],
    [
      'a Vitest configuration where the root declares none',
      membersOnly({ 'vitest.config.ts': 'export default {};' }),
      'configuration_without_declaration',
    ],
    [
      'a Vitest workspace file where the root declares none',
      { 'package.json': '{}', 'vitest.workspace.json': '[]', 'src/a.test.ts': '' },
      'configuration_without_declaration',
    ],
    [
      'a Vitest configuration in a member that declares none',
      membersOnly({ 'packages/beta/vitest.config.mts': 'export default {};' }),
      'configuration_without_declaration',
    ],
    [
      'a member inside another member',
      membersOnly({
        'pnpm-workspace.yaml': 'packages:\n  - packages/*\n  - packages/alpha/inner\n',
        'packages/alpha/inner/package.json': '{}',
      }),
      'nested_members',
    ],
    [
      'a declaring member without its own Vitest',
      membersOnly({ 'packages/gamma/node_modules/vitest/package.json': '{' }),
      'launcher_missing',
    ],
    [
      'a declaring member whose default pattern finds nothing',
      without(
        membersOnly({ 'packages/gamma/lib/three.check.mjs': '' }),
        'packages/gamma/lib/three.test.mjs',
      ),
      'no_candidate',
    ],
  ];
  for (const [name, files, reason] of cases)
    assert.deepEqual(
      vitestRunner({ root: project(t, files) }).tests(),
      { outcome: 'unknown', reason },
      name,
    );
});

test('Vitest hoisted to the root only gives a member no launcher of its own', (t) => {
  const root = project(t, {
    'package.json': '{}',
    ...workspace,
    ...vitestIn('.'),
    'packages/alpha/package.json': declared,
    'packages/alpha/src/one.test.ts': '',
  });
  assert.deepEqual(vitestRunner({ root }).tests(), {
    outcome: 'unknown',
    reason: 'launcher_missing',
  });
});

test('a project read completely without a Vitest declaration has none of its tests', (t) => {
  const read = project(t, {
    'package.json': '{}',
    ...workspace,
    'packages/beta/package.json': '{}',
    'packages/beta/src/plain.test.ts': '',
    'src/root.test.ts': '',
  });
  assert.deepEqual(vitestRunner({ root: read }).tests(), {
    outcome: 'found',
    files: [],
    definite: true,
  });
  assert.deepEqual(readVitestSuites(read), { outcome: 'none' });
});

test('a workspace in the fixed form gives one suite per declaring member, its files only', (t) => {
  const root = project(t, membersOnly());
  const runner = vitestRunner({ root });
  assert.deepEqual(runner.tests(), {
    outcome: 'found',
    files: [
      'packages/alpha/src/one.test.ts',
      'packages/alpha/src/two.spec.tsx',
      'packages/gamma/lib/three.test.mjs',
    ],
    definite: false,
  });
  const members = [
    'packages/alpha/src/one.test.ts',
    'packages/alpha/src/two.spec.tsx',
    'packages/gamma/lib/three.test.mjs',
  ];
  assert.deepEqual(runner.obligations(members), [
    {
      name: 'w1',
      members: members.slice(0, 2),
      capture: false,
      folder: 'packages/alpha',
    },
    { name: 'w2', members: members.slice(2), capture: false, folder: 'packages/gamma' },
  ]);
});

const memberReport = 'packages/alpha/.temrax/reports/vitest-w1.xml';
const memberResults = 'packages/alpha/.temrax/reports/vitest-w1.results.json';
const memberListing = 'packages/alpha/.temrax/reports/vitest-w1.list.json';
const alphaMembers = ['packages/alpha/src/one.test.ts', 'packages/alpha/src/two.spec.tsx'];

function memberStep(root: string, overrides: Partial<StepDraft> = {}) {
  const runner = vitestRunner({ root });
  const obligation = runner.obligations([...alphaMembers, 'packages/gamma/lib/three.test.mjs'])[0]!;
  const draft: StepDraft = {
    label: 'vitest-w1',
    class: 'test',
    testKind: 'vitest',
    runner: 'vitest',
    members: [...alphaMembers],
    command: runner.command(obligation, memberReport),
    inputs: 'repository',
    outputs: [...runner.outputs(memberReport)],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
    ...overrides,
  };
  return identifyStep(draft);
}

test('a member’s step runs its own Vitest in its folder and writes below it', (t) => {
  const root = project(t, membersOnly());
  const runner = vitestRunner({ root });
  const [obligation] = runner.obligations([...alphaMembers, 'packages/gamma/lib/three.test.mjs']);
  assert.deepEqual(runner.command(obligation!, memberReport), {
    tool: 'node',
    args: [
      launcher,
      'run',
      '--root=.',
      '--reporter=junit',
      '--reporter=json',
      '--outputFile.junit=.temrax/reports/vitest-w1.xml',
      '--outputFile.json=.temrax/reports/vitest-w1.results.json',
      '--retry=0',
      '--allowOnly=false',
    ],
    cwd: 'packages/alpha',
  });
  assert.deepEqual(runner.outputs(memberReport), [memberResults, memberReport]);
  assert.deepEqual(runner.listing(obligation!, memberListing), {
    tool: 'node',
    args: [launcher, 'list', '--json', '--allowOnly=false', '--staticParse=false'],
    cwd: 'packages/alpha',
    report: memberListing,
    stdout: true,
  });
  assert.throws(() => runner.listing(obligation!, '.temrax/reports/vitest-w1.list.json'));
  // A report path outside the member's folder is no command of this member.
  assert.throws(() => runner.command(obligation!, '.temrax/reports/vitest-w1.xml'));
  const own = memberStep(root);
  assert.equal(stepDraftIsCanonical(own), true);
  assert.deepEqual(runner.qualify(own), { outcome: 'qualified', reason: null });
  for (const draft of [
    // Another member's folder, a member outside the folder, the root's command.
    { ...own, command: { ...own.command, cwd: 'packages/beta' } },
    { ...own, members: [...alphaMembers, 'packages/gamma/lib/three.test.mjs'] },
    { ...own, command: { ...own.command, cwd: '.' } },
  ])
    assert.deepEqual(runner.qualify(draft), { outcome: 'blocked', reason: 'runner_unqualified' });
});

test('a member’s report names files relative to the member; they are read as the root’s', (t) => {
  const root = project(t, membersOnly());
  const runner = vitestRunner({ root });
  const step = memberStep(root);
  const absolute = (file: string) => join(root, file).split('\\').join('/');
  const listing = Buffer.from(
    JSON.stringify([
      { name: 'one > adds', file: absolute(alphaMembers[0]!) },
      { name: 'two', file: absolute(alphaMembers[1]!) },
    ]),
  );
  // Vitest's root is the member: its JUnit report names files relative to it.
  const report = Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" ?><testsuites>' +
      '<testsuite name="src/one.test.ts" tests="1" failures="0" errors="0" skipped="0">' +
      '<testcase classname="src/one.test.ts" name="one &gt; adds"></testcase></testsuite>' +
      '<testsuite name="src/two.spec.tsx" tests="1" failures="0" errors="0" skipped="0">' +
      '<testcase classname="src/two.spec.tsx" name="two"></testcase></testsuite></testsuites>',
  );
  const results = Buffer.from(
    JSON.stringify({
      testResults: [
        {
          name: absolute(alphaMembers[0]!),
          assertionResults: [
            { ancestorTitles: ['one'], title: 'adds', status: 'passed', failureMessages: [] },
          ],
        },
        {
          name: absolute(alphaMembers[1]!),
          assertionResults: [
            { ancestorTitles: [], title: 'two', status: 'passed', failureMessages: [] },
          ],
        },
      ],
    }),
  );
  assert.deepEqual(runner.inventory(listing, step), [
    { path: alphaMembers[0], testKind: 'vitest', cases: 1 },
    { path: alphaMembers[1], testKind: 'vitest', cases: 1 },
  ]);
  const evidence = runner.read({ report, outputs: [results], listing, step, exit: 0 });
  assert.deepEqual(evidence.cases, { total: 2, passed: 2, failed: 0, skipped: 0 });
  assert.deepEqual(
    evidence.files.map((file) => file.path),
    alphaMembers,
  );
  // A report that names its files relative to the root reads below the member: no member, refused.
  const rootNamed = Buffer.from(report.toString().split('"src/').join('"packages/alpha/src/'));
  assert.throws(
    () => runner.read({ report: rootNamed, outputs: [results], listing, step, exit: 0 }),
    { code: 'foreign_file' },
  );
});

test('a script that runs Vitest where no manifest declares it is unknown; its twin is none', (t) => {
  const undeclared = (scripts: Readonly<Record<string, string>>) =>
    project(t, {
      'package.json': JSON.stringify({ scripts }),
      ...workspace,
      'packages/beta/package.json': '{}',
      'packages/beta/src/plain.test.ts': '',
    });
  const scriptCases: readonly Readonly<Record<string, string>>[] = [
    { test: 'vitest run' },
    { 'test:unit': 'pnpm exec vitest --run' },
    { check: 'node node_modules/vitest/vitest.mjs run' },
  ];
  for (const scripts of scriptCases)
    assert.deepEqual(
      vitestRunner({ root: undeclared(scripts) }).tests(),
      { outcome: 'unknown', reason: 'configuration_without_declaration' },
      JSON.stringify(scripts),
    );
  const member = project(
    t,
    membersOnly({
      'packages/beta/package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
    }),
  );
  assert.deepEqual(vitestRunner({ root: member }).tests(), {
    outcome: 'unknown',
    reason: 'configuration_without_declaration',
  });
  assert.deepEqual(
    vitestRunner({ root: undeclared({ test: 'node --test', lint: 'vitestish' }) }).tests(),
    {
      outcome: 'found',
      files: [],
      definite: true,
    },
  );
});

test('a member configuration that moves the root: its listing shows the foreign file and refuses', (t) => {
  // Probed with Vitest 4.1.10: under a configuration naming the checkout as its root, the listing
  // (the configuration's own root) names the checkout's own test beside the member's, while a run
  // under the bound root runs the member's only. The listing decides: a file outside the members
  // refuses the inventory, and a report narrower than the listing is no result.
  const root = project(t, membersOnly({ 'src/outside.test.ts': '' }));
  const runner = vitestRunner({ root });
  const step = memberStep(root);
  const absolute = (file: string) => join(root, file).split('\\').join('/');
  const moved = Buffer.from(
    JSON.stringify([
      { name: 'outside fails', file: absolute('src/outside.test.ts') },
      { name: 'one > adds', file: absolute(alphaMembers[0]!) },
    ]),
  );
  assert.throws(() => runner.inventory(moved, step), { code: 'foreign_file' });
  const report = Buffer.from(
    '<?xml version="1.0" encoding="UTF-8" ?><testsuites>' +
      '<testsuite name="src/one.test.ts" tests="1" failures="0" errors="0" skipped="0">' +
      '<testcase classname="src/one.test.ts" name="one &gt; adds"></testcase></testsuite></testsuites>',
  );
  const results = Buffer.from(
    JSON.stringify({
      testResults: [
        {
          name: absolute(alphaMembers[0]!),
          assertionResults: [
            { ancestorTitles: ['one'], title: 'adds', status: 'passed', failureMessages: [] },
          ],
        },
      ],
    }),
  );
  assert.throws(() => runner.read({ report, outputs: [results], listing: moved, step, exit: 0 }), {
    code: 'foreign_file',
  });
  // A listing of the member's files that the bound run does not match case by case is no result.
  const wider = Buffer.from(
    JSON.stringify([
      { name: 'one > adds', file: absolute(alphaMembers[0]!) },
      { name: 'two', file: absolute(alphaMembers[1]!) },
    ]),
  );
  assert.throws(() => runner.read({ report, outputs: [results], listing: wider, step, exit: 0 }), {
    code: 'listing_mismatch',
  });
});
