// The release path's rules, each with its permitted twin: the workflows refuse untrusted triggers,
// tokens, unpinned actions and write permissions outside the publishing job; a tag publishes only
// a released version; the shipped file list is derived from the sources; a changed tarball or a
// private package never reaches npm. Every package name, version and file below is invented
// unless it is read from this repository.
import '../../packages/supervisor/test/support/helper-store.ts';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareDeclarations } from '../build-package.ts';
import { builtTarget } from '../built-package-hooks.ts';
import {
  checkCiWorkflow,
  checkManifests,
  checkPacked,
  checkReleaseWorkflow,
  checkTag,
  compareFiles,
  dryRunReport,
  entryLines,
  expectedFiles,
  npmQualifies,
  parseArguments,
  publish,
  readRelease,
  readWorkspace,
  releaseSet,
  REPOSITORY_URL,
  setVersion,
  sha512,
  type Manifest,
  type WorkspacePackage,
} from '../release.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const releaseYml = readFileSync(join(root, '.github/workflows/release.yml'), 'utf8');
const ciYml = readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8');
const engine = (
  JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Manifest & {
    engines: { node: string };
  }
).engines.node;

function scratch(t: test.TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'temrax-release-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function changed(text: string, from: string, to: string): string {
  assert.ok(text.includes(from), `fixture anchor missing: ${from}`);
  return text.replace(from, to);
}

// ---- Workflows ----

test('the release workflow follows the release rules as committed', () => {
  assert.deepEqual(checkReleaseWorkflow(releaseYml), []);
  assert.deepEqual(checkCiWorkflow(ciYml), []);
});

test('the release workflow refuses every untrusted or manual trigger', () => {
  for (const trigger of [
    'pull_request_target',
    'pull_request',
    'workflow_dispatch',
    'workflow_run',
    'issue_comment',
  ]) {
    const text = changed(releaseYml, 'on:\n  push:\n', `on:\n  ${trigger}:\n  push:\n`);
    assert.ok(checkReleaseWorkflow(text).length > 0, trigger);
  }
  const branches = changed(
    releaseYml,
    "    tags:\n      - 'v*'\n",
    '    branches:\n      - main\n',
  );
  assert.ok(checkReleaseWorkflow(branches).some((line) => line.includes('pushed v* tags')));
});

test('only the publish job may request an OIDC token, in its environment', () => {
  const build = changed(
    releaseYml,
    '    outputs:\n',
    '    permissions:\n      id-token: write\n    outputs:\n',
  );
  assert.ok(checkReleaseWorkflow(build).length > 0);
  const inBuild = changed(
    releaseYml,
    '    timeout-minutes: 15\n    permissions:\n      contents: read\n    outputs:',
    '    timeout-minutes: 15\n    permissions:\n      contents: read\n      id-token: write\n    outputs:',
  );
  assert.ok(checkReleaseWorkflow(inBuild).includes('job build grants id-token: write'));
  const write = changed(
    releaseYml,
    '      contents: read\n      id-token: write',
    '      contents: write\n      id-token: write',
  );
  assert.ok(checkReleaseWorkflow(write).includes('job publish grants contents: write'));
  const top = changed(releaseYml, 'permissions: {}', 'permissions: write-all');
  assert.ok(checkReleaseWorkflow(top).length > 0);
  const noEnvironment = changed(releaseYml, '    environment: npm-release\n', '');
  assert.ok(
    checkReleaseWorkflow(noEnvironment).includes('job publish must run in environment npm-release'),
  );
  const noToken = changed(releaseYml, '      id-token: write\n', '');
  assert.ok(checkReleaseWorkflow(noToken).includes('job publish must request id-token: write'));
});

test('the release workflow refuses tokens, secrets, unpinned actions and other runners', () => {
  const token = changed(
    releaseYml,
    '        run: node scripts/release.ts publish --from "$RUNNER_TEMP/release"\n',
    '        run: node scripts/release.ts publish --from "$RUNNER_TEMP/release"\n        env:\n          NODE_AUTH_TOKEN: ${{ secrets.NPM_TOKEN }}\n',
  );
  assert.ok(checkReleaseWorkflow(token).some((line) => line.includes('secret')));
  assert.ok(checkReleaseWorkflow(token).some((line) => line.includes('npm token')));
  const unpinned = changed(
    releaseYml,
    'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1',
    'actions/setup-node@v7',
  );
  assert.ok(checkReleaseWorkflow(unpinned).some((line) => line.includes('not pinned')));
  const runner = releaseYml.replaceAll('runs-on: ubuntu-latest', 'runs-on: ubicloud-standard-2');
  assert.ok(checkReleaseWorkflow(runner).some((line) => line.includes('ubuntu-latest')));
  const tools = changed(
    releaseYml,
    '      - name: Publish the checked tarballs',
    '      - run: pnpm install --frozen-lockfile\n      - name: Publish the checked tarballs',
  );
  assert.ok(
    checkReleaseWorkflow(tools).includes('job publish must not install or run package tools'),
  );
  const event = changed(
    releaseYml,
    'run: node scripts/release.ts check-workflows',
    'run: echo ${{ github.event.head_commit.message }}',
  );
  assert.ok(checkReleaseWorkflow(event).some((line) => line.includes('event data')));
});

test('CI never requests an OIDC token, reads a secret or publishes', () => {
  const oidc = changed(
    ciYml,
    '  resources-docker:\n',
    '  resources-docker:\n    permissions:\n      id-token: write\n',
  );
  assert.ok(checkCiWorkflow(oidc).includes('ci.yml requests an OIDC token'));
  // The job `secrets` in a condition is no secret; the secrets context is.
  assert.ok(ciYml.includes("needs.plan.outputs.secrets == 'true'"));
  for (const form of ['${{ secrets.NPM }}', '${{secrets.NPM}}', 'x: secrets.NPM']) {
    const secret = changed(
      ciYml,
      '  resources-docker:\n',
      `  resources-docker:\n    env:\n      T: ${form}\n`,
    );
    assert.ok(checkCiWorkflow(secret).includes('ci.yml uses a secret or token'), form);
  }
  const real = changed(
    ciYml,
    '      - name: Run the resource tests against Docker\n',
    '      - run: node scripts/release.ts publish --from x\n      - name: Run the resource tests against Docker\n',
  );
  assert.ok(checkCiWorkflow(real).includes('ci.yml publishes'));
  // CI has no release job: the tag workflow packs, dry-runs and runs the suite before publishing.
  assert.ok(!/release\.ts (?:pack|suite|publish)/.test(ciYml));
});

// ---- Release set and manifests ----

test('the release set is the CLI and the router with their workspace dependencies, dependencies first', () => {
  const set = releaseSet(readWorkspace(root));
  const names = set.map((entry) => entry.manifest.name);
  for (const name of [
    'temrax',
    '@temrax/router',
    '@temrax/core',
    '@temrax/schema',
    '@temrax/pricing',
    '@temrax/supervisor',
  ])
    assert.ok(names.includes(name), name);
  for (const [index, entry] of set.entries())
    for (const [dependency, spec] of Object.entries(entry.manifest.dependencies ?? {}))
      if (spec.startsWith('workspace:'))
        assert.ok(names.indexOf(dependency) < index, `${dependency} before ${entry.manifest.name}`);
  assert.deepEqual(checkManifests(set, engine), []);
});

function fixturePackage(folder: string, fields: Partial<Manifest> = {}): WorkspacePackage {
  return {
    folder,
    directory: join('fixture', folder),
    manifest: {
      name: folder === 'cli' ? 'temrax' : `@temrax/${folder}`,
      version: '0.1.0',
      type: 'module',
      license: 'Apache-2.0',
      repository: { type: 'git', url: REPOSITORY_URL, directory: `packages/${folder}` },
      engines: { node: engine },
      publishConfig: { access: 'public' },
      ...(folder === 'cli' && { bin: { temrax: './src/main.ts' } }),
      ...fields,
    } as Manifest,
  };
}

test('every shipped manifest carries licence, repository, engines, exact pins and one CLI name', () => {
  const good = [
    fixturePackage('cli'),
    fixturePackage('lantern', {
      dependencies: { 'toy-dep': '1.2.3' },
      optionalDependencies: { '@temrax/keeper-win32-x64': 'workspace:0.1.0' },
    }),
  ];
  assert.deepEqual(checkManifests(good, engine), []);
  const cases: [Partial<Manifest>, RegExp][] = [
    [{ license: 'MIT' }, /license/],
    [
      {
        repository: {
          type: 'git',
          url: 'git+https://github.com/someone/fork.git',
          directory: 'packages/lantern',
        },
      },
      /repository/,
    ],
    [{ engines: { node: '>=20' } }, /engines/],
    [{ publishConfig: {} }, /access/],
    [{ dependencies: { 'toy-dep': '^1.2.3' } }, /exact version/],
    [{ dependencies: { typescript: '5.9.3' } }, /core dependency/],
    [{ peerDependencies: { 'toy-dep': '1.2.3' } }, /peerDependencies/],
    [{ optionalDependencies: { 'toy-dep': '1.2.3' } }, /optional dependency/],
    [{ optionalDependencies: { '@temrax/keeper-win32-x64': '0.0.0' } }, /optional dependency/],
    [
      { optionalDependencies: { '@temrax/keeper-win32-x64': 'workspace:0.0.9' } },
      /optional dependency/,
    ],
    [{ optionalDependencies: { '@temrax/router': 'workspace:0.0.0' } }, /optional dependency/],
    [{ bin: { lantern: './src/main.ts' } }, /binaries/],
    [{ version: '0.2.0' }, /more than one version/],
  ];
  for (const [fields, reason] of cases) {
    const problems = checkManifests(
      [fixturePackage('cli'), fixturePackage('lantern', fields)],
      engine,
    );
    assert.ok(
      problems.some((line) => reason.test(line)),
      `${JSON.stringify(fields)}: ${problems.join('; ')}`,
    );
  }
  const pinned = checkManifests(
    [
      fixturePackage('cli'),
      fixturePackage('lantern', { dependencies: { temrax: 'workspace:0.0.9' } }),
    ],
    engine,
  );
  assert.ok(pinned.some((line) => line.includes('workspace:0.1.0')));
});

// ---- Tags ----

test('a release tag publishes only a final version that the release set and changelog carry', () => {
  const set = [fixturePackage('cli'), fixturePackage('lantern')];
  const changelog = '# Changelog\n\n## 0.1.0\n\n- First release.\n';
  assert.deepEqual(checkTag('v0.1.0', set, changelog), []);
  assert.deepEqual(checkTag('v0.1.0', set, '## [0.1.0] - 2027-01-01\n'), []);
  for (const tag of [
    'v0.1.0-rc.1',
    '0.1.0',
    'v01.0.0',
    'refs/tags/v0.1.0',
    'v0.1',
    'v0.1.0 ',
    'v0.1.0\n',
  ])
    assert.ok(checkTag(tag, set, changelog).length > 0, JSON.stringify(tag));
  assert.ok(checkTag('v0.2.0', set, '## 0.2.0\n').some((line) => line.includes('not 0.2.0')));
  assert.ok(checkTag('v0.1.0', set, '## 0.1.1\n').some((line) => line.includes('CHANGELOG')));
  const hidden = [fixturePackage('cli'), fixturePackage('lantern', { private: true })];
  assert.ok(checkTag('v0.1.0', hidden, changelog).some((line) => line.includes('private')));
});

test('no tag publishes the workspace as it stands', () => {
  const set = releaseSet(readWorkspace(root));
  const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
  const problems = checkTag('v0.0.0', set, changelog);
  assert.ok(problems.includes('0.0.0 is the unreleased workspace version'));
  assert.ok(problems.some((line) => line.endsWith('is private')));
  assert.ok(checkTag('v0.1.0', set, changelog).length > 0);
});

// ---- Shipped files ----

function sourcePackage(t: test.TestContext): WorkspacePackage {
  const directory = join(scratch(t), 'lantern');
  mkdirSync(join(directory, 'src/inner'), { recursive: true });
  writeFileSync(join(directory, 'src/index.ts'), 'export const a = 1;\n');
  writeFileSync(join(directory, 'src/inner/wick.ts'), 'export const b = 2;\n');
  writeFileSync(join(directory, 'src/inner/shape.d.ts'), 'export type C = 3;\n');
  writeFileSync(join(directory, 'README.md'), '# Lantern\n');
  writeFileSync(join(directory, 'helper.js'), 'export {};\n');
  const manifest = fixturePackage('lantern', {
    exports: { '.': './src/index.ts', './data.json': './data.json' },
    files: ['dist', 'helper.js'],
    publishConfig: {
      access: 'public',
      exports: {
        '.': { types: './dist/src/index.d.ts', default: './dist/src/index.js' },
        './data.json': './dist/data.json',
      },
    },
  }).manifest;
  writeFileSync(join(directory, 'package.json'), JSON.stringify(manifest));
  return { folder: 'lantern', directory, manifest };
}

const EXPECTED = [
  'README.md',
  'dist/LICENSE',
  'dist/NOTICE',
  'dist/data.json',
  'dist/src/index.d.ts',
  'dist/src/index.js',
  'dist/src/inner/wick.d.ts',
  'dist/src/inner/wick.js',
  'helper.js',
  'package.json',
];

function packedCopy(
  t: test.TestContext,
  source: WorkspacePackage,
  files: readonly string[],
): string {
  const directory = join(scratch(t), 'package');
  for (const file of files) {
    mkdirSync(join(directory, file, '..'), { recursive: true });
    writeFileSync(join(directory, file), file.endsWith('.json') ? '{}' : 'export {};\n');
  }
  const { exports: _source, publishConfig, ...rest } = source.manifest;
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({ ...rest, exports: publishConfig?.exports }),
  );
  return directory;
}

test('the shipped file list is derived from the sources, and the packed list must equal it', (t) => {
  const source = sourcePackage(t);
  assert.deepEqual(expectedFiles(source.directory, source.manifest), EXPECTED);
  assert.deepEqual(compareFiles(EXPECTED, EXPECTED), []);
  assert.deepEqual(checkPacked(packedCopy(t, source, EXPECTED), source, '0.1.0'), []);
  for (const extra of [
    'dist/src/index.ts',
    'src/index.ts',
    'dist/src/index.js.map',
    '.env',
    'test/a.test.ts',
  ])
    assert.ok(
      checkPacked(packedCopy(t, source, [...EXPECTED, extra]), source, '0.1.0').includes(
        `@temrax/lantern: unexpected ${extra}`,
      ),
      extra,
    );
  const missing = EXPECTED.filter((file) => file !== 'dist/src/inner/wick.d.ts');
  assert.ok(
    checkPacked(packedCopy(t, source, missing), source, '0.1.0').includes(
      '@temrax/lantern: missing dist/src/inner/wick.d.ts',
    ),
  );
  assert.ok(
    checkPacked(packedCopy(t, source, EXPECTED), source, '0.2.0').some((line) =>
      line.includes('packed manifest'),
    ),
  );
});

test('the packed CLI ships a node binary named temrax', (t) => {
  const directory = join(scratch(t), 'cli');
  mkdirSync(join(directory, 'src'), { recursive: true });
  writeFileSync(join(directory, 'src/main.ts'), '#!/usr/bin/env node\nexport {};\n');
  const manifest = fixturePackage('cli', { files: ['dist'] }).manifest;
  const source = { folder: 'cli', directory, manifest };
  const files = [
    'dist/LICENSE',
    'dist/NOTICE',
    'dist/src/main.d.ts',
    'dist/src/main.js',
    'package.json',
  ];
  const packed = join(scratch(t), 'package');
  for (const file of files) {
    mkdirSync(join(packed, file, '..'), { recursive: true });
    writeFileSync(join(packed, file), '#!/usr/bin/env node\nexport {};\n');
  }
  const write = (bin: unknown) =>
    writeFileSync(
      join(packed, 'package.json'),
      JSON.stringify({ name: 'temrax', version: '0.1.0', bin }),
    );
  write({ temrax: './dist/src/main.js' });
  assert.deepEqual(checkPacked(packed, source, '0.1.0'), []);
  write({ temrax: './src/main.ts' });
  assert.ok(checkPacked(packed, source, '0.1.0').some((line) => line.includes('bin temrax')));
  write({ temrax: './dist/src/main.js' });
  writeFileSync(join(packed, 'dist/src/main.js'), 'export {};\n');
  assert.ok(checkPacked(packed, source, '0.1.0').some((line) => line.includes('shebang')));
});

// ---- Tarballs before npm ----

function release(t: test.TestContext, privateFlag = false): string {
  const from = scratch(t);
  mkdirSync(join(from, 'tarballs'));
  const tarball = join(from, 'tarballs', 'temrax-lantern-0.1.0.tgz');
  writeFileSync(tarball, 'invented tarball bytes');
  writeFileSync(
    join(from, 'release.json'),
    JSON.stringify({
      format: 1,
      packages: [
        {
          folder: 'lantern',
          name: '@temrax/lantern',
          version: '0.1.0',
          private: privateFlag,
          tarball: 'temrax-lantern-0.1.0.tgz',
          sha512: sha512(tarball),
          files: ['package.json'],
          entries: [],
        },
      ],
    }),
  );
  return from;
}

test('a tarball that differs from release.json never reaches npm', (t) => {
  assert.equal(readRelease(release(t)).packages.length, 1);
  const changedBytes = release(t);
  writeFileSync(join(changedBytes, 'tarballs/temrax-lantern-0.1.0.tgz'), 'invented tarball bytez');
  assert.throws(() => readRelease(changedBytes), /differs from release.json/);
  const extra = release(t);
  writeFileSync(join(extra, 'tarballs/other-0.1.0.tgz'), 'x');
  assert.throws(() => readRelease(extra), /does not list/);
  const renamed = release(t);
  const manifest = JSON.parse(readFileSync(join(renamed, 'release.json'), 'utf8'));
  manifest.packages[0].tarball = '..\\temrax-lantern-0.1.0.tgz';
  writeFileSync(join(renamed, 'release.json'), JSON.stringify(manifest));
  assert.throws(() => readRelease(renamed), /unexpected tarball/);
});

test('a private package is refused before npm runs', (t) => {
  assert.throws(() => publish(release(t, true), false), /Private packages are never published/);
});

test('npm qualifies for trusted publishing from 11.5.1', () => {
  for (const version of ['11.5.1', '11.10.0', '12.0.0', '11.5.1\n'])
    assert.equal(npmQualifies(version), true, version);
  for (const version of ['11.5.0', '10.9.4', '11.4.99'])
    assert.equal(npmQualifies(version), false, version);
});

test("npm's dry-run report is read in both known shapes and refused in any other", () => {
  const inner = { name: '@temrax/lantern', version: '0.1.0', files: [{ path: 'package.json' }] };
  assert.deepEqual(dryRunReport(JSON.stringify(inner), '@temrax/lantern'), inner);
  assert.deepEqual(
    dryRunReport(JSON.stringify({ '@temrax/lantern': inner }), '@temrax/lantern'),
    inner,
  );
  for (const other of [
    { '@temrax/other': inner },
    { '@temrax/lantern': inner, '@temrax/other': inner },
    { '@temrax/lantern': 'text' },
    {},
  ])
    assert.throws(() => dryRunReport(JSON.stringify(other), '@temrax/lantern'), /unknown shape/);
});

test('the dry-run report names every entry point and the binary', () => {
  assert.deepEqual(
    entryLines({
      name: 'temrax',
      version: '0.1.0',
      exports: {
        '.': { types: './dist/src/index.d.ts', default: './dist/src/index.js' },
        './data.json': './dist/data.json',
      },
      bin: { temrax: './dist/src/main.js' },
    }),
    [
      'export . -> types ./dist/src/index.d.ts, default ./dist/src/index.js',
      'export ./data.json -> ./dist/data.json',
      'bin temrax -> ./dist/src/main.js',
    ],
  );
});

// ---- Version and arguments ----

test('version sets the release set to one version, pins it and drops private', (t) => {
  const workspace = scratch(t);
  const write = (folder: string, manifest: object) => {
    mkdirSync(join(workspace, 'packages', folder), { recursive: true });
    writeFileSync(
      join(workspace, 'packages', folder, 'package.json'),
      JSON.stringify(manifest, null, 2) + '\n',
    );
  };
  write('cli', {
    name: 'temrax',
    version: '0.0.0',
    private: true,
    dependencies: { '@temrax/router': 'workspace:0.0.0' },
  });
  write('router', { name: '@temrax/router', version: '0.0.0', private: true });
  write('bench', {
    name: '@temrax/bench',
    version: '0.0.0',
    private: true,
    dependencies: { '@temrax/router': 'workspace:0.0.0' },
  });
  assert.throws(() => setVersion(workspace, '0.0.0'), /not a release version/);
  assert.throws(() => setVersion(workspace, '1.0'), /not a release version/);
  assert.deepEqual(setVersion(workspace, '0.1.0').sort(), [
    'packages/bench/package.json',
    'packages/cli/package.json',
    'packages/router/package.json',
  ]);
  const read = (folder: string) =>
    JSON.parse(readFileSync(join(workspace, 'packages', folder, 'package.json'), 'utf8'));
  assert.deepEqual(read('cli'), {
    name: 'temrax',
    version: '0.1.0',
    dependencies: { '@temrax/router': 'workspace:0.1.0' },
  });
  assert.deepEqual(read('router'), { name: '@temrax/router', version: '0.1.0' });
  assert.deepEqual(read('bench'), {
    name: '@temrax/bench',
    version: '0.0.0',
    private: true,
    dependencies: { '@temrax/router': 'workspace:0.1.0' },
  });
});

test('the release command accepts only its own forms', () => {
  assert.deepEqual(parseArguments(['pack', '--out', 'out']), {
    verb: 'pack',
    directory: 'out',
    argument: '',
    dryRun: false,
  });
  assert.deepEqual(parseArguments(['publish', '--from', 'out', '--dry-run']), {
    verb: 'publish',
    directory: 'out',
    argument: '',
    dryRun: true,
  });
  assert.equal(parseArguments(['check-tag', 'v0.1.0']).argument, 'v0.1.0');
  assert.equal(parseArguments(['check-workflows']).verb, 'check-workflows');
  for (const args of [
    [],
    ['deploy'],
    ['pack'],
    ['pack', '--out'],
    ['pack', '--out', '--dry-run'],
    ['pack', '--out', 'a', '--out', 'b'],
    ['pack', '--out', 'a', '--dry-run'],
    ['publish', '--from', 'a', '--dry-run', '--dry-run'],
    ['publish', '--from', 'a', '--registry', 'https://registry.invalid'],
    ['suite', '--from', 'a', 'extra'],
    ['check-tag'],
    ['check-tag', 'v0.1.0', 'v0.2.0'],
    ['check-tag', '--force'],
    ['check-workflows', 'x'],
  ])
    assert.throws(() => parseArguments(args), /Usage/, JSON.stringify(args));
});

// ---- Declarations of both compilers ----

test('declarations of both compilers match only when every file is byte-equal', (t) => {
  const base = scratch(t);
  const write = (side: string, files: Record<string, string>) => {
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(base, side, name, '..'), { recursive: true });
      writeFileSync(join(base, side, name), text);
    }
    return join(base, side);
  };
  const same = { 'src/index.d.ts': 'export declare const a = 1;\n', 'src/index.js': 'x' };
  assert.deepEqual(
    compareDeclarations(write('a', same), write('b', { ...same, 'src/index.js': 'y' })),
    [],
  );
  const quotes = write('c', { ...same, 'src/index.d.ts': "export declare const a: 'x';\n" });
  const doubled = write('d', { ...same, 'src/index.d.ts': 'export declare const a: "x";\n' });
  assert.deepEqual(compareDeclarations(quotes, doubled), ['src/index.d.ts']);
  const extra = write('e', { ...same, 'src/inner/more.d.ts': 'export {};\n' });
  assert.deepEqual(compareDeclarations(write('f', same), extra), ['src/inner/more.d.ts']);
});

// ---- The suite against the built package ----

test('the suite replaces shipped sources by the packed files and refuses a missing one', (t) => {
  const base = scratch(t);
  const packagesRoot = join(base, 'packages');
  const extracted = join(base, 'consumer/node_modules/@temrax/lantern');
  mkdirSync(join(extracted, 'dist/src'), { recursive: true });
  writeFileSync(join(extracted, 'dist/src/index.js'), 'export {};\n');
  writeFileSync(join(extracted, 'helper.js'), 'export {};\n');
  writeFileSync(join(extracted, 'dist/data.json'), '{}');
  const built = { packagesRoot, folders: { lantern: extracted }, log: join(base, 'log') };
  const source = (path: string) => join(packagesRoot, 'lantern', path);
  assert.equal(builtTarget(source('src/index.ts'), built), join(extracted, 'dist/src/index.js'));
  assert.equal(builtTarget(source('helper.js'), built), join(extracted, 'helper.js'));
  assert.equal(builtTarget(source('data.json'), built), join(extracted, 'dist/data.json'));
  assert.equal(builtTarget(source('test/index.test.ts'), built), undefined);
  assert.equal(builtTarget(join(packagesRoot, 'bench/src/replay.ts'), built), undefined);
  assert.equal(builtTarget(join(base, 'elsewhere.ts'), built), undefined);
  assert.throws(() => builtTarget(source('src/missing.ts'), built), /Not shipped/);
});
