// Counter-test of how `stack-node` reads a project tool's identity from pnpm's lockfile (design
// note `stack-node`, "Fixed steps", "Project tools by identity (row M7.6n)" and "Refusals"). The
// oracle is written from that note, from pnpm's lockfile format version 9 as pnpm 9, 10 and 11
// write it, and from the exported signatures alone:
//
// - the identity is read as data from `pnpm-lock.yaml` with `lockfileVersion: '9.0'`, in a fixed
//   subset of YAML; the importer (`.` or the workspace folder) declares the package once among its
//   `dependencies`, `devDependencies` or `optionalDependencies` with a registry version, and the
//   `packages` section holds the package's entry once with `resolution: {integrity: <SRI>}`;
// - the identity is the importer, the package, the version, the integrity and the `bin` name;
// - an alias, a `link:`, `file:` or `workspace:` version, another resolution form, a missing or
//   other lockfile, or anything outside the subset is `launcher_unknown`; a tool the importer does
//   not declare keeps `compiler_unavailable`, `format_tool_unavailable` or `lint_tool_unavailable`;
// - the step's tool is `pkg-` and 48 hex digits of the SHA-256 of the identity, its arguments the
//   tool's own and never a launcher path; a changed version or integrity of the tool changes the
//   step, a change to another package of the lockfile does not;
// - a plan is the same with and without an installed `node_modules`.
//
// Lockfiles are written here in pnpm's own form (the `file:` keys and the same-name alias as
// pnpm 11.9.0 writes them with `pnpm install --lockfile-only`); integrity strings are SHA-512
// digests of the package key, so every fixture is deterministic. Where the note is silent, the
// reading below is recorded as a `todo` test, never as a failing assertion. A check that shows a
// defect is kept and marked `DEFECT:`.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseStackResponse, stackRequestText } from '@temrax/schema/stack-protocol';
import {
  baseVersion,
  checkSteps,
  launcherIdentity,
  launcherTool,
  nodeStack,
  projectLockfile,
  projectTools,
  readLockfile,
  serveStackRequest,
  type CheckKind,
  type CheckSteps,
  type IdentityRead,
  type LauncherIdentity,
  type Lockfile,
  type LockfileRead,
} from '../src/index.ts';

// ---------------------------------------------------------------------------------------------
// Lockfiles in pnpm's form.

type Tool = { readonly package: string; readonly bin: string };
type Step = Extract<CheckSteps, { readonly outcome: 'found' }>['steps'][number];
type DependencyKind = 'dependencies' | 'devDependencies' | 'optionalDependencies';
interface Declaration {
  readonly name: string;
  readonly specifier: string;
  readonly version: string;
}

const compiler: Tool = { package: 'typescript', bin: 'tsc' };
const formatter: Tool = { package: 'prettier', bin: 'prettier' };
const linter: Tool = { package: 'eslint', bin: 'eslint' };

/** A deterministic SRI string for a package key, in the form pnpm records. */
const sri = (key: string): string => `sha512-${createHash('sha512').update(key).digest('base64')}`;

/** A scalar as pnpm writes it: single-quoted where a plain YAML scalar could not carry it. */
function yamlScalar(value: string): string {
  const needsQuotes =
    value === '' ||
    /^[@*&!|>%{}[\]'"`<,#?:-]/.test(value) ||
    value.endsWith(':') ||
    value.includes(': ') ||
    value.includes(' #');
  return needsQuotes ? `'${value.replaceAll("'", "''")}'` : value;
}

/** One entry of a top-level section, two spaces in, its body four. */
function entry(key: string, body: readonly string[]): string {
  const name = yamlScalar(key);
  if (body.length === 0) return `  ${name}: {}\n`;
  return `  ${name}:\n${body.map((line) => `    ${line}\n`).join('')}`;
}

function importer(path: string, kinds: Partial<Record<DependencyKind, readonly Declaration[]>>) {
  const body: string[] = [];
  for (const kind of ['dependencies', 'devDependencies', 'optionalDependencies'] as const) {
    const declared = kinds[kind];
    if (declared === undefined) continue;
    body.push(`${kind}:`);
    for (const { name, specifier, version } of declared)
      body.push(
        `  ${yamlScalar(name)}:`,
        `    specifier: ${yamlScalar(specifier)}`,
        `    version: ${yamlScalar(version)}`,
      );
  }
  return entry(path, body);
}

const registryPackage = (key: string, ...more: readonly string[]): string =>
  entry(key, [`resolution: {integrity: ${sri(key)}}`, ...more]);

interface Sections {
  readonly importers: readonly string[];
  readonly packages: readonly string[];
  readonly snapshots: readonly string[];
}

function lockfileText(sections: Sections): string {
  const parts = [
    "lockfileVersion: '9.0'\n",
    'settings:\n  autoInstallPeers: true\n  excludeLinksFromLockfile: false\n',
    `importers:\n\n${sections.importers.join('\n')}`,
  ];
  if (sections.packages.length > 0) parts.push(`packages:\n\n${sections.packages.join('\n')}`);
  if (sections.snapshots.length > 0) parts.push(`snapshots:\n\n${sections.snapshots.join('\n')}`);
  return parts.join('\n');
}

const eslintEngines = 'engines: {node: ^18.18.0 || ^20.9.0 || >=21.1.0}';
const eslintBody = [
  eslintEngines,
  'hasBin: true',
  'peerDependencies:',
  "  jiti: '*'",
  'peerDependenciesMeta:',
  '  jiti:',
  '    optional: true',
];

/** The root declares one compiler, nothing else. */
const smallestLockfile = lockfileText({
  importers: [
    importer('.', {
      devDependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
    }),
  ],
  packages: [registryPackage('typescript@7.0.2')],
  snapshots: [entry('typescript@7.0.2', [])],
});

/**
 * A workspace project as pnpm writes it: the root declares all three tools (ESLint with a peer), the
 * workspace `packages/app` its own three in the three dependency kinds next to a workspace link,
 * and `packages/lib` declares nothing.
 */
const workspaceLockfile = lockfileText({
  importers: [
    importer('.', {
      devDependencies: [
        { name: '@eslint/js', specifier: '9.39.1', version: '9.39.1' },
        { name: 'eslint', specifier: '^9.39.1', version: '9.39.1(jiti@2.6.1)' },
        { name: 'jiti', specifier: '2.6.1', version: '2.6.1' },
        { name: 'prettier', specifier: '3.10.1', version: '3.10.1' },
        { name: 'typescript', specifier: '7.0.2', version: '7.0.2' },
      ],
    }),
    importer('packages/app', {
      dependencies: [
        { name: '@demo/lib', specifier: 'workspace:*', version: 'link:../lib' },
        { name: 'prettier', specifier: '3.6.2', version: '3.6.2' },
      ],
      devDependencies: [{ name: 'eslint', specifier: '~9.38.0', version: '9.38.0' }],
      optionalDependencies: [{ name: 'typescript', specifier: '5.9.3', version: '5.9.3' }],
    }),
    importer('packages/lib', {}),
  ],
  packages: [
    registryPackage('@eslint/js@9.39.1', eslintEngines),
    registryPackage('eslint@9.38.0', ...eslintBody),
    registryPackage('eslint@9.39.1', ...eslintBody),
    registryPackage('jiti@2.6.1', 'hasBin: true'),
    registryPackage('prettier@3.10.1', "engines: {node: '>=14'}", 'hasBin: true'),
    registryPackage('prettier@3.6.2', "engines: {node: '>=14'}", 'hasBin: true'),
    registryPackage('typescript@5.9.3', "engines: {node: '>=14.17'}", 'hasBin: true'),
    registryPackage('typescript@7.0.2', "engines: {node: '>=16.20.0'}", 'hasBin: true'),
  ],
  snapshots: [
    entry('@eslint/js@9.39.1', []),
    entry('eslint@9.38.0', []),
    entry('eslint@9.39.1(jiti@2.6.1)', [
      'dependencies:',
      "  '@eslint/js': 9.39.1",
      'optionalDependencies:',
      '  jiti: 2.6.1',
    ]),
    entry('jiti@2.6.1', []),
    entry('prettier@3.10.1', []),
    entry('prettier@3.6.2', []),
    entry('typescript@5.9.3', []),
    entry('typescript@7.0.2', []),
  ],
});

function identityOf(importerPath: string, tool: Tool, version: string, key: string) {
  const identity: LauncherIdentity = {
    importer: importerPath,
    package: tool.package,
    version,
    integrity: sri(key),
    bin: tool.bin,
  };
  return identity;
}

const rootCompiler = identityOf('.', compiler, '7.0.2', 'typescript@7.0.2');
const rootFormatter = identityOf('.', formatter, '3.10.1', 'prettier@3.10.1');
const rootLinter = identityOf('.', linter, '9.39.1(jiti@2.6.1)', 'eslint@9.39.1');
const appCompiler = identityOf('packages/app', compiler, '5.9.3', 'typescript@5.9.3');
const appFormatter = identityOf('packages/app', formatter, '3.6.2', 'prettier@3.6.2');
const appLinter = identityOf('packages/app', linter, '9.38.0', 'eslint@9.38.0');

// ---------------------------------------------------------------------------------------------
// Reading helpers.

const encode = (text: string): Uint8Array => new TextEncoder().encode(text);
const readText = (text: string): LockfileRead => readLockfile(encode(text));

/** `text` with `from`, which it holds exactly once, replaced by `to`. */
function edited(text: string, from: string, to: string): string {
  const parts = text.split(from);
  assert.equal(parts.length, 2, `the fixture holds ${JSON.stringify(from)} once`);
  return parts.join(to);
}

/** `text` with `marker`, which it holds exactly once, replaced by raw bytes. */
function withBytes(text: string, marker: string, bytes: readonly number[]): Uint8Array {
  const parts = text.split(marker);
  assert.equal(parts.length, 2, `the fixture holds ${JSON.stringify(marker)} once`);
  return new Uint8Array([...encode(parts[0]!), ...bytes, ...encode(parts[1]!)]);
}

function lockfileOf(read: LockfileRead): Lockfile {
  if (read.outcome !== 'read') assert.fail(`the lockfile is read: ${JSON.stringify(read)}`);
  return read.lockfile;
}

interface PlainLockfile {
  readonly importers: Record<string, Record<string, string>>;
  readonly packages: Record<string, string | null>;
}

function plain(lockfile: Lockfile): PlainLockfile {
  return {
    importers: Object.fromEntries(
      [...lockfile.importers].map(([path, declared]) => [path, Object.fromEntries(declared)]),
    ),
    packages: Object.fromEntries(lockfile.packages),
  };
}

type Reading = IdentityRead | 'lockfile_unknown';

function identityIn(text: string | Uint8Array, importerPath: string, tool: Tool): Reading {
  const read = readLockfile(typeof text === 'string' ? encode(text) : text);
  if (read.outcome !== 'read') return 'lockfile_unknown';
  return launcherIdentity(read.lockfile, importerPath, tool);
}

/** `launcher_unknown`: the lockfile is not read, or the identity is `unknown` (not undeclared). */
function assertLauncherUnknown(reading: Reading, why: string): void {
  assert.ok(
    reading === 'lockfile_unknown' || reading.outcome === 'unknown',
    `${why}: ${JSON.stringify(reading)}`,
  );
}

function assertFound(reading: Reading, expected: LauncherIdentity): void {
  assert.notEqual(reading, 'lockfile_unknown', 'the lockfile is read');
  assert.deepEqual(reading, {
    outcome: 'found',
    identity: expected,
    tool: launcherTool(expected),
  });
}

function assertUnknownGap(read: LockfileRead, gaps: readonly string[], why: string): void {
  assert.equal(read.outcome, 'unknown', `${why}: ${JSON.stringify(read)}`);
  if (read.outcome === 'unknown')
    assert.ok(gaps.includes(read.gap), `${why}: gap ${read.gap}, expected one of ${gaps}`);
}

// ---------------------------------------------------------------------------------------------
// readLockfile: the shapes pnpm writes are read.

test('projectTools names the check and test tools with their launchers', () => {
  assert.deepEqual(projectTools, {
    compiler: { package: 'typescript', bin: 'tsc' },
    format: { package: 'prettier', bin: 'prettier' },
    lint: { package: 'eslint', bin: 'eslint' },
    vitest: { package: 'vitest', bin: 'vitest' },
    playwright: { package: '@playwright/test', bin: 'playwright' },
  });
});

test('readLockfile reads the smallest lockfile of one compiler', () => {
  assert.deepEqual(plain(lockfileOf(readText(smallestLockfile))), {
    importers: { '.': { typescript: '7.0.2' } },
    packages: { 'typescript@7.0.2': sri('typescript@7.0.2') },
  });
});

test('readLockfile reads scoped package names written as quoted keys', () => {
  const text = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [
          { name: '@types/node', specifier: '24.19.4', version: '24.19.4' },
          { name: 'typescript', specifier: '7.0.2', version: '7.0.2' },
        ],
      }),
    ],
    packages: [
      registryPackage('@types/node@24.19.4'),
      registryPackage('typescript@7.0.2'),
      registryPackage('undici-types@7.24.6'),
    ],
    snapshots: [
      entry('@types/node@24.19.4', ['dependencies:', '  undici-types: 7.24.6']),
      entry('typescript@7.0.2', []),
      entry('undici-types@7.24.6', []),
    ],
  });
  assert.ok(text.includes("  '@types/node@24.19.4':\n"), 'the fixture quotes the scoped key');
  assert.deepEqual(plain(lockfileOf(readText(text))), {
    importers: { '.': { '@types/node': '24.19.4', typescript: '7.0.2' } },
    packages: {
      '@types/node@24.19.4': sri('@types/node@24.19.4'),
      'typescript@7.0.2': sri('typescript@7.0.2'),
      'undici-types@7.24.6': sri('undici-types@7.24.6'),
    },
  });
});

test('readLockfile reads peer-suffixed versions and snapshot keys, nested and scoped', () => {
  const parserVersion = '8.46.0(eslint@9.39.1(@types/node@24.19.4)(jiti@2.6.1))(typescript@5.9.3)';
  const text = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [
          { name: '@types/node', specifier: '24.19.4', version: '24.19.4' },
          { name: '@typescript-eslint/parser', specifier: '8.46.0', version: parserVersion },
          {
            name: 'eslint',
            specifier: '^9.39.1',
            version: '9.39.1(@types/node@24.19.4)(jiti@2.6.1)',
          },
          { name: 'jiti', specifier: '2.6.1', version: '2.6.1' },
          { name: 'typescript', specifier: '5.9.3', version: '5.9.3' },
        ],
      }),
    ],
    packages: [
      registryPackage('@types/node@24.19.4'),
      registryPackage(
        '@typescript-eslint/parser@8.46.0',
        eslintEngines,
        'peerDependencies:',
        '  eslint: ^8.57.0 || ^9.0.0',
        "  typescript: '>=4.8.4 <6.0.0'",
      ),
      registryPackage('eslint@9.39.1', ...eslintBody),
      registryPackage('jiti@2.6.1', 'hasBin: true'),
      registryPackage('typescript@5.9.3', 'hasBin: true'),
    ],
    snapshots: [
      entry('@types/node@24.19.4', []),
      entry(`@typescript-eslint/parser@${parserVersion}`, [
        'dependencies:',
        '  eslint: 9.39.1(@types/node@24.19.4)(jiti@2.6.1)',
        '  typescript: 5.9.3',
      ]),
      entry('eslint@9.39.1(@types/node@24.19.4)(jiti@2.6.1)', [
        'optionalDependencies:',
        '  jiti: 2.6.1',
      ]),
      entry('jiti@2.6.1', []),
      entry('typescript@5.9.3', []),
    ],
  });
  const lockfile = lockfileOf(readText(text));
  assert.deepEqual(plain(lockfile).importers, {
    '.': {
      '@types/node': '24.19.4',
      '@typescript-eslint/parser': parserVersion,
      eslint: '9.39.1(@types/node@24.19.4)(jiti@2.6.1)',
      jiti: '2.6.1',
      typescript: '5.9.3',
    },
  });
  assert.equal(lockfile.packages.get('eslint@9.39.1'), sri('eslint@9.39.1'));
  assert.equal(
    lockfile.packages.get('@typescript-eslint/parser@8.46.0'),
    sri('@typescript-eslint/parser@8.46.0'),
  );
  assert.deepEqual(
    launcherIdentity(lockfile, '.', linter),
    (() => {
      const identity = identityOf(
        '.',
        linter,
        '9.39.1(@types/node@24.19.4)(jiti@2.6.1)',
        'eslint@9.39.1',
      );
      return { outcome: 'found', identity, tool: launcherTool(identity) };
    })(),
  );
});

test('readLockfile reads a workspace: specifier with its link: version of another package', () => {
  const lockfile = lockfileOf(readText(workspaceLockfile));
  const app = lockfile.importers.get('packages/app');
  assert.equal(app?.get('@demo/lib'), 'link:../lib');
  assertFound(launcherIdentity(lockfile, 'packages/app', compiler), appCompiler);
});

/**
 * The root's compiler next to a local folder and a local tarball, as pnpm 11.9.0 writes them with
 * `pnpm install --lockfile-only`: the package keys of both are plain scalars that hold a colon.
 */
const fileDependenciesLockfile = lockfileText({
  importers: [
    importer('.', {
      dependencies: [
        {
          name: 'local-pack',
          specifier: 'file:vendor/local-pack-1.0.0.tgz',
          version: 'file:vendor/local-pack-1.0.0.tgz',
        },
        { name: 'vendored', specifier: 'file:vendor/vendored', version: 'file:vendor/vendored' },
      ],
      devDependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
    }),
    importer('packages/app', {
      dependencies: [{ name: '@demo/lib', specifier: 'workspace:*', version: 'link:../lib' }],
    }),
    importer('packages/lib', {}),
  ],
  packages: [
    entry('local-pack@file:vendor/local-pack-1.0.0.tgz', [
      `resolution: {integrity: ${sri('local-pack@1.0.0')}, tarball: file:vendor/local-pack-1.0.0.tgz}`,
      'version: 1.0.0',
    ]),
    registryPackage('typescript@7.0.2', "engines: {node: '>=16.20.0'}", 'hasBin: true'),
    entry('vendored@file:vendor/vendored', [
      'resolution: {directory: vendor/vendored, type: directory}',
      'hasBin: true',
    ]),
  ],
  snapshots: [
    entry('local-pack@file:vendor/local-pack-1.0.0.tgz', []),
    entry('typescript@7.0.2', []),
    entry('vendored@file:vendor/vendored', []),
  ],
});

// DEFECT (found by this counter-test, fixed in the reader): pnpm writes the key of a `file:` package as a plain scalar with a colon
// (`vendored@file:vendor/vendored:`); the reader refuses that line as `syntax` (it reads the same
// key single-quoted), so the whole lockfile is unknown and every tool of the project is
// `launcher_unknown`. The note makes only the tool's own `file:` version unknown; a change to
// another package of the lockfile does not change the tool's step, let alone block the plan.
test('readLockfile reads file: dependencies of other packages in the form pnpm writes them', () => {
  assert.ok(fileDependenciesLockfile.includes('\n  vendored@file:vendor/vendored:\n'));
  const lockfile = lockfileOf(readText(fileDependenciesLockfile));
  assert.deepEqual(plain(lockfile), {
    importers: {
      '.': {
        'local-pack': 'file:vendor/local-pack-1.0.0.tgz',
        vendored: 'file:vendor/vendored',
        typescript: '7.0.2',
      },
      'packages/app': { '@demo/lib': 'link:../lib' },
      'packages/lib': {},
    },
    packages: {
      'local-pack@file:vendor/local-pack-1.0.0.tgz': null,
      'typescript@7.0.2': sri('typescript@7.0.2'),
      'vendored@file:vendor/vendored': null,
    },
  });
  assertFound(launcherIdentity(lockfile, '.', compiler), rootCompiler);
  assert.deepEqual(launcherIdentity(lockfile, '.', { package: 'vendored', bin: 'vendored' }), {
    outcome: 'unknown',
  });
});

test('readLockfile reads an importer written {} as one that declares nothing', () => {
  const lockfile = lockfileOf(readText(workspaceLockfile));
  const lib = lockfile.importers.get('packages/lib');
  assert.ok(lib !== undefined, 'the importer is read');
  assert.equal(lib.size, 0);
  assert.deepEqual(launcherIdentity(lockfile, 'packages/lib', compiler), { outcome: 'undeclared' });
});

test('readLockfile reads the whole workspace lockfile exactly', () => {
  assert.deepEqual(plain(lockfileOf(readText(workspaceLockfile))), {
    importers: {
      '.': {
        '@eslint/js': '9.39.1',
        eslint: '9.39.1(jiti@2.6.1)',
        jiti: '2.6.1',
        prettier: '3.10.1',
        typescript: '7.0.2',
      },
      'packages/app': {
        '@demo/lib': 'link:../lib',
        prettier: '3.6.2',
        eslint: '9.38.0',
        typescript: '5.9.3',
      },
      'packages/lib': {},
    },
    packages: {
      '@eslint/js@9.39.1': sri('@eslint/js@9.39.1'),
      'eslint@9.38.0': sri('eslint@9.38.0'),
      'eslint@9.39.1': sri('eslint@9.39.1'),
      'jiti@2.6.1': sri('jiti@2.6.1'),
      'prettier@3.10.1': sri('prettier@3.10.1'),
      'prettier@3.6.2': sri('prettier@3.6.2'),
      'typescript@5.9.3': sri('typescript@5.9.3'),
      'typescript@7.0.2': sri('typescript@7.0.2'),
    },
  });
});

test('readLockfile reads packages with engines, cpu, os, libc, hasBin and peer blocks', () => {
  const text = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
      }),
    ],
    packages: [
      registryPackage(
        '@typescript/typescript-linux-x64@7.0.2',
        "engines: {node: '>=16.20.0'}",
        'cpu: [x64]',
        'os: [linux]',
        'libc: [glibc]',
      ),
      registryPackage(
        '@typescript/typescript-win32-x64@7.0.2',
        "engines: {node: '>=16.20.0'}",
        'cpu: [x64]',
        'os: [win32]',
      ),
      registryPackage(
        'ts-api-utils@2.1.0',
        "engines: {node: '>=18.12'}",
        'peerDependencies:',
        "  typescript: '>=4.8.4'",
      ),
      registryPackage('typescript@7.0.2', "engines: {node: '>=16.20.0'}", 'hasBin: true'),
    ],
    snapshots: [
      entry('@typescript/typescript-linux-x64@7.0.2', ['optional: true']),
      entry('@typescript/typescript-win32-x64@7.0.2', ['optional: true']),
      entry('ts-api-utils@2.1.0(typescript@7.0.2)', ['dependencies:', '  typescript: 7.0.2']),
      entry('typescript@7.0.2', [
        'optionalDependencies:',
        "  '@typescript/typescript-linux-x64': 7.0.2",
        "  '@typescript/typescript-win32-x64': 7.0.2",
      ]),
    ],
  });
  const lockfile = lockfileOf(readText(text));
  assert.deepEqual(plain(lockfile).packages, {
    '@typescript/typescript-linux-x64@7.0.2': sri('@typescript/typescript-linux-x64@7.0.2'),
    '@typescript/typescript-win32-x64@7.0.2': sri('@typescript/typescript-win32-x64@7.0.2'),
    'ts-api-utils@2.1.0': sri('ts-api-utils@2.1.0'),
    'typescript@7.0.2': sri('typescript@7.0.2'),
  });
  assertFound(launcherIdentity(lockfile, '.', compiler), rootCompiler);
});

const githubTarball =
  'https://codeload.github.com/jonschlinkert/is-number/tar.gz/98e8ff1da1a89f93d1397a24d7413ed15421c139';
const gitRepository = 'git+https://gitlab.example/demo/left-pad.git';
const gitCommit = '0123456789abcdef0123456789abcdef01234567';
const remoteTarball = 'https://downloads.example/demo-remote-2.0.0.tgz';

/** The root declares the compiler next to packages from GitHub, Git, a URL and a local tarball. */
const otherResolutionsLockfile = lockfileText({
  importers: [
    importer('.', {
      dependencies: [
        { name: '@demo/remote', specifier: remoteTarball, version: remoteTarball },
        {
          name: 'is-number',
          specifier: 'github:jonschlinkert/is-number#98e8ff1da1a89f93d1397a24d7413ed15421c139',
          version: githubTarball,
        },
        {
          name: 'left-pad',
          specifier: `${gitRepository}#${gitCommit}`,
          version: `${gitRepository}#${gitCommit}`,
        },
        {
          name: 'local-pack',
          specifier: 'file:vendor/local-pack-1.0.0.tgz',
          version: 'file:vendor/local-pack-1.0.0.tgz',
        },
      ],
      devDependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
    }),
  ],
  packages: [
    entry(`@demo/remote@${remoteTarball}`, [
      `resolution: {tarball: ${remoteTarball}}`,
      'version: 2.0.0',
    ]),
    entry(`is-number@${githubTarball}`, [
      `resolution: {tarball: ${githubTarball}}`,
      'version: 7.0.0',
      "engines: {node: '>=0.12.0'}",
    ]),
    entry(`left-pad@${gitRepository}#${gitCommit}`, [
      `resolution: {commit: ${gitCommit}, repo: https://gitlab.example/demo/left-pad.git, type: git}`,
      'version: 1.3.0',
    ]),
    entry('local-pack@file:vendor/local-pack-1.0.0.tgz', [
      `resolution: {integrity: ${sri('local-pack@1.0.0')}, tarball: file:vendor/local-pack-1.0.0.tgz}`,
      'version: 1.0.0',
    ]),
    registryPackage('typescript@7.0.2', 'hasBin: true'),
  ],
  snapshots: [
    entry(`@demo/remote@${remoteTarball}`, []),
    entry(`is-number@${githubTarball}`, []),
    entry(`left-pad@${gitRepository}#${gitCommit}`, []),
    entry('local-pack@file:vendor/local-pack-1.0.0.tgz', []),
    entry('typescript@7.0.2', []),
  ],
});

// DEFECT (found by this counter-test, fixed in the reader): the same cause as for `file:` packages above. pnpm's writer leaves a key plain when its
// colons are followed by no space, so the GitHub, Git and local tarball keys below are plain
// scalars with a colon (only the scoped one is quoted, for its leading `@`); the reader refuses
// them as `syntax`, and the root's compiler, a registry package, is `launcher_unknown`.
test('readLockfile reads Git and tarball resolutions of other packages as no integrity', () => {
  const lockfile = lockfileOf(readText(otherResolutionsLockfile));
  assert.deepEqual(plain(lockfile).packages, {
    [`@demo/remote@${remoteTarball}`]: null,
    [`is-number@${githubTarball}`]: null,
    [`left-pad@${gitRepository}#${gitCommit}`]: null,
    'local-pack@file:vendor/local-pack-1.0.0.tgz': null,
    'typescript@7.0.2': sri('typescript@7.0.2'),
  });
  assert.equal(lockfile.importers.get('.')?.get('is-number'), githubTarball);
  assertFound(launcherIdentity(lockfile, '.', compiler), rootCompiler);
});

test('readLockfile reads CRLF line ends as it reads LF ones', () => {
  const crlf = workspaceLockfile.replaceAll('\n', '\r\n');
  assert.deepEqual(
    plain(lockfileOf(readText(crlf))),
    plain(lockfileOf(readText(workspaceLockfile))),
  );
});

test("readLockfile reads the repository's own lockfile and finds its compiler", () => {
  const file = join(import.meta.dirname, '..', '..', '..', 'pnpm-lock.yaml');
  const bytes = readFileSync(file);
  const lockfile = lockfileOf(readLockfile(bytes));
  const text = bytes.toString('utf8').replaceAll('\r\n', '\n');
  const found = launcherIdentity(lockfile, '.', compiler);
  if (found.outcome !== 'found')
    assert.fail(`the root compiler is found: ${JSON.stringify(found)}`);
  const { identity } = found;
  assert.equal(identity.importer, '.');
  assert.equal(identity.package, 'typescript');
  assert.equal(identity.bin, 'tsc');
  assert.match(identity.version, /^\d+\.\d+\.\d+$/);
  assert.ok(
    text.includes(
      `\n  typescript@${identity.version}:\n    resolution: {integrity: ${identity.integrity}}\n`,
    ),
    'the integrity is the one the entry of that version records',
  );
  // The root declares `typescript-5.9` as an alias of another compiler, every workspace package
  // links its siblings, and several importers are written `{}`.
  assertLauncherUnknown(
    launcherIdentity(lockfile, '.', { package: 'typescript-5.9', bin: 'tsc' }),
    'an alias is no identity',
  );
  assert.equal(
    launcherIdentity(lockfile, 'packages/stack-node', {
      package: '@temrax/core',
      bin: 'core',
    }).outcome,
    'unknown',
  );
  assert.equal(launcherIdentity(lockfile, 'packages/schema', compiler).outcome, 'undeclared');
  assert.equal(launcherIdentity(lockfile, 'packages/stack-node', compiler).outcome, 'undeclared');
});

// ---------------------------------------------------------------------------------------------
// readLockfile: refusals.

test('readLockfile refuses another lockfile version', () => {
  for (const line of [
    "lockfileVersion: '6.0'",
    "lockfileVersion: '6.1'",
    'lockfileVersion: 5.4',
    "lockfileVersion: '9.1'",
    "lockfileVersion: '10.0'",
  ])
    assertUnknownGap(
      readText(edited(smallestLockfile, "lockfileVersion: '9.0'", line)),
      ['version'],
      line,
    );
});

test('readLockfile refuses a file that is not a pnpm lockfile', () => {
  const npm =
    '{\n  "name": "demo",\n  "lockfileVersion": 3,\n  "requires": true,\n  "packages": {}\n}\n';
  const yarnClassic =
    '# THIS IS AN AUTOGENERATED FILE. DO NOT EDIT THIS FILE DIRECTLY.\n# yarn lockfile v1\n\n\ntypescript@7.0.2:\n  version "7.0.2"\n';
  const yarnBerry =
    '__metadata:\n  version: 8\n  cacheKey: 10c0\n\n"typescript@npm:7.0.2":\n  version: 7.0.2\n';
  for (const [name, text] of [
    ['npm', npm],
    ['Yarn 1', yarnClassic],
    ['Yarn 4', yarnBerry],
    ['empty', ''],
  ] as const)
    assert.equal(readText(text).outcome, 'unknown', name);
});

test('readLockfile refuses a byte order mark before the version line', () => {
  const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...encode(smallestLockfile)]);
  assertUnknownGap(readLockfile(bytes), ['unreadable'], 'byte order mark');
  // Twin: the same bytes without the mark read.
  assert.equal(readLockfile(encode(smallestLockfile)).outcome, 'read');
});

test('readLockfile refuses bytes that are not UTF-8', () => {
  const invalid: readonly (readonly [string, readonly number[]])[] = [
    ['a lone continuation byte', [0x80]],
    ['an invalid lead byte', [0xff]],
    ['an overlong slash', [0xc0, 0xaf]],
    ['an encoded surrogate', [0xed, 0xa0, 0x80]],
    ['a code point above U+10FFFF', [0xf4, 0x90, 0x80, 0x80]],
    ['a truncated sequence', [0xe2, 0x82]],
  ];
  for (const [name, bytes] of invalid) {
    const marker = 'specifier: 7.0.2';
    const read = readLockfile(withBytes(smallestLockfile, marker, [...encode(marker), ...bytes]));
    assertUnknownGap(read, ['unreadable'], name);
  }
  const utf16 = new Uint8Array(Buffer.from(smallestLockfile, 'utf16le'));
  assert.equal(readLockfile(utf16).outcome, 'unknown', 'UTF-16');
});

test('readLockfile refuses a tab anywhere', () => {
  const indented = edited(smallestLockfile, '    resolution:', '\tresolution:');
  assertUnknownGap(readText(indented), ['syntax'], 'a tab as indentation');
  const separated = edited(smallestLockfile, '        version: 7.0.2', '        version:\t7.0.2');
  assertUnknownGap(readText(separated), ['syntax'], 'a tab after the colon');
  const trailing = edited(smallestLockfile, '        version: 7.0.2', '        version: 7.0.2\t');
  assertUnknownGap(readText(trailing), ['syntax'], 'a trailing tab');
});

test('readLockfile refuses comments', () => {
  const fullLine = edited(smallestLockfile, 'importers:\n', '# generated by pnpm\nimporters:\n');
  assertUnknownGap(readText(fullLine), ['syntax'], 'a comment line');
  const trailing = edited(
    smallestLockfile,
    '        version: 7.0.2',
    '        version: 7.0.2 # pinned',
  );
  assertUnknownGap(readText(trailing), ['syntax'], 'a trailing comment');
});

test('readLockfile refuses an importer written twice', () => {
  const twice = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
      }),
      importer('.', {
        devDependencies: [{ name: 'typescript', specifier: '5.9.3', version: '5.9.3' }],
      }),
    ],
    packages: [registryPackage('typescript@5.9.3'), registryPackage('typescript@7.0.2')],
    snapshots: [entry('typescript@5.9.3', []), entry('typescript@7.0.2', [])],
  });
  assertUnknownGap(readText(twice), ['duplicate'], 'importer twice');
});

test('readLockfile refuses a package declared twice in one dependency kind', () => {
  const twice = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [
          { name: 'typescript', specifier: '7.0.2', version: '7.0.2' },
          { name: 'typescript', specifier: '5.9.3', version: '5.9.3' },
        ],
      }),
    ],
    packages: [registryPackage('typescript@5.9.3'), registryPackage('typescript@7.0.2')],
    snapshots: [entry('typescript@5.9.3', []), entry('typescript@7.0.2', [])],
  });
  assertUnknownGap(readText(twice), ['duplicate'], 'declaration twice');
});

test('a package declared in two dependency kinds of one importer is no identity', () => {
  const twice = lockfileText({
    importers: [
      importer('.', {
        dependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
        devDependencies: [{ name: 'typescript', specifier: '5.9.3', version: '5.9.3' }],
      }),
    ],
    packages: [registryPackage('typescript@5.9.3'), registryPackage('typescript@7.0.2')],
    snapshots: [entry('typescript@5.9.3', []), entry('typescript@7.0.2', [])],
  });
  // The note: the importer declares the package once among the three kinds.
  assertLauncherUnknown(identityIn(twice, '.', compiler), 'declared in two kinds');
});

test('readLockfile refuses a package entry written twice', () => {
  const twice = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
      }),
    ],
    packages: [
      registryPackage('typescript@7.0.2'),
      entry('typescript@7.0.2', [`resolution: {integrity: ${sri('another')}}`]),
    ],
    snapshots: [entry('typescript@7.0.2', [])],
  });
  assertUnknownGap(readText(twice), ['duplicate'], 'package entry twice');
});

test('a package entry written once plain and once quoted is one key twice', () => {
  const twice = edited(
    smallestLockfile,
    'snapshots:',
    `  'typescript@7.0.2':\n    resolution: {integrity: ${sri('another')}}\n\nsnapshots:`,
  );
  assertLauncherUnknown(identityIn(twice, '.', compiler), 'the same key in two spellings');
  const importerTwice = edited(
    smallestLockfile,
    'packages:\n',
    "  '.':\n    devDependencies:\n      typescript:\n        specifier: 5.9.3\n        version: 5.9.3\n\npackages:\n",
  );
  assertLauncherUnknown(identityIn(importerTwice, '.', compiler), 'importer in two spellings');
});

test('readLockfile refuses a field written twice in one entry', () => {
  const resolutionTwice = edited(
    smallestLockfile,
    `    resolution: {integrity: ${sri('typescript@7.0.2')}}\n`,
    `    resolution: {integrity: ${sri('typescript@7.0.2')}}\n    resolution: {integrity: ${sri('another')}}\n`,
  );
  assertUnknownGap(readText(resolutionTwice), ['duplicate'], 'resolution twice');
  const versionTwice = edited(
    smallestLockfile,
    '        version: 7.0.2\n',
    '        version: 7.0.2\n        version: 5.9.3\n',
  );
  // The note names no gaps; a third line in a declaration may be refused as either.
  assertUnknownGap(readText(versionTwice), ['duplicate', 'syntax'], 'version twice');
  const sectionTwice = `${smallestLockfile}\npackages:\n\n${registryPackage('typescript@7.0.2')}`;
  assertLauncherUnknown(identityIn(sectionTwice, '.', compiler), 'a top-level section twice');
  const integrityTwice = edited(
    smallestLockfile,
    `{integrity: ${sri('typescript@7.0.2')}}`,
    `{integrity: ${sri('typescript@7.0.2')}, integrity: ${sri('another')}}`,
  );
  assertLauncherUnknown(identityIn(integrityTwice, '.', compiler), 'integrity twice');
});

// The reader reads data and never evaluates: YAML that pnpm does not write may not make an
// identity, above all not one another reading of the same bytes would not make.
test('anchors, aliases and tags are outside the subset', () => {
  const anchored = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [
          { name: 'prettier', specifier: '3.10.1', version: '3.10.1' },
          { name: 'typescript', specifier: '7.0.2', version: '7.0.2' },
        ],
      }),
    ],
    packages: [
      entry('prettier@3.10.1', [`resolution: &shared {integrity: ${sri('prettier@3.10.1')}}`]),
      entry('typescript@7.0.2', ['resolution: *shared']),
    ],
    snapshots: [entry('prettier@3.10.1', []), entry('typescript@7.0.2', [])],
  });
  assertLauncherUnknown(identityIn(anchored, '.', compiler), 'an alias for the resolution');
  const tagged = edited(smallestLockfile, '        version: 7.0.2', '        version: !!str 7.0.2');
  assertLauncherUnknown(identityIn(tagged, '.', compiler), 'a tagged version');
});

test('a resolution that is not the entry’s own field gives no integrity', () => {
  // The flow mapping continues on the next line: it holds a tarball too.
  const continued = edited(
    smallestLockfile,
    `{integrity: ${sri('typescript@7.0.2')}}`,
    `{integrity: ${sri('typescript@7.0.2')},\n      tarball: https://downloads.example/typescript.tgz}`,
  );
  assertLauncherUnknown(identityIn(continued, '.', compiler), 'a flow mapping on two lines');
  // The entry holds no resolution of its own; a deeper or shallower one belongs elsewhere.
  const deeper = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
      }),
    ],
    packages: [
      entry('typescript@7.0.2', [
        'hasBin: true',
        'peerDependencies:',
        `  resolution: {integrity: ${sri('typescript@7.0.2')}}`,
      ]),
    ],
    snapshots: [entry('typescript@7.0.2', [])],
  });
  assertLauncherUnknown(identityIn(deeper, '.', compiler), 'a nested resolution');
  const shallower = edited(
    smallestLockfile,
    `    resolution: {integrity: ${sri('typescript@7.0.2')}}\n`,
    `    hasBin: true\n  resolution: {integrity: ${sri('typescript@7.0.2')}}\n`,
  );
  assertLauncherUnknown(identityIn(shallower, '.', compiler), 'a sibling key named resolution');
  // Only the packages section names a resolution; a snapshot never does.
  const inSnapshot = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
      }),
    ],
    packages: [registryPackage('jiti@2.6.1')],
    snapshots: [
      entry('jiti@2.6.1', []),
      entry('typescript@7.0.2', [`resolution: {integrity: ${sri('typescript@7.0.2')}}`]),
    ],
  });
  assertLauncherUnknown(identityIn(inSnapshot, '.', compiler), 'a resolution in a snapshot');
});

test('a declaration without its version is outside the subset, not undeclared', () => {
  const noVersion = edited(smallestLockfile, '        version: 7.0.2\n', '');
  assertLauncherUnknown(identityIn(noVersion, '.', compiler), 'no version');
  const misplaced = edited(smallestLockfile, '        version: 7.0.2\n', '    version: 7.0.2\n');
  assertLauncherUnknown(identityIn(misplaced, '.', compiler), 'the version one level up');
});

// ---------------------------------------------------------------------------------------------
// launcherIdentity: found, undeclared, unknown.

test('launcherIdentity finds the three tools of the root importer', () => {
  const lockfile = lockfileOf(readText(workspaceLockfile));
  assertFound(launcherIdentity(lockfile, '.', compiler), rootCompiler);
  assertFound(launcherIdentity(lockfile, '.', formatter), rootFormatter);
  assertFound(launcherIdentity(lockfile, '.', linter), rootLinter);
});

test('launcherIdentity finds the tools a workspace importer declares in each dependency kind', () => {
  const lockfile = lockfileOf(readText(workspaceLockfile));
  assertFound(launcherIdentity(lockfile, 'packages/app', compiler), appCompiler);
  assertFound(launcherIdentity(lockfile, 'packages/app', formatter), appFormatter);
  assertFound(launcherIdentity(lockfile, 'packages/app', linter), appLinter);
});

test('launcherIdentity answers undeclared for a tool the importer does not declare', () => {
  const lockfile = lockfileOf(readText(workspaceLockfile));
  for (const tool of [compiler, formatter, linter])
    assert.deepEqual(launcherIdentity(lockfile, 'packages/lib', tool), { outcome: 'undeclared' });
  const onlyCompiler = lockfileOf(readText(smallestLockfile));
  assert.deepEqual(launcherIdentity(onlyCompiler, '.', formatter), { outcome: 'undeclared' });
  assert.deepEqual(launcherIdentity(onlyCompiler, '.', linter), { outcome: 'undeclared' });
  // Twin: the declared one is found.
  assertFound(launcherIdentity(onlyCompiler, '.', compiler), rootCompiler);
});

test('launcherIdentity answers unknown for link:, file: and workspace: versions', () => {
  const lockfile = lockfileOf(readText(workspaceLockfile));
  assert.deepEqual(
    launcherIdentity(lockfile, 'packages/app', { package: '@demo/lib', bin: 'demo-lib' }),
    { outcome: 'unknown' },
  );
  // The same rule on a lockfile value as the type states it, apart from the reader.
  const declaredAs = (version: string, key: string): Lockfile => ({
    importers: new Map([['.', new Map([['vendored', version]])]]),
    packages: new Map([[key, sri(key)]]),
  });
  const vendored = { package: 'vendored', bin: 'vendored' };
  for (const version of ['file:vendor/vendored', 'link:vendor/vendored', 'workspace:*'])
    assert.deepEqual(
      launcherIdentity(declaredAs(version, `vendored@${version}`), '.', vendored),
      { outcome: 'unknown' },
      version,
    );
  // Twin: a registry version of the same shape is found.
  assertFound(
    launcherIdentity(declaredAs('1.0.0', 'vendored@1.0.0'), '.', vendored),
    identityOf('.', vendored, '1.0.0', 'vendored@1.0.0'),
  );
});

/** The smallest lockfile with the root's compiler declared as `declaration` instead. */
function compilerDeclaredAs(specifier: string, version: string, ...packages: string[]): string {
  return lockfileText({
    importers: [importer('.', { devDependencies: [{ name: 'typescript', specifier, version }] })],
    packages: [registryPackage('typescript@7.0.2'), ...packages],
    snapshots: [entry('typescript@7.0.2', [])],
  });
}

test('launcherIdentity answers unknown for an aliased compiler', () => {
  const nativeKey = '@typescript/native-preview@7.0.0-dev.20251201.1';
  const toAnotherPackage = compilerDeclaredAs(
    'npm:@typescript/native-preview@7.0.0-dev.20251201.1',
    nativeKey,
    registryPackage(nativeKey),
  );
  assert.deepEqual(identityIn(toAnotherPackage, '.', compiler), { outcome: 'unknown' });
  const toItsOwnName = compilerDeclaredAs('npm:typescript@7.0.2', 'typescript@7.0.2');
  assertLauncherUnknown(identityIn(toItsOwnName, '.', compiler), 'an alias written name@version');
  const writtenNpm = compilerDeclaredAs('npm:typescript@7.0.2', 'npm:typescript@7.0.2');
  assertLauncherUnknown(identityIn(writtenNpm, '.', compiler), 'a version written npm:');
});

test('launcherIdentity answers unknown for link:, file: and workspace: compilers', () => {
  const linked = compilerDeclaredAs('link:../tools/typescript', 'link:../tools/typescript');
  assert.deepEqual(identityIn(linked, '.', compiler), { outcome: 'unknown' });
  const fromFolder = compilerDeclaredAs(
    'file:vendor/typescript',
    'file:vendor/typescript',
    entry('typescript@file:vendor/typescript', [
      'resolution: {directory: vendor/typescript, type: directory}',
      'version: 7.0.2',
      'hasBin: true',
    ]),
  );
  assertLauncherUnknown(identityIn(fromFolder, '.', compiler), 'a file: version');
  const workspace = compilerDeclaredAs('workspace:*', 'workspace:*');
  assertLauncherUnknown(identityIn(workspace, '.', compiler), 'a workspace: version');
  // Twin: the registry version of the same lockfile is found.
  assertFound(identityIn(compilerDeclaredAs('7.0.2', '7.0.2'), '.', compiler), rootCompiler);
});

test('launcherIdentity answers unknown when the package entry is missing', () => {
  const missing = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
      }),
    ],
    packages: [registryPackage('typescript@5.9.3')],
    snapshots: [entry('typescript@5.9.3', [])],
  });
  assert.deepEqual(identityIn(missing, '.', compiler), { outcome: 'unknown' });
});

test('launcherIdentity answers unknown for an entry without an integrity resolution', () => {
  const forms: readonly (readonly [string, readonly string[]])[] = [
    ['no resolution', ['hasBin: true']],
    ['a tarball', ['resolution: {tarball: https://downloads.example/typescript-7.0.2.tgz}']],
    [
      'an integrity with a tarball',
      [
        `resolution: {integrity: ${sri('typescript@7.0.2')}, tarball: https://downloads.example/typescript-7.0.2.tgz}`,
      ],
    ],
    [
      'a Git commit',
      [`resolution: {commit: ${gitCommit}, repo: https://gitlab.example/demo/ts.git, type: git}`],
    ],
    ['a folder', ['resolution: {directory: vendor/typescript, type: directory}']],
  ];
  for (const [name, body] of forms) {
    const text = lockfileText({
      importers: [
        importer('.', {
          devDependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
        }),
      ],
      packages: [entry('typescript@7.0.2', body)],
      snapshots: [entry('typescript@7.0.2', [])],
    });
    assertLauncherUnknown(identityIn(text, '.', compiler), name);
  }
});

test('an integrity that is not an SRI string is no identity', () => {
  // The note: the entry holds `resolution: {integrity: <SRI>}`.
  for (const integrity of ['notansri', 'sha512-', "''"]) {
    const text = edited(
      smallestLockfile,
      `{integrity: ${sri('typescript@7.0.2')}}`,
      `{integrity: ${integrity}}`,
    );
    assertLauncherUnknown(identityIn(text, '.', compiler), integrity);
  }
});

test('launcherIdentity reads a lockfile value as the type states it', () => {
  const lockfile = (version: string, integrity: string | null): Lockfile => ({
    importers: new Map([['.', new Map([['eslint', version]])]]),
    packages: new Map([['eslint@9.39.1', integrity]]),
  });
  const withPeers = identityOf('.', linter, '9.39.1(jiti@2.6.1)', 'eslint@9.39.1');
  assertFound(
    launcherIdentity(lockfile('9.39.1(jiti@2.6.1)', sri('eslint@9.39.1')), '.', linter),
    withPeers,
  );
  assert.deepEqual(launcherIdentity(lockfile('9.39.1', null), '.', linter), {
    outcome: 'unknown',
  });
  assert.deepEqual(launcherIdentity(lockfile('9.39.2', sri('eslint@9.39.1')), '.', linter), {
    outcome: 'unknown',
  });
  assert.deepEqual(launcherIdentity(lockfile('eslint@9.39.1', sri('eslint@9.39.1')), '.', linter), {
    outcome: 'unknown',
  });
});

test('a patched compiler never drops its patch from the identity', () => {
  const patched =
    '5.9.3(patch_hash=4f2b8c0e1d3a5b7c9e1f3a5b7c9d1e3f5a7b9c1d3e5f7a9b1c3d5e7f9a1b3c5d)';
  const text = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [{ name: 'typescript', specifier: '5.9.3', version: patched }],
      }),
    ],
    packages: [registryPackage('typescript@5.9.3')],
    snapshots: [entry(`typescript@${patched}`, [])],
  });
  const reading = identityIn(text, '.', compiler);
  // Either no identity, or one whose version keeps the patch, so a changed patch changes the step.
  assert.ok(
    reading === 'lockfile_unknown' ||
      reading.outcome === 'unknown' ||
      (reading.outcome === 'found' && reading.identity.version === patched),
    JSON.stringify(reading),
  );
});

// ---------------------------------------------------------------------------------------------
// baseVersion.

test('baseVersion keeps a registry version without peers', () => {
  for (const version of ['7.0.2', '5.9.3', '0.0.1', '7.0.0-dev.20251201.1', '1.0.0-rc.1'])
    assert.equal(baseVersion(version), version, version);
});

test('baseVersion drops the peers of a registry version, nested ones included', () => {
  const cases: readonly (readonly [string, string])[] = [
    ['9.39.1(jiti@2.6.1)', '9.39.1'],
    ['9.39.1(@types/node@24.19.4)(jiti@2.6.1)', '9.39.1'],
    ['8.46.0(eslint@9.39.1(jiti@2.6.1))(typescript@5.9.3)', '8.46.0'],
    ['1.0.0-rc.1(@types/node@24.19.4)', '1.0.0-rc.1'],
  ];
  for (const [version, base] of cases) assert.equal(baseVersion(version), base, version);
});

test('baseVersion is null for a version that is not the registry’s', () => {
  for (const version of [
    'link:../core',
    'file:vendor/vendored',
    'file:vendor/local-pack-1.0.0.tgz',
    'workspace:*',
    'workspace:^1.0.0',
    'npm:typescript@7.0.2',
    'typescript@5.9.3',
    '@typescript/native-preview@7.0.0-dev.20251201.1',
    githubTarball,
    `${gitRepository}#${gitCommit}`,
    '',
  ])
    assert.equal(baseVersion(version), null, version);
});

// ---------------------------------------------------------------------------------------------
// launcherTool.

test('launcherTool is pkg- and 48 lowercase hex digits', () => {
  for (const identity of [rootCompiler, rootFormatter, rootLinter, appCompiler])
    assert.match(launcherTool(identity), /^pkg-[0-9a-f]{48}$/);
});

test('launcherTool is the same for equal identities and on every call', () => {
  const copy: LauncherIdentity = {
    importer: '.',
    package: 'typescript',
    version: '7.0.2',
    integrity: sri('typescript@7.0.2'),
    bin: 'tsc',
  };
  assert.equal(launcherTool(rootCompiler), launcherTool(rootCompiler));
  assert.equal(launcherTool(copy), launcherTool(rootCompiler));
});

test('launcherTool differs when any identity field differs', () => {
  const variants: LauncherIdentity[] = [
    rootCompiler,
    { ...rootCompiler, importer: 'packages/app' },
    { ...rootCompiler, package: 'typescript-next' },
    { ...rootCompiler, version: '7.0.3' },
    { ...rootCompiler, version: '7.0.2(jiti@2.6.1)' },
    { ...rootCompiler, integrity: sri('typescript@7.0.2 rebuilt') },
    { ...rootCompiler, bin: 'tsserver' },
  ];
  const tools = new Set(variants.map(launcherTool));
  assert.equal(tools.size, variants.length);
});

test('launcherTool keeps field boundaries: shifted text between fields is another identity', () => {
  const separators = ['', '\n', '\0', ':', '@', '|', ' ', ',', '/', '"', '\t'];
  const fields = ['importer', 'package', 'version', 'integrity', 'bin'] as const;
  for (const separator of separators)
    for (let index = 0; index + 1 < fields.length; index += 1) {
      const left = fields[index]!;
      const right = fields[index + 1]!;
      const one: LauncherIdentity = { ...rootCompiler, [left]: 'a', [right]: `b${separator}c` };
      const two: LauncherIdentity = { ...rootCompiler, [left]: `a${separator}b`, [right]: 'c' };
      assert.notEqual(
        launcherTool(one),
        launcherTool(two),
        `${left}/${right} with ${JSON.stringify(separator)}`,
      );
    }
});

// ---------------------------------------------------------------------------------------------
// checkSteps with a real lockfile and no node_modules.

const typecheckFlags = [
  '--noEmit',
  '--incremental',
  'false',
  '--composite',
  'false',
  '--pretty',
  'false',
];
const buildFlags = [
  '--incremental',
  'false',
  '--composite',
  'false',
  '--pretty',
  'false',
  '--noEmitOnError',
];
const noWorkspaces = { outcome: 'found', folders: [] } as const;
const appAndLib = { outcome: 'found', folders: ['packages/app', 'packages/lib'] } as const;
const typecheckConfiguration = '{ "compilerOptions": { "strict": true, "noEmit": true } }\n';
const buildConfiguration = '{ "compilerOptions": { "outDir": "dist" }, "include": ["src"] }\n';

function project(t: TestContext, files: Readonly<Record<string, string | Uint8Array>>): string {
  const root = mkdtempSync(join(tmpdir(), 'launchers-gegenprobe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, content] of Object.entries(files)) {
    const file = join(root, ...path.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  return root;
}

function workspaceProject(t: TestContext, lockfile: string | null): string {
  const files: Record<string, string> = {
    'package.json': '{ "name": "demo", "private": true }\n',
    'pnpm-workspace.yaml': "packages:\n  - 'packages/*'\n",
    'tsconfig.json': typecheckConfiguration,
    'packages/app/package.json': '{ "name": "@demo/app" }\n',
    'packages/app/tsconfig.json': typecheckConfiguration,
    'packages/app/src/index.ts': 'export const app = 1;\n',
    'packages/lib/package.json': '{ "name": "@demo/lib" }\n',
    'packages/lib/tsconfig.json': typecheckConfiguration,
    'packages/lib/src/index.ts': 'export const lib = 1;\n',
  };
  if (lockfile !== null) files['pnpm-lock.yaml'] = lockfile;
  return project(t, files);
}

function plannedSteps(result: CheckSteps): readonly Step[] {
  if (result.outcome !== 'found') assert.fail(`the checks are planned: ${JSON.stringify(result)}`);
  return result.steps;
}

function stepLabelled(steps: readonly Step[], label: string): Step {
  const found = steps.filter((step) => step.label === label);
  assert.equal(found.length, 1, `one step labelled ${label}: ${steps.map((step) => step.label)}`);
  return found[0]!;
}

/** The compiler step whose `-p` names `configuration` and whose flags start with `flags[0]`. */
function compilerStep(
  steps: readonly Step[],
  flags: readonly string[],
  configuration: string,
): Step {
  const found = steps.filter(
    (step) =>
      step.command.args[0] === flags[0] &&
      step.command.args[step.command.args.indexOf('-p') + 1] === configuration,
  );
  assert.equal(found.length, 1, `one step for ${configuration}: ${JSON.stringify(steps)}`);
  return found[0]!;
}

function assertNamesNoLauncher(step: Step, root: string): void {
  assert.match(step.command.tool, /^pkg-[0-9a-f]{48}$/, step.label);
  assert.equal(step.command.cwd, '.', step.label);
  for (const argument of step.command.args) {
    assert.ok(!argument.includes('node_modules'), `${step.label}: ${argument}`);
    assert.ok(!argument.includes(root), `${step.label}: ${argument}`);
    assert.ok(!/^([A-Za-z]:)?[\\/]/.test(argument), `${step.label}: ${argument} is absolute`);
    assert.ok(
      !/(^|[\\/])(tsc|prettier|eslint)(\.[cm]?js)?$/.test(argument),
      `${step.label}: ${argument} names a launcher`,
    );
  }
}

function refusal(result: CheckSteps): string {
  return result.outcome === 'refused' ? result.reason : `planned ${result.steps.length} steps`;
}

test('the root type check runs the root compiler by identity with the tool’s own flags', (t) => {
  const root = project(t, {
    'pnpm-lock.yaml': smallestLockfile,
    'tsconfig.json': typecheckConfiguration,
  });
  assert.equal(existsSync(join(root, 'node_modules')), false);
  const steps = plannedSteps(checkSteps({ root, required: [], workspaces: noWorkspaces }));
  const typecheck = stepLabelled(steps, 'typecheck');
  assert.deepEqual(typecheck.command, {
    tool: launcherTool(rootCompiler),
    args: [...typecheckFlags, '-p', 'tsconfig.json'],
    cwd: '.',
  });
  assertNamesNoLauncher(typecheck, root);
});

test('a workspace with its own compiler checks with it; one without uses the root’s', (t) => {
  const root = workspaceProject(t, workspaceLockfile);
  const steps = plannedSteps(checkSteps({ root, required: [], workspaces: appAndLib }));
  const atRoot = compilerStep(steps, typecheckFlags, 'tsconfig.json');
  const app = compilerStep(steps, typecheckFlags, 'packages/app/tsconfig.json');
  const lib = compilerStep(steps, typecheckFlags, 'packages/lib/tsconfig.json');
  assert.equal(atRoot.command.tool, launcherTool(rootCompiler));
  assert.equal(app.command.tool, launcherTool(appCompiler));
  assert.equal(lib.command.tool, launcherTool(rootCompiler));
  assert.notEqual(app.command.tool, lib.command.tool);
  assert.deepEqual(app.command.args, [...typecheckFlags, '-p', 'packages/app/tsconfig.json']);
  for (const step of steps) assertNamesNoLauncher(step, root);
});

test('a workspace builds with its own compiler, else with the root’s', (t) => {
  const root = workspaceProject(t, workspaceLockfile);
  writeFileSync(join(root, 'packages', 'app', 'tsconfig.json'), buildConfiguration);
  writeFileSync(join(root, 'packages', 'lib', 'tsconfig.json'), buildConfiguration);
  const steps = plannedSteps(checkSteps({ root, required: ['build'], workspaces: appAndLib }));
  const app = compilerStep(steps, buildFlags, 'packages/app/tsconfig.json');
  const lib = compilerStep(steps, buildFlags, 'packages/lib/tsconfig.json');
  assert.deepEqual(app.command, {
    tool: launcherTool(appCompiler),
    args: [...buildFlags, '-p', 'packages/app/tsconfig.json'],
    cwd: '.',
  });
  assert.equal(lib.command.tool, launcherTool(rootCompiler));
  for (const step of steps) assertNamesNoLauncher(step, root);
});

test('the format check and the lint run the root’s Prettier and ESLint by identity', (t) => {
  const root = workspaceProject(t, workspaceLockfile);
  const steps = plannedSteps(
    checkSteps({ root, required: ['format', 'lint'], workspaces: appAndLib }),
  );
  assert.deepEqual(stepLabelled(steps, 'format').command, {
    tool: launcherTool(rootFormatter),
    args: ['--check', '.'],
    cwd: '.',
  });
  assert.deepEqual(stepLabelled(steps, 'lint').command, {
    tool: launcherTool(rootLinter),
    args: ['--max-warnings', '0', '.'],
    cwd: '.',
  });
  for (const step of steps) assertNamesNoLauncher(step, root);
  // Twin: without the kinds required, neither step is planned.
  const unrequired = plannedSteps(checkSteps({ root, required: [], workspaces: appAndLib }));
  assert.deepEqual(
    unrequired.filter((step) => step.label === 'format' || step.label === 'lint'),
    [],
  );
});

test('an installed node_modules changes nothing in the plan', (t) => {
  const root = workspaceProject(t, workspaceLockfile);
  const required: CheckKind[] = ['format', 'lint'];
  const before = checkSteps({ root, required, workspaces: appAndLib });
  assert.equal(before.outcome, 'found');
  const installed: Record<string, string> = {
    'node_modules/typescript/package.json':
      '{ "name": "typescript", "version": "6.6.6", "bin": { "tsc": "bin/tsc" } }\n',
    'node_modules/typescript/bin/tsc': '#!/usr/bin/env node\n',
    'node_modules/.bin/tsc': '#!/bin/sh\n',
    'node_modules/prettier/package.json':
      '{ "name": "prettier", "version": "3.10.1", "bin": "bin/prettier.cjs" }\n',
    'node_modules/.pnpm/lock.yaml': workspaceLockfile,
    'packages/app/node_modules/typescript/package.json':
      '{ "name": "typescript", "version": "5.9.3", "bin": { "tsc": "bin/tsc" } }\n',
  };
  for (const [path, content] of Object.entries(installed)) {
    const file = join(root, ...path.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  assert.deepEqual(checkSteps({ root, required, workspaces: appAndLib }), before);
});

test('a changed version or integrity of the tool changes the step; another package does not', (t) => {
  const typecheckOf = (lockfile: string): Step => {
    const root = project(t, {
      'pnpm-lock.yaml': lockfile,
      'tsconfig.json': typecheckConfiguration,
    });
    return stepLabelled(
      plannedSteps(checkSteps({ root, required: [], workspaces: noWorkspaces })),
      'typecheck',
    );
  };
  const original = typecheckOf(workspaceLockfile);
  // Another package's version, a specifier and another package's integrity: the same step.
  const otherVersion = edited(
    edited(
      workspaceLockfile,
      '      prettier:\n        specifier: 3.10.1\n        version: 3.10.1\n',
      '      prettier:\n        specifier: 3.6.2\n        version: 3.6.2\n',
    ),
    `  prettier@3.10.1:\n    resolution: {integrity: ${sri('prettier@3.10.1')}}\n    engines: {node: '>=14'}\n    hasBin: true\n\n`,
    '',
  );
  assert.deepEqual(typecheckOf(otherVersion), original, 'another package’s version');
  const otherSpecifier = edited(
    workspaceLockfile,
    '        specifier: 7.0.2\n',
    '        specifier: ^7.0.0\n',
  );
  assert.deepEqual(typecheckOf(otherSpecifier), original, 'the compiler’s specifier');
  const otherIntegrity = edited(
    workspaceLockfile,
    `{integrity: ${sri('jiti@2.6.1')}}`,
    `{integrity: ${sri('jiti rebuilt')}}`,
  );
  assert.deepEqual(typecheckOf(otherIntegrity), original, 'another package’s integrity');
  // The compiler's integrity or version: another step.
  const compilerIntegrity = edited(
    workspaceLockfile,
    `{integrity: ${sri('typescript@7.0.2')}}`,
    `{integrity: ${sri('typescript rebuilt')}}`,
  );
  const rebuilt = typecheckOf(compilerIntegrity);
  assert.notEqual(rebuilt.command.tool, original.command.tool);
  assert.equal(
    rebuilt.command.tool,
    launcherTool({ ...rootCompiler, integrity: sri('typescript rebuilt') }),
  );
  const compilerVersion = edited(
    edited(
      workspaceLockfile,
      '        specifier: 7.0.2\n        version: 7.0.2\n',
      '        specifier: 7.0.2\n        version: 5.9.3\n',
    ),
    '      typescript:\n        specifier: 7.0.2\n',
    '      typescript:\n        specifier: 5.9.3\n',
  );
  const older = typecheckOf(compilerVersion);
  assert.equal(
    older.command.tool,
    launcherTool(identityOf('.', compiler, '5.9.3', 'typescript@5.9.3')),
  );
});

test('a project without pnpm-lock.yaml refuses launcher_unknown when a tool is needed', (t) => {
  const typed = project(t, { 'tsconfig.json': typecheckConfiguration });
  assert.equal(
    refusal(checkSteps({ root: typed, required: [], workspaces: noWorkspaces })),
    'launcher_unknown',
  );
  const untyped = project(t, { 'package.json': '{ "name": "demo" }\n' });
  for (const kind of ['format', 'lint'] as const)
    assert.equal(
      refusal(checkSteps({ root: untyped, required: [kind], workspaces: noWorkspaces })),
      'launcher_unknown',
      kind,
    );
  // Twin: without a tool to run, the plan is empty and found.
  assert.deepEqual(checkSteps({ root: untyped, required: [], workspaces: noWorkspaces }), {
    outcome: 'found',
    steps: [],
  });
});

test('an unreadable pnpm-lock.yaml refuses launcher_unknown when a tool is needed', (t) => {
  const unreadable: readonly (readonly [string, string | Uint8Array | null])[] = [
    [
      'another version',
      edited(workspaceLockfile, "lockfileVersion: '9.0'", "lockfileVersion: '6.0'"),
    ],
    ['a byte order mark', new Uint8Array([0xef, 0xbb, 0xbf, ...encode(workspaceLockfile)])],
    ['a comment', `${workspaceLockfile}# end\n`],
    ['a folder', null],
  ];
  for (const [name, content] of unreadable) {
    const files: Record<string, string | Uint8Array> = { 'tsconfig.json': typecheckConfiguration };
    if (content !== null) files['pnpm-lock.yaml'] = content;
    const root = project(t, files);
    if (content === null) mkdirSync(join(root, 'pnpm-lock.yaml'));
    assert.equal(
      refusal(checkSteps({ root, required: [], workspaces: noWorkspaces })),
      'launcher_unknown',
      name,
    );
    assert.equal(
      refusal(checkSteps({ root, required: ['format'], workspaces: noWorkspaces })),
      'launcher_unknown',
      `${name}, format`,
    );
    // Twin: the same project without a TypeScript configuration and no required kind plans.
    rmSync(join(root, 'tsconfig.json'));
    assert.deepEqual(checkSteps({ root, required: [], workspaces: noWorkspaces }), {
      outcome: 'found',
      steps: [],
    });
  }
});

test('projectLockfile reads the file at the root and is unknown without one', (t) => {
  const root = project(t, { 'pnpm-lock.yaml': workspaceLockfile });
  assert.deepEqual(
    plain(lockfileOf(projectLockfile(root))),
    plain(lockfileOf(readText(workspaceLockfile))),
  );
  const empty = project(t, {});
  assert.equal(projectLockfile(empty).outcome, 'unknown');
  mkdirSync(join(empty, 'pnpm-lock.yaml'));
  assert.equal(projectLockfile(empty).outcome, 'unknown');
});

test('a tool the importer does not declare keeps its own reason', (t) => {
  const withoutTools = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [{ name: 'jiti', specifier: '2.6.1', version: '2.6.1' }],
      }),
    ],
    packages: [registryPackage('jiti@2.6.1')],
    snapshots: [entry('jiti@2.6.1', [])],
  });
  const typed = project(t, {
    'pnpm-lock.yaml': withoutTools,
    'tsconfig.json': typecheckConfiguration,
  });
  assert.equal(
    refusal(checkSteps({ root: typed, required: [], workspaces: noWorkspaces })),
    'compiler_unavailable',
  );
  const untyped = project(t, { 'pnpm-lock.yaml': withoutTools });
  assert.equal(
    refusal(checkSteps({ root: untyped, required: ['format'], workspaces: noWorkspaces })),
    'format_tool_unavailable',
  );
  assert.equal(
    refusal(checkSteps({ root: untyped, required: ['lint'], workspaces: noWorkspaces })),
    'lint_tool_unavailable',
  );
  // Twin: with the three tools declared, the same project plans all three kinds.
  const declared = project(t, {
    'pnpm-lock.yaml': workspaceLockfile,
    'tsconfig.json': typecheckConfiguration,
  });
  const steps = plannedSteps(
    checkSteps({ root: declared, required: ['format', 'lint'], workspaces: noWorkspaces }),
  );
  assert.deepEqual(steps.map((step) => step.label).sort(), ['format', 'lint', 'typecheck']);
});

test('a workspace without a compiler of its own or the root’s is compiler_unavailable', (t) => {
  // The root declares only Prettier; `packages/lib` declares nothing and has its own check.
  const rootWithoutCompiler = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [{ name: 'prettier', specifier: '3.10.1', version: '3.10.1' }],
      }),
      importer('packages/lib', {}),
    ],
    packages: [registryPackage('prettier@3.10.1')],
    snapshots: [entry('prettier@3.10.1', [])],
  });
  const root = project(t, {
    'pnpm-lock.yaml': rootWithoutCompiler,
    'packages/lib/tsconfig.json': typecheckConfiguration,
    'packages/lib/src/index.ts': 'export const lib = 1;\n',
  });
  const workspaces = { outcome: 'found', folders: ['packages/lib'] } as const;
  assert.equal(refusal(checkSteps({ root, required: [], workspaces })), 'compiler_unavailable');
});

test('a workspace whose own compiler is not read exactly never falls back to the root’s', (t) => {
  const linkedInApp = edited(
    workspaceLockfile,
    '      typescript:\n        specifier: 5.9.3\n        version: 5.9.3\n',
    '      typescript:\n        specifier: link:../../tools/typescript\n        version: link:../../tools/typescript\n',
  );
  const root = workspaceProject(t, linkedInApp);
  assert.equal(
    refusal(checkSteps({ root, required: [], workspaces: appAndLib })),
    'launcher_unknown',
  );
});

test('an aliased root compiler or one without an integrity refuses launcher_unknown', (t) => {
  const nativeKey = '@typescript/native-preview@7.0.0-dev.20251201.1';
  const aliased = compilerDeclaredAs(
    'npm:@typescript/native-preview@7.0.0-dev.20251201.1',
    nativeKey,
    registryPackage(nativeKey),
  );
  const tarball = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
      }),
    ],
    packages: [
      entry('typescript@7.0.2', [
        'resolution: {tarball: https://downloads.example/typescript-7.0.2.tgz}',
      ]),
    ],
    snapshots: [entry('typescript@7.0.2', [])],
  });
  for (const [name, lockfile] of [
    ['alias', aliased],
    ['tarball', tarball],
  ] as const) {
    const root = project(t, {
      'pnpm-lock.yaml': lockfile,
      'tsconfig.json': typecheckConfiguration,
    });
    assert.equal(
      refusal(checkSteps({ root, required: [], workspaces: noWorkspaces })),
      'launcher_unknown',
      name,
    );
  }
});

test('the format check reads Prettier from the root importer, not from a workspace', (t) => {
  // `packages/app` declares Prettier, the root does not: the format step's target is the root.
  const onlyInApp = lockfileText({
    importers: [
      importer('.', {
        devDependencies: [{ name: 'typescript', specifier: '7.0.2', version: '7.0.2' }],
      }),
      importer('packages/app', {
        devDependencies: [{ name: 'prettier', specifier: '3.6.2', version: '3.6.2' }],
      }),
    ],
    packages: [registryPackage('prettier@3.6.2'), registryPackage('typescript@7.0.2')],
    snapshots: [entry('prettier@3.6.2', []), entry('typescript@7.0.2', [])],
  });
  const root = project(t, { 'pnpm-lock.yaml': onlyInApp });
  const workspaces = { outcome: 'found', folders: ['packages/app'] } as const;
  assert.equal(
    refusal(checkSteps({ root, required: ['format'], workspaces })),
    'format_tool_unavailable',
  );
});

// DEFECT (found by this counter-test, fixed in the reader): the plan-level consequence of the refused `file:` keys above. The root's compiler is a
// registry package with its integrity, yet the type check is refused `launcher_unknown` because
// another package of the lockfile comes from a local folder.
test('a file: dependency of another package keeps the compiler’s type check', (t) => {
  const root = project(t, {
    'pnpm-lock.yaml': fileDependenciesLockfile,
    'tsconfig.json': typecheckConfiguration,
  });
  const steps = plannedSteps(checkSteps({ root, required: [], workspaces: noWorkspaces }));
  assert.equal(stepLabelled(steps, 'typecheck').command.tool, launcherTool(rootCompiler));
});

test('describe carries the pkg- tools through the protocol reader exactly', (t) => {
  // The note: no schema changes, the tool name fits the identifier grammar.
  const root = workspaceProject(t, workspaceLockfile);
  const stack = nodeStack({
    root,
    runners: [],
    checks: ['format', 'lint'],
    workspaces: () => appAndLib,
  });
  const request = stackRequestText('describe', '0123456789abcdef0123456789abcdef01234567', {});
  const answer = parseStackResponse<'describe'>(serveStackRequest(request, stack), request);
  if (answer.outcome !== 'answered') assert.fail(`describe answers: ${JSON.stringify(answer)}`);
  const tools = new Set(answer.output.fixed.map((step) => step.command.tool));
  assert.deepEqual(
    [...tools].sort(),
    [rootCompiler, appCompiler, rootFormatter, rootLinter].map(launcherTool).sort(),
  );
  // Twin: a project whose lockfile is unreadable answers `unavailable`, never an empty plan.
  writeFileSync(join(root, 'pnpm-lock.yaml'), `# generated\n${workspaceLockfile}`);
  const refused = parseStackResponse<'describe'>(serveStackRequest(request, stack), request);
  assert.deepEqual(
    { outcome: refused.outcome, reason: refused.outcome === 'refused' ? refused.reason : null },
    { outcome: 'refused', reason: 'unavailable' },
  );
});

// ---------------------------------------------------------------------------------------------
// Where the note is silent: the readings below are recorded, not asserted. `SILENT:` marks a
// reading the implementation shares, `DISAGREEMENT:` one it does not.

const shared = { todo: 'SILENT: the note is silent; the implementation shares this reading' };
const disagreement = { todo: 'DISAGREEMENT: the note is silent or ambiguous; see the comment' };

test('SILENT: an importer the lockfile does not hold declares nothing', shared, () => {
  const lockfile = lockfileOf(readText(smallestLockfile));
  assert.deepEqual(launcherIdentity(lockfile, 'packages/absent', compiler), {
    outcome: 'undeclared',
  });
});

// DISAGREEMENT: pnpm 11.9.0 writes `specifier: npm:typescript@7.0.2` with `version: 7.0.2` for an
// alias to the package's own name, so only the specifier shows the alias. The note makes "an alias
// (`npm:`)" `launcher_unknown`; the implementation reads the version alone and finds the identity.
// The identity it finds names exactly the package pnpm installs (the run binds name, version,
// integrity and `bin`), so this is a wording gap, not a wrong tool: either the note says "an alias
// to another package", or the reader also refuses an `npm:` specifier.
test('DISAGREEMENT: an alias to the same name is still an alias', disagreement, () => {
  const sameName = compilerDeclaredAs('npm:typescript@7.0.2', '7.0.2');
  assertLauncherUnknown(identityIn(sameName, '.', compiler), 'an alias to the same name');
});

// DISAGREEMENT: YAML forbids a key twice in any mapping, and pnpm's own loader refuses such a file;
// the reader checks uniqueness where the identity is read (importers, declarations, packages) but
// reads two equal snapshot keys. The identity does not depend on snapshots, so this costs nothing
// but a lockfile the reader takes and pnpm refuses (the install then fails, never a wrong tool).
test(
  'DISAGREEMENT: duplicate snapshot keys are refused like any duplicate YAML key',
  disagreement,
  () => {
    const twice = edited(
      smallestLockfile,
      '  typescript@7.0.2: {}\n',
      '  typescript@7.0.2: {}\n\n  typescript@7.0.2: {}\n',
    );
    assert.equal(readText(twice).outcome, 'unknown');
  },
);

test('SILENT: the deprecated text pnpm records is read', shared, () => {
  const text = edited(
    smallestLockfile,
    `    resolution: {integrity: ${sri('typescript@7.0.2')}}\n`,
    `    resolution: {integrity: ${sri('typescript@7.0.2')}}\n    deprecated: This version is no longer supported, please upgrade. See the changelog.\n`,
  );
  assertFound(identityIn(text, '.', compiler), rootCompiler);
});

test('SILENT: catalogs and a catalog: specifier are read', shared, () => {
  const text = edited(
    edited(smallestLockfile, '        specifier: 7.0.2\n', "        specifier: 'catalog:'\n"),
    'importers:\n',
    'catalogs:\n  default:\n    typescript:\n      specifier: 7.0.2\n      version: 7.0.2\n\nimporters:\n',
  );
  assertFound(identityIn(text, '.', compiler), rootCompiler);
});

test('SILENT: overrides and a pnpmfile checksum are read', shared, () => {
  const text = edited(
    smallestLockfile,
    'importers:\n',
    `overrides:\n  typescript: 7.0.2\n\npnpmfileChecksum: ${sri('pnpmfile').replace('sha512', 'sha256')}\n\nimporters:\n`,
  );
  assertFound(identityIn(text, '.', compiler), rootCompiler);
});

test('SILENT: malformed versions have no base version', shared, () => {
  for (const version of [
    '^7.0.2',
    'latest',
    'v7.0.2',
    '7.0',
    '7.0.2(jiti@2.6.1',
    '7.0.2)',
    '7.0.2()',
  ])
    assert.equal(baseVersion(version), null, version);
});

test('SILENT: launcherTool does not depend on the order of the identity’s fields', shared, () => {
  const reordered: LauncherIdentity = {
    bin: 'tsc',
    integrity: sri('typescript@7.0.2'),
    version: '7.0.2',
    package: 'typescript',
    importer: '.',
  };
  assert.equal(launcherTool(reordered), launcherTool(rootCompiler));
});
