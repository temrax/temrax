// Recorded npm 11 project, reduced to the packages a type and format check use. The expected
// tools are frozen SHA-256 prefixes of the three identity tuples, calculated outside the adapter.
// The refusal table gives the expected answer directly, without the reader or identity helpers.
import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { parseStackResponse, stackRequestText } from '@temrax/schema/stack-protocol';
import {
  bindLaunchers,
  checkSteps,
  nodeStack,
  projectWorkspaces,
  serveStackRequest,
} from '@temrax/stack-node';

const rootCompiler = 'pkg-d85d210c2daaa91ae780ce400e2039109884e5b2eac73749';
const memberCompiler = 'pkg-1b7d4b5b36006aebf64613fbb9b6fa207bb98d51a76e7e5a';
const formatter = 'pkg-ada23ef2d21d9b90d069e61666fa37757357a93c27c8dbc3';
const compiler = {
  version: '5.9.3',
  resolved: 'https://registry.npmjs.org/typescript/-/typescript-5.9.3.tgz',
  integrity:
    'sha512-jl1vZzPDinLr9eUt3J/t7V6FgNEw9QjvBPdysz9KfQDD41fQrC2Y4vKQdiaUpFT4bXlb1RHhLpp8wtm6M5TgSw==',
};
const prettier = {
  version: '3.10.1',
  resolved: 'https://registry.npmjs.org/prettier/-/prettier-3.10.1.tgz',
  integrity:
    'sha512-70vp3ZUYoPlFbF9uiTdXHUUCGEIp7d4+6p+8DYbkm2jP7x/3i/paXVF6dopSI3zd/CEitrZN1rc4i85xWmmXlg==',
  bin: { prettier: 'bin/prettier.cjs' },
};
const manifest = {
  name: 'example',
  version: '1.0.0',
  workspaces: ['packages/*'],
  devDependencies: { prettier: '3.10.1', typescript: '5.9.3' },
};
const member = { version: '1.0.0', devDependencies: { typescript: '5.9.3' } };
const installed = {
  'node_modules/app': { resolved: 'packages/app', link: true },
  'node_modules/prettier': prettier,
  'node_modules/typescript': compiler,
  'packages/app': member,
};
const entries = { '': manifest, ...installed };
const npm = (packages: object, lockfileVersion = 3) =>
  JSON.stringify({ name: 'example', version: '1.0.0', lockfileVersion, requires: true, packages });
const pnpm = [
  "lockfileVersion: '9.0'",
  'importers:',
  '  .:',
  '    devDependencies:',
  '      typescript:',
  '        specifier: 5.9.3',
  '        version: 5.9.3',
  '      prettier:',
  '        specifier: 3.10.1',
  '        version: 3.10.1',
  '  packages/app:',
  '    devDependencies:',
  '      typescript:',
  '        specifier: 5.9.3',
  '        version: 5.9.3',
  'packages:',
  '  typescript@5.9.3:',
  '    resolution: {integrity: ' + compiler.integrity + '}',
  '  prettier@3.10.1:',
  '    resolution: {integrity: ' + prettier.integrity + '}',
].join('\n');

function write(root: string, path: string, text: string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function project(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'npm-launchers-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  write(root, 'package.json', JSON.stringify(manifest));
  write(root, 'packages/app/package.json', JSON.stringify({ name: 'app', ...member }));
  write(root, 'tsconfig.json', '{}');
  write(root, 'packages/app/tsconfig.json', '{}');
  write(root, 'package-lock.json', npm(entries));
  return root;
}

function describe(root: string) {
  const stack = nodeStack({ root, runners: [], checks: ['format', 'typecheck'] });
  const request = stackRequestText('describe', 'a'.repeat(40), {});
  return parseStackResponse<'describe'>(serveStackRequest(request, stack), request);
}

function planned(root: string) {
  const answer = describe(root);
  assert.equal(answer.outcome, 'answered');
  return answer.output.fixed;
}

function refused(root: string, gap: string | null, target = 'package-lock.json') {
  const answer = checkSteps({
    root,
    required: ['typecheck', 'format'],
    workspaces: projectWorkspaces(root),
  });
  assert.deepEqual(answer, {
    outcome: 'refused',
    reason: 'launcher_unknown',
    target,
    gap,
  });
  const response = describe(root);
  assert.equal(response.outcome, 'refused');
  assert.equal(response.reason, 'unavailable');
}

test('npm v3 and pnpm v9 plan identical fixed steps before installation', (t) => {
  const root = project(t);
  const steps = planned(root);
  assert.deepEqual(
    steps.map((step) => [step.label, step.command.tool]),
    [
      ['typecheck', rootCompiler],
      ['typecheck-packages-app', memberCompiler],
      ['format', formatter],
    ],
  );
  rmSync(join(root, 'package-lock.json'));
  write(root, 'pnpm-lock.yaml', pnpm);
  assert.deepEqual(planned(root), steps);
});

for (const runner of ['vitest', '@playwright/test']) {
  test(`an aliased ${runner} cannot change the compiler or formatter plan`, (t) => {
    const root = project(t);
    const declared = {
      ...manifest,
      devDependencies: { ...manifest.devDependencies, [runner]: 'npm:alternative@1.0.0' },
    };
    write(root, 'package.json', JSON.stringify(declared));
    write(
      root,
      'package-lock.json',
      npm({
        ...entries,
        '': declared,
        ['node_modules/' + runner]: { ...compiler, name: 'alternative', version: '1.0.0' },
      }),
    );
    assert.deepEqual(
      planned(root).map((step) => step.command.tool),
      [rootCompiler, memberCompiler, formatter],
    );
    assert.equal(bindLaunchers(root, [rootCompiler])[0]?.outcome, 'missing');
  });
}

test('only exact version 3 plans, including against a number that rounds to 3', (t) => {
  const root = project(t);
  for (const token of ['1', '2', '"3"', '3.0000000000000001']) {
    write(
      root,
      'package-lock.json',
      npm(entries).replace('"lockfileVersion":3', '"lockfileVersion":' + token),
    );
    refused(root, 'version');
  }
});

test('an absent integrity cannot borrow another package integrity', (t) => {
  const root = project(t);
  write(
    root,
    'package-lock.json',
    npm({ ...entries, 'node_modules/typescript': { ...compiler, integrity: undefined } }),
  );
  refused(root, 'invalid_integrity');
});

test('a missing, duplicate, aliased, linked or malformed resolution blocks the plan', (t) => {
  const root = project(t);
  const withCompiler = (entry: unknown) => npm({ ...entries, 'node_modules/typescript': entry });
  const cases = [
    [withCompiler(undefined), 'missing_entry'],
    [npm(installed), 'missing_entry'],
    [npm({ ...entries, 'packages/app': undefined }), 'missing_entry'],
    [
      npm(entries).replace(
        '"node_modules/typescript":',
        '"node_modules/typ\\u0065script":{},"node_modules/typescript":',
      ),
      'duplicate',
    ],
    [withCompiler({ ...compiler, resolved: undefined }), 'invalid_resolution'],
    [withCompiler({ ...compiler, resolved: 'file:../compiler.tgz' }), 'invalid_resolution'],
    [withCompiler({ ...compiler, name: 'another' }), 'invalid_resolution'],
    [withCompiler({ ...compiler, version: '5.9.3(other@1.0.0)' }), 'invalid_version'],
    [withCompiler({ ...compiler, integrity: 'broken' }), 'invalid_integrity'],
    [withCompiler({ ...compiler, link: true, resolved: 'packages/app' }), 'invalid_link'],
    [npm({ ...entries, 'node_modules/app': { link: true, resolved: '../app' } }), 'invalid_link'],
    [npm({ ...entries, 'packages/app/node_modules/typescript': {} }), 'invalid_version'],
    [
      npm({ ...entries, 'packages/app': { devDependencies: { typescript: '5.9.2' } } }),
      'invalid_version',
    ],
    [npm({ ...entries, '': { ...manifest, dependencies: { typescript: '*' } } }), 'duplicate'],
  ] as const;
  for (const [text, gap] of cases) {
    write(root, 'package-lock.json', text);
    refused(root, gap);
  }
});

test('both root lockfiles refuse even when their tools agree', (t) => {
  const root = project(t);
  write(root, 'pnpm-lock.yaml', pnpm);
  refused(root, 'mixed_lockfiles');
  assert.equal(bindLaunchers(root, [rootCompiler])[0]!.outcome, 'unreadable');
});

test('a pnpm workspace beside an npm lockfile refuses before checking member entries', (t) => {
  const root = project(t);
  const standalone = { ...manifest, workspaces: undefined };
  write(root, 'package.json', JSON.stringify(standalone));
  write(
    root,
    'package-lock.json',
    npm({ '': standalone, 'node_modules/typescript': compiler, 'node_modules/prettier': prettier }),
  );
  assert.equal(planned(root)[0]!.command.tool, rootCompiler);
  write(root, 'pnpm-workspace.yaml', 'packages:\n  - packages/*\n');
  refused(root, 'mixed_lockfiles', 'package-lock.json');
  write(root, 'npm-shrinkwrap.json', npm(entries));
  refused(root, 'mixed_lockfiles', 'npm-shrinkwrap.json');
});

test('npm plans without a shrinkwrap and refuses even an identical shrinkwrap', (t) => {
  const root = project(t);
  assert.equal(planned(root)[0]!.command.tool, rootCompiler);
  write(root, 'npm-shrinkwrap.json', npm(entries));
  refused(root, 'mixed_lockfiles', 'npm-shrinkwrap.json');
});

test('pnpm plans with a regular lockfile and refuses a symlink to it inside the checkout', (t) => {
  const root = project(t);
  rmSync(join(root, 'package-lock.json'));
  write(root, 'pnpm-lock.yaml', pnpm);
  assert.equal(planned(root)[0]!.command.tool, rootCompiler);
  const lock = join(root, 'pnpm-lock.yaml');
  const target = join(root, 'real.yaml');
  renameSync(lock, target);
  try {
    symlinkSync(target, lock, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM')
      return t.skip('this host does not permit file symlinks');
    throw error;
  }
  refused(root, null, 'pnpm-lock.yaml');
});

test('opposite lockfiles in the root and a member refuse in either direction', (t) => {
  const root = project(t);
  rmSync(join(root, 'packages/app/tsconfig.json'));
  write(root, 'packages/app/pnpm-lock.yaml', pnpm);
  refused(root, 'mixed_lockfiles');
  rmSync(join(root, 'packages/app/pnpm-lock.yaml'));
  rmSync(join(root, 'package-lock.json'));
  write(root, 'pnpm-lock.yaml', pnpm);
  write(root, 'packages/app/package-lock.json', npm(entries));
  refused(root, 'mixed_lockfiles');
});

/** A manifest and empty file suffice for resolution. No compiler runs in this test. */
function installStandIn(root: string, path: string, version: string) {
  const bin = { tsc: 'stand-in.js' };
  write(root, path + '/package.json', JSON.stringify({ name: 'typescript', version, bin }));
  write(root, path + '/' + bin.tsc, '');
}

test('npm binds the hoisted compiler only with its own hidden install record', (t) => {
  const root = project(t);
  installStandIn(root, 'node_modules/typescript', compiler.version);
  const binding = () => bindLaunchers(root, [memberCompiler])[0]!;
  assert.equal(binding().outcome, 'unreadable');
  write(root, 'node_modules/.package-lock.json', npm(installed));
  assert.equal(binding().outcome, 'bound');
  assert.equal(binding().launcher, join(root, 'node_modules/typescript/stand-in.js'));
  for (const change of [{ integrity: prettier.integrity }, { version: '5.9.2' }]) {
    write(
      root,
      'node_modules/.package-lock.json',
      npm({ ...installed, 'node_modules/typescript': { ...compiler, ...change } }),
    );
    assert.equal(binding().outcome, 'integrity_mismatch');
  }
  write(root, 'node_modules/.package-lock.json', npm(installed, 2));
  assert.equal(binding().outcome, 'unreadable');
});

test('an unrecorded member installation cannot shadow the hoisted compiler', (t) => {
  const root = project(t);
  installStandIn(root, 'node_modules/typescript', compiler.version);
  installStandIn(root, 'packages/app/node_modules/typescript', compiler.version);
  write(root, 'node_modules/.package-lock.json', npm(installed));
  assert.equal(bindLaunchers(root, [memberCompiler])[0]!.outcome, 'unreadable');
  assert.equal(bindLaunchers(root, [rootCompiler])[0]!.outcome, 'bound');
});

test('a member-local package takes precedence and cannot bind to the root record', (t) => {
  const root = project(t);
  const local = {
    ...compiler,
    version: '5.9.2',
    resolved: compiler.resolved.replace('5.9.3', '5.9.2'),
    integrity: prettier.integrity,
  };
  const path = 'packages/app/node_modules/typescript';
  write(
    root,
    'package-lock.json',
    npm({
      ...entries,
      'packages/app': { devDependencies: { typescript: '5.9.2' } },
      [path]: local,
    }),
  );
  const steps = planned(root);
  const tool = steps[1]!.command.tool;
  assert.equal(steps[0]!.command.tool, rootCompiler);
  assert.notEqual(tool, memberCompiler);
  installStandIn(root, path, local.version);
  write(root, 'node_modules/.package-lock.json', npm(installed));
  assert.equal(bindLaunchers(root, [tool])[0]!.outcome, 'integrity_mismatch');
  write(root, 'node_modules/.package-lock.json', npm({ ...installed, [path]: local }));
  assert.equal(bindLaunchers(root, [tool])[0]!.outcome, 'bound');
});
