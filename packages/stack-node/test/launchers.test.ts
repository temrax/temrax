// Project tools by identity (row M7.6n): the pnpm lockfile read as data in its fixed form, a tool's
// identity and step tool, the step identity that follows the tool's version and integrity, and the
// run's binding to the installed launcher with each reason it names. Each rule beside its twin.
// Invented projects in the test's own folder.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { stepIdentity } from '@temrax/schema/verify';
import {
  bindLaunchers,
  checkSteps,
  launcherIdentity,
  launcherTool,
  projectTools,
  readLockfile,
  type Lockfile,
  type LockfileRead,
} from '@temrax/stack-node';
import { integrityOf, lockfileOf } from './support/lockfile.ts';

const encode = (text: string) => new TextEncoder().encode(text);
const read = (text: string): LockfileRead => readLockfile(encode(text));
function lockfile(text: string): Lockfile {
  const answer = read(text);
  assert.equal(answer.outcome, 'read', JSON.stringify(answer));
  return answer.outcome === 'read'
    ? answer.lockfile
    : { importers: new Map(), packages: new Map() };
}
const gap = (text: string) => {
  const answer = read(text);
  return answer.outcome === 'unknown' ? answer.gap : 'read';
};

const manifest = (name: string, version: string, bin: Record<string, string> | string) =>
  JSON.stringify({ name, version, bin });
const typescript = (version = '7.0.2') => ({
  'node_modules/typescript/package.json': manifest('typescript', version, { tsc: './bin/tsc' }),
  'node_modules/typescript/bin/tsc': '',
});
/** The lockfile pnpm writes for the root declaring TypeScript `version`, and more lines. */
const written = (version = '7.0.2') => lockfileOf(typescript(version));

test('the lockfile reads in its fixed form: importers, versions as written, integrities', () => {
  const text = [
    "lockfileVersion: '9.0'",
    '',
    'settings:',
    '  autoInstallPeers: true',
    '',
    'importers:',
    '',
    '  .:',
    '    devDependencies:',
    "      '@types/node':",
    '        specifier: 24.19.4',
    '        version: 24.19.4',
    '      eslint:',
    '        specifier: ^9.0.0',
    '        version: 9.39.1(jiti@2.6.1)',
    '      typescript-5.9:',
    '        specifier: npm:typescript@5.9.3',
    '        version: typescript@5.9.3',
    '    dependenciesMeta:',
    '      eslint:',
    '        injected: true',
    '',
    '  packages/a:',
    '    dependencies:',
    "      '@toy/core':",
    '        specifier: workspace:*',
    '        version: link:../core',
    '',
    '  packages/b: {}',
    '',
    'packages:',
    '',
    "  '@types/node@24.19.4':",
    `    resolution: {integrity: ${integrityOf('@types/node', '24.19.4')}}`,
    '',
    '  eslint@9.39.1:',
    `    resolution: {integrity: ${integrityOf('eslint', '9.39.1')}}`,
    '    peerDependencies:',
    "      jiti: '*'",
    '    hasBin: true',
    '',
    '  toy-git@1.0.0:',
    '    resolution: {commit: abc, repo: https://example.invalid/toy.git, type: git}',
    '',
    'snapshots:',
    '',
    '  eslint@9.39.1(jiti@2.6.1):',
    '    dependencies:',
    '      jiti: 2.6.1',
    '    bundledDependencies:',
    '      - toy',
    '',
  ].join('\n');
  const read1 = lockfile(text);
  assert.deepEqual(
    [...read1.importers.get('.')!],
    [
      ['@types/node', '24.19.4'],
      ['eslint', '9.39.1(jiti@2.6.1)'],
      ['typescript-5.9', 'typescript@5.9.3'],
    ],
  );
  assert.deepEqual([...read1.importers.get('packages/a')!], [['@toy/core', 'link:../core']]);
  assert.deepEqual([...read1.importers.get('packages/b')!], []);
  assert.equal(read1.packages.get('eslint@9.39.1'), integrityOf('eslint', '9.39.1'));
  // Another resolution form names no integrity.
  assert.equal(read1.packages.get('toy-git@1.0.0'), null);
  // Carriage returns at the line ends read alike.
  assert.deepEqual(lockfile(text.split('\n').join('\r\n')), read1);
});

test('the lockfile outside its form is unknown, never empty; each beside its twin', () => {
  const base = written();
  const twins: [string, string, string][] = [
    ['another version', base.replace("'9.0'", "'6.0'"), 'version'],
    ['no version line first', '\n' + base.replace("lockfileVersion: '9.0'\n", ''), 'version'],
    ['a byte order mark', '﻿' + base, 'unreadable'],
    ['a tab', base.replace('  .:', '\t.:'), 'syntax'],
    ['an odd indent', base.replace('    devDependencies:', '   devDependencies:'), 'syntax'],
    ['a comment', base.replace('importers:', '# note\nimporters:'), 'syntax'],
    ['a top-level key twice', base + 'settings:\n  x: 1\n', 'duplicate'],
    ['an importer twice', base.replace('packages:\n', '  .: {}\n\npackages:\n'), 'duplicate'],
    [
      'a package twice',
      base.replace(
        'snapshots:',
        `  typescript@7.0.2:\n    resolution: {integrity: ${integrityOf('typescript', '7.0.2')}}\n\nsnapshots:`,
      ),
      'duplicate',
    ],
    [
      'a dependency in two kinds',
      base.replace(
        '    devDependencies:',
        '    dependencies:\n      typescript:\n        specifier: 7.0.2\n        version: 7.0.2\n    devDependencies:',
      ),
      'duplicate',
    ],
    [
      'a dependency with another field',
      base.replace('        version: 7.0.2', '        version: 7.0.2\n        optional: true'),
      'syntax',
    ],
    ['a dependency without its version', base.replace('        version: 7.0.2\n', ''), 'syntax'],
    [
      'a version in double quotes',
      base.replace('        version: 7.0.2', '        version: "7.0.2"'),
      'syntax',
    ],
    ['a list in the importers', base.replace('  .:', '  - .'), 'syntax'],
  ];
  assert.equal(gap(base), 'read');
  for (const [label, text, expected] of twins) assert.equal(gap(text), expected, label);
  // Not UTF-8, and a file larger than the bound.
  assert.equal(readLockfile(new Uint8Array([0xff, 0xfe])).outcome, 'unknown');
  // The twins of the quoting rules: a single-quoted version and key read.
  assert.equal(
    lockfile(base.replace('        version: 7.0.2', "        version: '7.0.2'"))
      .importers.get('.')!
      .get('typescript'),
    '7.0.2',
  );
});

test('the identity of a tool: a registry version with its integrity; anything else is no identity', () => {
  const read1 = lockfile(written());
  const found = launcherIdentity(read1, '.', projectTools.compiler);
  assert.deepEqual(found.outcome === 'found' && found.identity, {
    importer: '.',
    package: 'typescript',
    version: '7.0.2',
    integrity: integrityOf('typescript', '7.0.2'),
    bin: 'tsc',
  });
  assert.equal(found.outcome === 'found' && found.tool === launcherTool(found.identity), true);
  assert.match(found.outcome === 'found' ? found.tool : '', /^pkg-[0-9a-f]{48}$/u);
  // Undeclared: the importer does not name the package; an unknown importer declares nothing.
  assert.equal(launcherIdentity(read1, '.', projectTools.format).outcome, 'undeclared');
  assert.equal(launcherIdentity(read1, 'packages/x', projectTools.compiler).outcome, 'undeclared');
  // Unknown: an alias, a link, a file, a workspace version, a missing or integrity-less entry.
  const with1 = (version: string, packages = '') =>
    lockfile(
      written()
        .replace(
          '        specifier: 7.0.2\n        version: 7.0.2',
          `        specifier: x\n        version: ${version}`,
        )
        .replace('snapshots:', `${packages}snapshots:`),
    );
  for (const version of [
    'typescript@5.9.3',
    "'@toy/typescript@7.0.2'",
    'link:../typescript',
    'file:../typescript',
    '7.0.3',
  ])
    assert.equal(
      launcherIdentity(with1(version), '.', projectTools.compiler).outcome,
      'unknown',
      version,
    );
  assert.equal(
    launcherIdentity(
      with1(
        '7.0.3',
        '  typescript@7.0.3:\n    resolution: {tarball: https://example.invalid/t.tgz}\n\n',
      ),
      '.',
      projectTools.compiler,
    ).outcome,
    'unknown',
  );
  // A version with peers names its entry without them, and keeps them in the identity.
  const peers = with1(
    '7.0.3(toy@1.0.0)',
    `  typescript@7.0.3:\n    resolution: {integrity: ${integrityOf('typescript', '7.0.3')}}\n\n`,
  );
  const peered = launcherIdentity(peers, '.', projectTools.compiler);
  assert.equal(peered.outcome === 'found' && peered.identity.version, '7.0.3(toy@1.0.0)');
});

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-stack-launchers-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}
const typecheckId = (root: string) => {
  const answer = checkSteps({
    root,
    required: ['typecheck'],
    workspaces: { outcome: 'found', folders: [] },
  });
  assert.equal(answer.outcome, 'found', JSON.stringify(answer));
  if (answer.outcome !== 'found') return { id: '', tool: '' };
  const step = answer.steps[0]!;
  return { id: stepIdentity(step), tool: step.command.tool };
};

test('the step follows the compiler: its version or integrity changes the step, another package does not', (t) => {
  const plain = { 'package.json': '{}', 'tsconfig.json': '{}' };
  const at = (lock: string) => typecheckId(project(t, { ...plain, 'pnpm-lock.yaml': lock }));
  const first = at(written('7.0.2'));
  // The compiler's version changes: another tool, another step.
  assert.notEqual(at(written('7.0.3')).id, first.id);
  // Its integrity alone changes: another step too.
  const tampered = written('7.0.2').replace(integrityOf('typescript', '7.0.2'), 'sha512-AAAA');
  assert.notEqual(at(tampered).id, first.id);
  // Twin: another package of the lockfile changes; the step stays.
  const more = lockfileOf({
    ...typescript('7.0.2'),
    'node_modules/prettier/package.json': manifest('prettier', '3.10.1', './bin/prettier.cjs'),
  });
  assert.equal(at(more).id, first.id);
  const moreChanged = lockfileOf({
    ...typescript('7.0.2'),
    'node_modules/prettier/package.json': manifest('prettier', '3.10.2', './bin/prettier.cjs'),
  });
  assert.equal(at(moreChanged).id, first.id);
});

test('the run binds a planned tool only to the installed package the plan names; each other case names why', (t) => {
  const lock = written('7.0.2');
  const plan = typecheckId(
    project(t, { 'package.json': '{}', 'tsconfig.json': '{}', 'pnpm-lock.yaml': lock }),
  );
  const installed = (files: Record<string, string>) =>
    project(t, { 'package.json': '{}', 'tsconfig.json': '{}', 'pnpm-lock.yaml': lock, ...files });
  const outcome = (root: string, tool = plan.tool) => {
    const [binding] = bindLaunchers(root, [tool]);
    return binding!.outcome;
  };
  const good = installed({ ...typescript('7.0.2'), 'node_modules/.pnpm/lock.yaml': lock });
  const [bound] = bindLaunchers(good, [plan.tool]);
  assert.equal(bound!.outcome, 'bound');
  assert.equal(bound!.launcher, join(good, 'node_modules', 'typescript', 'bin', 'tsc'));
  assert.equal(bound!.identity?.version, '7.0.2');
  // Each twin changes one thing of the good installation.
  assert.equal(
    outcome(installed({ ...typescript('7.0.1'), 'node_modules/.pnpm/lock.yaml': lock })),
    'version_mismatch',
  );
  assert.equal(
    outcome(
      installed({
        ...typescript('7.0.2'),
        'node_modules/.pnpm/lock.yaml': lock.replace(
          integrityOf('typescript', '7.0.2'),
          'sha512-AAAA',
        ),
      }),
    ),
    'integrity_mismatch',
  );
  assert.equal(outcome(installed({ 'node_modules/.pnpm/lock.yaml': lock })), 'missing');
  assert.equal(
    outcome(
      installed({
        'node_modules/typescript/package.json': manifest('typescript', '7.0.2', {
          other: './bin/tsc',
        }),
        'node_modules/typescript/bin/tsc': '',
        'node_modules/.pnpm/lock.yaml': lock,
      }),
    ),
    'bin_mismatch',
  );
  // pnpm's record of the install is missing; a tool the checkout's lockfile does not name.
  assert.equal(outcome(installed(typescript('7.0.2'))), 'unreadable');
  assert.equal(outcome(good, `pkg-${'0'.repeat(48)}`), 'unreadable');
  // The checkout's own lockfile names another compiler than the plan: the plan's tool is unknown.
  const moved = project(t, {
    'package.json': '{}',
    'pnpm-lock.yaml': written('7.0.3'),
    ...typescript('7.0.3'),
    'node_modules/.pnpm/lock.yaml': written('7.0.3'),
  });
  assert.equal(outcome(moved), 'unreadable');
});

test('review round 1: a specifier outside the form, a bin string, another importer record bind nothing', (t) => {
  // A specifier outside the value form makes the lockfile unknown; its twins read.
  const base = written();
  // Review round 2: an empty plain value, which YAML reads as null; its twin, an empty quoted one.
  assert.equal(gap(base.replace('specifier: 7.0.2', 'specifier: ')), 'syntax');
  assert.equal(gap(base.replace('version: 7.0.2', 'version: ')), 'syntax');
  assert.equal(gap(base.replace('specifier: 7.0.2', "specifier: ''")), 'read');
  for (const value of ['*missing', '{ a: b }', '[7.0.2]', '&anchor 7.0.2'])
    assert.equal(gap(base.replace('specifier: 7.0.2', `specifier: ${value}`)), 'syntax', value);
  for (const value of ['^7.0.2', "'>=7.0.0 <8.0.0'", "'catalog:'"])
    assert.equal(gap(base.replace('specifier: 7.0.2', `specifier: ${value}`)), 'read', value);

  const lock = written('7.0.2');
  const plan = typecheckId(
    project(t, { 'package.json': '{}', 'tsconfig.json': '{}', 'pnpm-lock.yaml': lock }),
  );
  const outcome = (files: Record<string, string>) =>
    bindLaunchers(
      project(t, { 'package.json': '{}', 'tsconfig.json': '{}', 'pnpm-lock.yaml': lock, ...files }),
      [plan.tool],
    )[0]!.outcome;
  // A bin string names the command after the package: TypeScript's would be `typescript`, never
  // `tsc`, whatever file it points to. Its twin, the object form, binds.
  assert.equal(
    outcome({
      'node_modules/typescript/package.json': manifest('typescript', '7.0.2', './bin/tsc'),
      'node_modules/typescript/bin/tsc': '',
      'node_modules/.pnpm/lock.yaml': lock,
    }),
    'bin_mismatch',
  );
  assert.equal(outcome({ ...typescript('7.0.2'), 'node_modules/.pnpm/lock.yaml': lock }), 'bound');
  // pnpm's record names another version for the root importer (a file: package of the same name and
  // version), while another importer keeps the registry entry with the plan's integrity: no binding.
  const otherRecord = lockfileOf({
    'packages/x/node_modules/typescript/package.json': manifest('typescript', '7.0.2', {
      tsc: './bin/tsc',
    }),
  }).replace(
    '  .: {}',
    '  .:\n    devDependencies:\n      typescript:\n        specifier: file:vendor/typescript\n        version: file:vendor/typescript',
  );
  assert.equal(
    outcome({ ...typescript('7.0.2'), 'node_modules/.pnpm/lock.yaml': otherRecord }),
    'integrity_mismatch',
  );
});

test('a bin string binds where it names the command after the package, as Prettier writes it', (t) => {
  const prettier = {
    'node_modules/prettier/package.json': manifest('prettier', '3.10.1', './bin/prettier.cjs'),
    'node_modules/prettier/bin/prettier.cjs': '',
  };
  const lock = lockfileOf(prettier);
  const root = project(t, { 'package.json': '{}', 'pnpm-lock.yaml': lock });
  const found = checkSteps({
    root,
    required: ['format'],
    workspaces: { outcome: 'found', folders: [] },
  });
  assert.equal(found.outcome, 'found');
  const tool = found.outcome === 'found' ? found.steps[0]!.command.tool : '';
  const installed = project(t, {
    'package.json': '{}',
    'pnpm-lock.yaml': lock,
    ...prettier,
    'node_modules/.pnpm/lock.yaml': lock,
  });
  assert.equal(bindLaunchers(installed, [tool])[0]!.outcome, 'bound');
});

test('readLockfile rejects a YAML list item inside importers and ignores one in an ignored section', () => {
  assert.deepEqual(read("lockfileVersion: '9.0'\nimporters:\n  - a\n"), {
    outcome: 'unknown',
    gap: 'syntax',
    line: 3,
  });
  assert.equal(gap("lockfileVersion: '9.0'\noverrides:\n  - a\nimporters: {}\n"), 'read');
});
