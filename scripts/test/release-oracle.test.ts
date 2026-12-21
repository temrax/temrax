// An independently written oracle for the release rules. Every table row below was written from
// the rules (final tag, candidate tag, release set, version rewrite, publication, registry answer,
// workflow guards), not from the code: the expected outcome of a row is the rule's answer, and a
// row that the code disagrees with stays as it is. Every package name, version and digest is
// invented.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkWorkflows,
  checkCandidateWorkflow,
  checkReleaseWorkflow,
  sharedJobProblems,
} from '../release-workflows.ts';
import {
  checkCandidateTag,
  checkTag,
  pendingPackages,
  registryState,
  releaseSet,
  setVersion,
  type PackedPackage,
  type RegistryState,
  type ReleaseManifest,
  type WorkspacePackage,
} from '../release.ts';

const repositoryRoot = fileURLToPath(new URL('../../', import.meta.url));
const releaseYml = readFileSync(join(repositoryRoot, '.github/workflows/release.yml'), 'utf8');
const candidateYml = readFileSync(
  join(repositoryRoot, '.github/workflows/release-candidate.yml'),
  'utf8',
);

function scratch(t: test.TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), 'temrax-release-oracle-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

// ---- Fixtures for tags and the release set ----

function workspacePackage(
  name: string,
  version: string,
  extra: Record<string, unknown> = {},
): WorkspacePackage {
  const folder = name.replace(/^@temrax\//, '');
  return {
    folder,
    directory: join('invented', 'packages', folder),
    manifest: { name, version, ...extra } as WorkspacePackage['manifest'],
  };
}

interface TagFixture {
  readonly versions?: readonly [string, string];
  readonly privateSecond?: boolean;
  readonly changelog?: string;
}

function tagSet(version: string, fixture: TagFixture = {}): WorkspacePackage[] {
  const [first, second] = fixture.versions ?? [version, version];
  return [
    workspacePackage('@temrax/lantern', first),
    workspacePackage('@temrax/beacon', second, fixture.privateSecond ? { private: true } : {}),
  ];
}

// ---- Final tag ----

interface FinalRow {
  readonly why: string;
  readonly tag: string;
  readonly version: string;
  readonly fixture?: TagFixture;
  readonly accepted: boolean;
}

const finalRows: readonly FinalRow[] = [
  { why: 'plain final tag', tag: 'v1.2.3', version: '1.2.3', accepted: true },
  { why: 'zero major is fine', tag: 'v0.4.0', version: '0.4.0', accepted: true },
  { why: 'multi-digit parts', tag: 'v10.20.30', version: '10.20.30', accepted: true },
  { why: 'a zero part', tag: 'v0.0.1', version: '0.0.1', accepted: true },
  { why: 'unreleased 0.0.0', tag: 'v0.0.0', version: '0.0.0', accepted: false },
  { why: 'no patch', tag: 'v1.2', version: '1.2.0', accepted: false },
  { why: 'no v', tag: '1.2.3', version: '1.2.3', accepted: false },
  { why: 'capital V', tag: 'V1.2.3', version: '1.2.3', accepted: false },
  { why: 'leading space', tag: ' v1.2.3', version: '1.2.3', accepted: false },
  { why: 'trailing space', tag: 'v1.2.3 ', version: '1.2.3', accepted: false },
  { why: 'trailing newline', tag: 'v1.2.3\n', version: '1.2.3', accepted: false },
  { why: 'prefix before the v', tag: 'refs/tags/v1.2.3', version: '1.2.3', accepted: false },
  { why: 'leading zero in major', tag: 'v01.2.3', version: '1.2.3', accepted: false },
  { why: 'leading zero in minor', tag: 'v1.02.3', version: '1.2.3', accepted: false },
  { why: 'leading zero in patch', tag: 'v1.2.03', version: '1.2.3', accepted: false },
  { why: 'build metadata', tag: 'v1.2.3+build.5', version: '1.2.3', accepted: false },
  { why: 'four parts', tag: 'v1.2.3.4', version: '1.2.3', accepted: false },
  { why: 'candidate tag is refused', tag: 'v1.2.3-rc.1', version: '1.2.3', accepted: false },
  { why: 'any suffix is refused', tag: 'v1.2.3-beta.1', version: '1.2.3', accepted: false },
  {
    why: 'first package differs',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { versions: ['1.2.4', '1.2.3'] },
    accepted: false,
  },
  {
    why: 'second package differs',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { versions: ['1.2.3', '1.2.2'] },
    accepted: false,
  },
  {
    why: 'a package carries the candidate version',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { versions: ['1.2.3', '1.2.3-rc.1'] },
    accepted: false,
  },
  {
    why: 'a private package',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { privateSecond: true },
    accepted: false,
  },
  {
    why: 'changelog bracketed heading',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { changelog: '# Changelog\n\n## [1.2.3] - 2026-01-01\n- thing\n' },
    accepted: true,
  },
  {
    why: 'changelog heading followed by a date',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { changelog: '# Changelog\n\n## 1.2.3 (2026-01-01)\n' },
    accepted: true,
  },
  {
    why: 'changelog heading at the end without newline',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { changelog: '# Changelog\n## 1.2.3' },
    accepted: true,
  },
  {
    why: 'changelog heading with CRLF',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { changelog: '# Changelog\r\n\r\n## 1.2.3\r\n- x\r\n' },
    accepted: true,
  },
  {
    why: 'changelog has only an older version',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { changelog: '## 1.2.2\n- old\n' },
    accepted: false,
  },
  {
    why: 'changelog heading is a longer version',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { changelog: '## 1.2.30\n' },
    accepted: false,
  },
  {
    why: 'changelog heading is the candidate',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { changelog: '## 1.2.3-rc.1\n' },
    accepted: false,
  },
  {
    why: 'changelog heading with a third level',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { changelog: '### 1.2.3\n' },
    accepted: false,
  },
  {
    why: 'changelog heading indented',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { changelog: ' ## 1.2.3\n' },
    accepted: false,
  },
  {
    why: 'changelog mentions the heading mid-line',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { changelog: 'see ## 1.2.3 below\n' },
    accepted: false,
  },
  {
    why: 'changelog is empty',
    tag: 'v1.2.3',
    version: '1.2.3',
    fixture: { changelog: '' },
    accepted: false,
  },
];

const defaultChangelog = (version: string): string => `# Changelog\n\n## ${version}\n- thing\n`;

for (const row of finalRows) {
  test(`final tag: ${row.why} (${JSON.stringify(row.tag)}) is ${row.accepted ? 'accepted' : 'refused'}`, () => {
    const changelog = row.fixture?.changelog ?? defaultChangelog(row.version);
    const problems = checkTag(row.tag, tagSet(row.version, row.fixture), changelog);
    assert.equal(problems.length === 0, row.accepted, JSON.stringify(problems));
  });
}

// ---- Candidate tag ----

interface CandidateRow {
  readonly why: string;
  readonly tag: string;
  readonly fixture?: TagFixture;
  readonly accepted: boolean;
}

const candidateRows: readonly CandidateRow[] = [
  { why: 'first candidate', tag: 'v1.2.3-rc.1', accepted: true },
  { why: 'two digit candidate number', tag: 'v1.2.3-rc.12', accepted: true },
  { why: 'candidate number ten', tag: 'v1.2.3-rc.10', accepted: true },
  {
    why: 'zero major',
    tag: 'v0.4.0-rc.3',
    fixture: { versions: ['0.4.0', '0.4.0'], changelog: '## 0.4.0\n' },
    accepted: true,
  },
  { why: 'candidate number zero', tag: 'v1.2.3-rc.0', accepted: false },
  { why: 'candidate number with a leading zero', tag: 'v1.2.3-rc.01', accepted: false },
  { why: 'uppercase rc', tag: 'v1.2.3-RC.1', accepted: false },
  { why: 'mixed case rc', tag: 'v1.2.3-Rc.1', accepted: false },
  { why: 'rc without a number', tag: 'v1.2.3-rc', accepted: false },
  { why: 'rc with an empty number', tag: 'v1.2.3-rc.', accepted: false },
  { why: 'rc with trailing letters', tag: 'v1.2.3-rc.1a', accepted: false },
  { why: 'rc with a negative number', tag: 'v1.2.3-rc.-1', accepted: false },
  { why: 'rc with a second suffix', tag: 'v1.2.3-rc.1-rc.2', accepted: false },
  { why: 'rc with dotted number', tag: 'v1.2.3-rc.1.2', accepted: false },
  { why: 'other pre-release word', tag: 'v1.2.3-beta.1', accepted: false },
  { why: 'final tag is refused', tag: 'v0.4.0', accepted: false },
  { why: 'final tag v1.2.3 is refused', tag: 'v1.2.3', accepted: false },
  { why: 'unreleased 0.0.0 candidate', tag: 'v0.0.0-rc.1', accepted: false },
  { why: 'leading space', tag: ' v1.2.3-rc.1', accepted: false },
  { why: 'trailing space', tag: 'v1.2.3-rc.1 ', accepted: false },
  { why: 'trailing newline', tag: 'v1.2.3-rc.1\n', accepted: false },
  { why: 'no v', tag: '1.2.3-rc.1', accepted: false },
  { why: 'leading zero in major', tag: 'v01.2.3-rc.1', accepted: false },
  { why: 'leading zero in minor', tag: 'v1.02.3-rc.1', accepted: false },
  { why: 'leading zero in patch', tag: 'v1.2.03-rc.1', accepted: false },
  { why: 'no patch', tag: 'v1.2-rc.1', accepted: false },
  {
    why: 'a package version differs',
    tag: 'v1.2.3-rc.1',
    fixture: { versions: ['1.2.3', '1.2.4'] },
    accepted: false,
  },
  {
    why: 'a package carries the candidate version',
    tag: 'v1.2.3-rc.1',
    fixture: { versions: ['1.2.3-rc.1', '1.2.3-rc.1'] },
    accepted: false,
  },
  {
    why: 'a private package',
    tag: 'v1.2.3-rc.1',
    fixture: { privateSecond: true },
    accepted: false,
  },
  {
    why: 'changelog lacks the final version',
    tag: 'v1.2.3-rc.1',
    fixture: { changelog: '## 1.2.2\n' },
    accepted: false,
  },
  {
    why: 'changelog has only the candidate heading',
    tag: 'v1.2.3-rc.1',
    fixture: { changelog: '## 1.2.3-rc.1\n' },
    accepted: false,
  },
  {
    why: 'changelog bracketed heading',
    tag: 'v1.2.3-rc.2',
    fixture: { changelog: '## [1.2.3] - 2026-01-01\n' },
    accepted: true,
  },
];

for (const row of candidateRows) {
  test(`candidate tag: ${row.why} (${JSON.stringify(row.tag)}) is ${row.accepted ? 'accepted' : 'refused'}`, () => {
    const changelog = row.fixture?.changelog ?? defaultChangelog('1.2.3');
    const problems = checkCandidateTag(row.tag, tagSet('1.2.3', row.fixture), changelog);
    assert.equal(problems.length === 0, row.accepted, JSON.stringify(problems));
  });
}

// ---- Release set ----

const names = (set: readonly WorkspacePackage[]): string[] => set.map((p) => p.manifest.name);

function releaseWorkspace(): WorkspacePackage[] {
  return [
    workspacePackage('@temrax/lone', '0.5.0', {
      dependencies: { '@temrax/core': 'workspace:*' },
    }),
    workspacePackage('@temrax/ext', '2.0.0', { dependencies: { temrax: '^1.0.0' } }),
    workspacePackage('@temrax/keeper', '0.1.0', { os: ['win32'] }),
    workspacePackage('@temrax/util', '0.1.0'),
    workspacePackage('@temrax/core', '0.1.0', {
      dependencies: { '@temrax/util': 'workspace:*' },
    }),
    workspacePackage('@temrax/router', '0.2.0', {
      dependencies: { '@temrax/core': 'workspace:*', '@temrax/ext': '2.0.0' },
    }),
    workspacePackage('temrax', '0.3.0', {
      dependencies: { '@temrax/router': 'workspace:*' },
      optionalDependencies: { '@temrax/keeper': 'workspace:*' },
    }),
  ];
}

test('release set: roots, ordinary and optional workspace dependencies, transitively', () => {
  const set = releaseSet(releaseWorkspace());
  assert.deepEqual(
    names(set).sort(),
    ['@temrax/core', '@temrax/keeper', '@temrax/router', '@temrax/util', 'temrax'].sort(),
  );
});

test('release set: unreached packages and non-workspace specs are left out', () => {
  const listed = names(releaseSet(releaseWorkspace()));
  assert.ok(!listed.includes('@temrax/lone'), 'a package nobody in the set needs');
  assert.ok(!listed.includes('@temrax/ext'), 'reached only by a plain version spec');
});

test('release set: every package follows all of its workspace dependencies', () => {
  const set = releaseSet(releaseWorkspace());
  const listed = names(set);
  const index = (name: string): number => listed.indexOf(name);
  const before: readonly (readonly [string, string])[] = [
    ['@temrax/util', '@temrax/core'],
    ['@temrax/core', '@temrax/router'],
    ['@temrax/router', 'temrax'],
    ['@temrax/keeper', 'temrax'],
  ];
  for (const [dependency, dependent] of before) {
    assert.ok(index(dependency) >= 0 && index(dependency) < index(dependent), `${dependency}`);
  }
});

test('release set: an optional dependency alone brings its own dependencies in', () => {
  const workspace = [
    workspacePackage('temrax', '1.0.0', {
      optionalDependencies: { '@temrax/keeper': 'workspace:*' },
    }),
    workspacePackage('@temrax/router', '1.0.0'),
    workspacePackage('@temrax/keeper', '1.0.0', {
      optionalDependencies: { '@temrax/deep': 'workspace:^' },
    }),
    workspacePackage('@temrax/deep', '1.0.0'),
  ];
  const listed = names(releaseSet(workspace));
  assert.deepEqual(listed.slice().sort(), [
    '@temrax/deep',
    '@temrax/keeper',
    '@temrax/router',
    'temrax',
  ]);
  assert.ok(listed.indexOf('@temrax/deep') < listed.indexOf('@temrax/keeper'));
  assert.ok(listed.indexOf('@temrax/keeper') < listed.indexOf('temrax'));
});

test('release set: a reached name that is not in the workspace throws', () => {
  const workspace = [
    workspacePackage('temrax', '1.0.0', { dependencies: { '@temrax/ghost': 'workspace:*' } }),
    workspacePackage('@temrax/router', '1.0.0'),
  ];
  assert.throws(() => releaseSet(workspace));
});

test('release set: a missing optional workspace dependency throws too', () => {
  const workspace = [
    workspacePackage('temrax', '1.0.0', {
      optionalDependencies: { '@temrax/ghost': 'workspace:*' },
    }),
    workspacePackage('@temrax/router', '1.0.0'),
  ];
  assert.throws(() => releaseSet(workspace));
});

test('release set: a missing name behind a plain version spec does not throw', () => {
  const workspace = [
    workspacePackage('temrax', '1.0.0', { dependencies: { '@temrax/ghost': '1.2.3' } }),
    workspacePackage('@temrax/router', '1.0.0'),
  ];
  assert.deepEqual(names(releaseSet(workspace)).sort(), ['@temrax/router', 'temrax']);
});

// ---- Version rewrite ----

type Json = Record<string, unknown>;

const versionFixture: Readonly<Record<string, Json>> = {
  temrax: {
    name: 'temrax',
    version: '0.0.0',
    private: true,
    description: 'invented cli',
    dependencies: { '@temrax/router': 'workspace:*', 'left-invented': '1.0.0' },
    optionalDependencies: { '@temrax/keeper': 'workspace:^' },
    devDependencies: { '@temrax/core': 'workspace:*' },
  },
  router: {
    name: '@temrax/router',
    version: '0.0.0',
    private: true,
    dependencies: { '@temrax/core': 'workspace:*', '@temrax/ext': '2.0.0' },
    peerDependencies: { '@temrax/core': 'workspace:*' },
  },
  core: { name: '@temrax/core', version: '0.1.0', private: true, scripts: { build: 'x' } },
  keeper: { name: '@temrax/keeper', version: '0.1.0', private: true, os: ['win32'] },
  lone: {
    name: '@temrax/lone',
    version: '0.5.0',
    private: true,
    dependencies: { '@temrax/core': 'workspace:*' },
    optionalDependencies: { '@temrax/keeper': 'workspace:~' },
    peerDependencies: { '@temrax/core': 'workspace:*' },
  },
  ext: {
    name: '@temrax/ext',
    version: '2.0.0',
    dependencies: { temrax: '^1.0.0', '@temrax/core': '^0.1.0' },
  },
};

function writeWorkspace(root: string): void {
  for (const [folder, manifest] of Object.entries(versionFixture)) {
    mkdirSync(join(root, 'packages', folder), { recursive: true });
    writeFileSync(
      join(root, 'packages', folder, 'package.json'),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
  }
}

const readManifest = (root: string, folder: string): Json =>
  JSON.parse(readFileSync(join(root, 'packages', folder, 'package.json'), 'utf8')) as Json;

test('setVersion: sets the version, drops private, rewrites workspace specs everywhere', (t) => {
  const root = scratch(t);
  writeWorkspace(root);
  const changed = setVersion(root, '1.2.3');

  assert.deepEqual(readManifest(root, 'temrax'), {
    name: 'temrax',
    version: '1.2.3',
    description: 'invented cli',
    dependencies: { '@temrax/router': 'workspace:1.2.3', 'left-invented': '1.0.0' },
    optionalDependencies: { '@temrax/keeper': 'workspace:1.2.3' },
    devDependencies: { '@temrax/core': 'workspace:1.2.3' },
  });
  assert.deepEqual(readManifest(root, 'router'), {
    name: '@temrax/router',
    version: '1.2.3',
    dependencies: { '@temrax/core': 'workspace:1.2.3', '@temrax/ext': '2.0.0' },
    peerDependencies: { '@temrax/core': 'workspace:*' },
  });
  assert.deepEqual(readManifest(root, 'core'), {
    name: '@temrax/core',
    version: '1.2.3',
    scripts: { build: 'x' },
  });
  assert.deepEqual(readManifest(root, 'keeper'), {
    name: '@temrax/keeper',
    version: '1.2.3',
    os: ['win32'],
  });
  // Outside the set: version and private stay, but workspace specs on set packages are rewritten.
  assert.deepEqual(readManifest(root, 'lone'), {
    name: '@temrax/lone',
    version: '0.5.0',
    private: true,
    dependencies: { '@temrax/core': 'workspace:1.2.3' },
    optionalDependencies: { '@temrax/keeper': 'workspace:1.2.3' },
    peerDependencies: { '@temrax/core': 'workspace:*' },
  });
  // Plain version specs on set packages are never touched.
  assert.deepEqual(readManifest(root, 'ext'), versionFixture.ext);

  const normalized = changed.map((path) => path.replaceAll('\\', '/'));
  const expectedFolders = ['temrax', 'router', 'core', 'keeper', 'lone'];
  assert.equal(normalized.length, expectedFolders.length, JSON.stringify(normalized));
  for (const folder of expectedFolders) {
    assert.ok(
      normalized.some((path) => path.endsWith(`packages/${folder}/package.json`)),
      `${folder} is reported as changed`,
    );
  }
  assert.ok(!normalized.some((path) => path.endsWith('packages/ext/package.json')));
});

test('setVersion: a second run with the same version changes nothing', (t) => {
  const root = scratch(t);
  writeWorkspace(root);
  setVersion(root, '1.2.3');
  const before = ['temrax', 'router', 'core', 'keeper', 'lone', 'ext'].map((folder) =>
    readFileSync(join(root, 'packages', folder, 'package.json'), 'utf8'),
  );
  assert.deepEqual(setVersion(root, '1.2.3'), []);
  const after = ['temrax', 'router', 'core', 'keeper', 'lone', 'ext'].map((folder) =>
    readFileSync(join(root, 'packages', folder, 'package.json'), 'utf8'),
  );
  assert.deepEqual(after, before);
});

test('setVersion: a later version moves every workspace spec along', (t) => {
  const root = scratch(t);
  writeWorkspace(root);
  setVersion(root, '1.2.3');
  setVersion(root, '1.3.0');
  assert.equal(readManifest(root, 'core').version, '1.3.0');
  assert.deepEqual(
    (readManifest(root, 'lone').dependencies as Record<string, string>)['@temrax/core'],
    'workspace:1.3.0',
  );
});

for (const refused of [
  '0.0.0',
  '1.2',
  '1',
  '1.2.3-rc.1',
  'v1.2.3',
  '',
  '1.2.3 ',
  '1.2.x',
  'latest',
]) {
  test(`setVersion refuses ${JSON.stringify(refused)} and leaves the files alone`, (t) => {
    const root = scratch(t);
    writeWorkspace(root);
    assert.throws(() => setVersion(root, refused));
    assert.deepEqual(readManifest(root, 'temrax'), versionFixture.temrax);
    assert.deepEqual(readManifest(root, 'core'), versionFixture.core);
  });
}

// ---- Publication ----

function packed(name: string, sha: string): PackedPackage {
  return {
    folder: name.replace(/^@temrax\//, ''),
    name,
    version: '1.2.3',
    private: false,
    tarball: `${name.replace(/^@temrax\//, 'temrax-')}-1.2.3.tgz`,
    sha512: sha,
    files: [],
    entries: [],
  } as unknown as PackedPackage;
}

const manifestOf = (...entries: PackedPackage[]): ReleaseManifest => ({
  format: 1,
  packages: entries,
});

const SHA_A = 'sha512-AAAAinvented+digest/a==';
const SHA_B = 'sha512-BBBBinvented+digest/b==';
const SHA_C = 'sha512-CCCCinvented+digest/c==';

const entries = [
  packed('@temrax/core', SHA_A),
  packed('@temrax/lantern', SHA_B),
  packed('@temrax/beacon', SHA_C),
  packed('temrax', 'sha512-DDDDinvented+digest/d=='),
];

interface PendingRow {
  readonly why: string;
  readonly states: readonly [string, RegistryState][];
  readonly pending?: readonly string[];
}

const allNew: [string, RegistryState][] = entries.map((entry) => [
  entry.name,
  { published: false },
]);
const withState = (name: string, state: RegistryState): [string, RegistryState][] =>
  allNew.map(([key, value]) => [key, key === name ? state : value]);

const pendingRows: readonly PendingRow[] = [
  {
    why: 'nothing published yet',
    states: allNew,
    pending: ['@temrax/core', '@temrax/lantern', '@temrax/beacon', 'temrax'],
  },
  {
    why: 'one published with the same digest is skipped',
    states: withState('@temrax/lantern', { published: true, integrity: SHA_B }),
    pending: ['@temrax/core', '@temrax/beacon', 'temrax'],
  },
  {
    why: 'the first published with the same digest is skipped',
    states: withState('@temrax/core', { published: true, integrity: SHA_A }),
    pending: ['@temrax/lantern', '@temrax/beacon', 'temrax'],
  },
  {
    why: 'the last published with the same digest is skipped',
    states: withState('temrax', { published: true, integrity: 'sha512-DDDDinvented+digest/d==' }),
    pending: ['@temrax/core', '@temrax/lantern', '@temrax/beacon'],
  },
  {
    why: 'all published with the same digest leaves nothing',
    states: entries.map((entry) => [entry.name, { published: true, integrity: entry.sha512 }]),
    pending: [],
  },
  {
    why: 'a published package with another digest stops everything',
    states: withState('@temrax/lantern', { published: true, integrity: SHA_C }),
  },
  {
    why: 'a mismatch on the last package stops everything',
    states: withState('temrax', { published: true, integrity: SHA_A }),
  },
  {
    why: 'a mismatch beside a matching published package stops everything',
    states: [
      ['@temrax/core', { published: true, integrity: SHA_A }],
      ['@temrax/lantern', { published: true, integrity: SHA_A }],
      ['@temrax/beacon', { published: false }],
      ['temrax', { published: false }],
    ],
  },
  {
    why: 'a package without a state stops everything',
    states: allNew.filter(([name]) => name !== '@temrax/beacon'),
  },
  { why: 'no states at all', states: [] },
];

for (const row of pendingRows) {
  test(`pendingPackages: ${row.why}`, () => {
    const call = (): PackedPackage[] =>
      pendingPackages(manifestOf(...entries), new Map<string, RegistryState>(row.states));
    if (row.pending === undefined) {
      assert.throws(call);
    } else {
      assert.deepEqual(
        call().map((entry) => entry.name),
        row.pending,
      );
    }
  });
}

// ---- Registry answer ----

const INTEGRITY = 'sha512-QUJDaW52ZW50ZWQrZGlnZXN0L3ZhbHVl+/9x==';

interface RegistryRow {
  readonly why: string;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly expected: RegistryState | 'throws';
}

const registryRows: readonly RegistryRow[] = [
  { why: 'empty answer', status: 0, stdout: '', stderr: '', expected: { published: false } },
  {
    why: 'whitespace only answer',
    status: 0,
    stdout: ' \n\t\r\n',
    stderr: '',
    expected: { published: false },
  },
  {
    why: 'empty answer with a warning on stderr',
    status: 0,
    stdout: '',
    stderr: 'npm warn something\n',
    expected: { published: false },
  },
  {
    why: 'sha512 integrity as a JSON string',
    status: 0,
    stdout: `${JSON.stringify(INTEGRITY)}\n`,
    stderr: '',
    expected: { published: true, integrity: INTEGRITY },
  },
  {
    why: 'sha512 integrity without a newline',
    status: 0,
    stdout: JSON.stringify(INTEGRITY),
    stderr: '',
    expected: { published: true, integrity: INTEGRITY },
  },
  {
    why: 'E404 in a JSON error',
    status: 1,
    stdout: '{ "error": { "code": "E404", "summary": "not found" } }\n',
    stderr: '',
    expected: { published: false },
  },
  {
    why: 'E404 on a stderr line (npm error)',
    status: 1,
    stdout: '',
    stderr: 'npm error code E404\nnpm error 404 Not Found\n',
    expected: { published: false },
  },
  {
    why: 'E404 on a stderr line (npm ERR!)',
    status: 1,
    stdout: '',
    stderr: 'npm ERR! code E404\nnpm ERR! 404 Not Found\n',
    expected: { published: false },
  },
  {
    why: 'E404 on a later stderr line',
    status: 1,
    stdout: '',
    stderr: 'npm error something\nnpm error code E404\n',
    expected: { published: false },
  },
  {
    why: 'E404 with CRLF line ends',
    status: 1,
    stdout: '',
    stderr: 'npm error code E404\r\nnpm error 404\r\n',
    expected: { published: false },
  },
  {
    why: 'connection refused in a JSON error',
    status: 1,
    stdout: '{ "error": { "code": "ECONNREFUSED" } }',
    stderr: '',
    expected: 'throws',
  },
  {
    why: 'timeout on stderr',
    status: 1,
    stdout: '',
    stderr: 'npm error code ETIMEDOUT\n',
    expected: 'throws',
  },
  {
    why: 'connection refused on stderr',
    status: 1,
    stdout: '',
    stderr: 'npm error code ECONNREFUSED\n',
    expected: 'throws',
  },
  {
    why: 'E404 only as a longer code',
    status: 1,
    stdout: '',
    stderr: 'npm error code E4040\n',
    expected: 'throws',
  },
  {
    why: 'E404 only inside another line',
    status: 1,
    stdout: '',
    stderr: 'npm error see code E404 for details\n',
    expected: 'throws',
  },
  {
    why: 'non-zero exit without any answer',
    status: 1,
    stdout: '',
    stderr: '',
    expected: 'throws',
  },
  {
    why: 'sha1 integrity',
    status: 0,
    stdout: '"sha1-QUJDREVGRw=="\n',
    stderr: '',
    expected: 'throws',
  },
  {
    why: 'sha512 prefix but not a JSON string',
    status: 0,
    stdout: `${INTEGRITY}\n`,
    stderr: '',
    expected: 'throws',
  },
  {
    why: 'sha512 with characters outside base64',
    status: 0,
    stdout: '"sha512-!!!not base64!!!"',
    stderr: '',
    expected: 'throws',
  },
  { why: 'non-JSON text', status: 0, stdout: 'hello\n', stderr: '', expected: 'throws' },
  {
    why: 'JSON object with exit 0',
    status: 0,
    stdout: '{"dist":{"integrity":"x"}}',
    stderr: '',
    expected: 'throws',
  },
  { why: 'JSON number with exit 0', status: 0, stdout: '42', stderr: '', expected: 'throws' },
  { why: 'no exit status', status: null, stdout: '', stderr: '', expected: 'throws' },
  {
    why: 'no exit status with an E404 error',
    status: null,
    stdout: '{ "error": { "code": "E404" } }',
    stderr: 'npm error code E404\n',
    expected: 'throws',
  },
  {
    why: 'no exit status with an integrity',
    status: null,
    stdout: JSON.stringify(INTEGRITY),
    stderr: '',
    expected: 'throws',
  },
];

for (const row of registryRows) {
  test(`registryState: ${row.why}`, () => {
    const answer = { status: row.status, stdout: row.stdout, stderr: row.stderr };
    if (row.expected === 'throws') {
      assert.throws(() => registryState(answer));
    } else {
      assert.deepEqual(registryState(answer), row.expected);
    }
  });
}

// ---- Workflows ----

function mutate(text: string, from: string, to: string): string {
  assert.ok(text.includes(from), `anchor missing: ${JSON.stringify(from)}`);
  return text.replace(from, () => to);
}

test('workflows: both committed files are accepted', () => {
  assert.deepEqual(checkReleaseWorkflow(releaseYml), []);
  assert.deepEqual(checkCandidateWorkflow(candidateYml), []);
  assert.deepEqual(sharedJobProblems(releaseYml, candidateYml), []);
});

interface MutationRow {
  readonly why: string;
  readonly from: string;
  readonly to: string;
  readonly accepted: boolean;
}

test('the final workflow must deny publication for every missing proof or missing protection', () => {
  const ci = readFileSync(join(repositoryRoot, '.github/workflows/ci.yml'), 'utf8');
  const check = (file: string) =>
    checkWorkflows((name) =>
      name === 'release.yml' ? file : name === 'release-candidate.yml' ? candidateYml : ci,
    );
  assert.deepEqual(check(releaseYml), []);
  const needs = '    needs: [build, suite, windows-install]';
  for (const [before, after] of [
    [needs, '    needs: [suite, windows-install]'],
    [needs, '    needs: [build, windows-install]'],
    [needs, '    needs: [build, suite]'],
    [needs, '    if: always()\n' + needs],
    ['    environment: npm-release', '    environment: preview'],
    ['    environment: npm-release', ''],
    ['  suite:\n', '  suite:\n    continue-on-error: true\n'],
    ['    needs: [build, publish]', '    needs: [build]'],
  ] as const) {
    const bad = mutate(releaseYml, before, after);
    assert.ok(checkReleaseWorkflow(bad).length, after);
    assert.ok(check(bad).length, after);
  }
});

const BUILD_HEAD =
  '    runs-on: ubuntu-latest\n    timeout-minutes: 15\n    permissions:\n      contents: read\n    outputs:\n';

const releaseRows: readonly MutationRow[] = [
  {
    why: 'workflow_dispatch added under on',
    from: 'on:\n  push:\n',
    to: 'on:\n  workflow_dispatch:\n  push:\n',
    accepted: false,
  },
  {
    why: 'the candidate tag exclusion removed',
    from: "      - '!v*-*'\n",
    to: '',
    accepted: false,
  },
  {
    why: 'publish does not need windows-install',
    from: '    needs: [build, suite, windows-install]',
    to: '    needs: [build, suite]',
    accepted: false,
  },
  {
    why: 'build may request an OIDC token',
    from: BUILD_HEAD,
    to: BUILD_HEAD.replace('contents: read\n', 'contents: read\n      id-token: write\n'),
    accepted: false,
  },
  {
    why: 'publish without the protected environment',
    from: '    environment: npm-release\n',
    to: '',
    accepted: false,
  },
  {
    why: 'windows-install on ubuntu',
    from: '    runs-on: windows-latest',
    to: '    runs-on: ubuntu-latest',
    accepted: false,
  },
  {
    why: 'publish step runs npm directly',
    from: 'run: node scripts/release.ts publish --from "$RUNNER_TEMP/release"\n',
    to: 'run: npm publish\n',
    accepted: false,
  },
  {
    why: 'an action pinned to a tag',
    from: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
    to: 'actions/checkout@v7',
    accepted: false,
  },
  {
    why: 'a secret is referenced',
    from: '      - name: Verify the checked-out commit\n        shell: bash\n',
    to: '      - name: Verify the checked-out commit\n        env:\n          TOKEN: ${{ secrets.INVENTED_TOKEN }}\n        shell: bash\n',
    accepted: false,
  },
  {
    why: 'check-tag replaced by check-candidate',
    from: 'check-tag "$GITHUB_REF_NAME"',
    to: 'check-candidate "$GITHUB_REF_NAME"',
    accepted: false,
  },
  {
    why: 'a step name changed',
    from: 'name: Verify the checked-out commit',
    to: 'name: Confirm the checked-out commit',
    accepted: true,
  },
  {
    why: 'a comment line added',
    from: 'jobs:\n  build:\n',
    to: 'jobs:\n  # An invented note for readers.\n  build:\n',
    accepted: true,
  },
  {
    why: 'the build timeout changed',
    from: BUILD_HEAD,
    to: BUILD_HEAD.replace('timeout-minutes: 15', 'timeout-minutes: 20'),
    accepted: true,
  },
];

for (const row of releaseRows) {
  test(`release.yml: ${row.why} is ${row.accepted ? 'accepted' : 'refused'}`, () => {
    const problems = checkReleaseWorkflow(mutate(releaseYml, row.from, row.to));
    assert.equal(problems.length === 0, row.accepted, JSON.stringify(problems));
  });
}

const SUITE_HEAD =
  '    needs: build\n    runs-on: ubuntu-latest\n    timeout-minutes: 15\n    permissions:\n      contents: read\n';

const candidateWorkflowRows: readonly MutationRow[] = [
  {
    why: 'id-token write in the suite job',
    from: SUITE_HEAD,
    to: `${SUITE_HEAD}      id-token: write\n`,
    accepted: false,
  },
  {
    why: 'id-token write in the build job',
    from: BUILD_HEAD,
    to: BUILD_HEAD.replace('contents: read\n', 'contents: read\n      id-token: write\n'),
    accepted: false,
  },
  {
    why: 'an environment on windows-install',
    from: '    runs-on: windows-latest\n',
    to: '    runs-on: windows-latest\n    environment: npm-release\n',
    accepted: false,
  },
  {
    why: 'an environment on build',
    from: BUILD_HEAD,
    to: `    environment: staging\n${BUILD_HEAD}`,
    accepted: false,
  },
  {
    why: 'the tag filter widened to every v tag',
    from: "      - 'v*-rc.*'\n",
    to: "      - 'v*'\n",
    accepted: false,
  },
  {
    why: 'workflow_dispatch added',
    from: 'on:\n  push:\n',
    to: 'on:\n  workflow_dispatch:\n  push:\n',
    accepted: false,
  },
  {
    why: 'the draft condition of scope removed',
    from: "    if: github.event_name == 'pull_request' && !github.event.pull_request.draft\n",
    to: '',
    accepted: false,
  },
  {
    why: 'the push guard of the candidate check removed',
    from: "      - name: Check the candidate tag against the release set\n        if: github.event_name == 'push'\n",
    to: '      - name: Check the candidate tag against the release set\n',
    accepted: false,
  },
  {
    why: 'check-candidate replaced by check-tag',
    from: 'check-candidate "$GITHUB_REF_NAME"',
    to: 'check-tag "$GITHUB_REF_NAME"',
    accepted: false,
  },
  {
    why: 'the dry run flag removed',
    from: ' --dry-run',
    to: '',
    accepted: false,
  },
  {
    why: 'contents write permission',
    from: '      contents: read',
    to: '      contents: write',
    accepted: false,
  },
  {
    why: 'a publish job added',
    from: '          if-no-files-found: error\n          retention-days: 30\n\n  suite:',
    to: '          if-no-files-found: error\n          retention-days: 30\n\n  publish:\n    name: publish\n    runs-on: ubuntu-latest\n    permissions:\n      contents: read\n    steps:\n      - run: echo invented\n\n  suite:',
    accepted: false,
  },
  {
    why: 'a path line added to the pull request paths',
    from: "      - 'scripts/release.ts'\n",
    to: "      - 'scripts/release.ts'\n      - 'scripts/other.ts'\n",
    accepted: true,
  },
  {
    why: 'a step name changed in build',
    from: 'name: Check types with TypeScript 7',
    to: 'name: Check the types',
    accepted: true,
  },
  {
    why: 'a comment line added',
    from: 'jobs:\n  scope:\n',
    to: 'jobs:\n  # An invented note for readers.\n  scope:\n',
    accepted: true,
  },
];

for (const row of candidateWorkflowRows) {
  test(`release-candidate.yml: ${row.why} is ${row.accepted ? 'accepted' : 'refused'}`, () => {
    const problems = checkCandidateWorkflow(mutate(candidateYml, row.from, row.to));
    assert.equal(problems.length === 0, row.accepted, JSON.stringify(problems));
  });
}

interface SharedRow {
  readonly why: string;
  readonly side: 'release' | 'candidate';
  readonly from: string;
  readonly to: string;
  readonly accepted: boolean;
}

const WINDOWS_HEAD = '    runs-on: windows-latest\n    timeout-minutes: 15\n';

const sharedRows: readonly SharedRow[] = [
  {
    why: 'suite timeout differs in release.yml',
    side: 'release',
    from: SUITE_HEAD,
    to: SUITE_HEAD.replace('timeout-minutes: 15', 'timeout-minutes: 20'),
    accepted: false,
  },
  {
    why: 'suite timeout differs in release-candidate.yml',
    side: 'candidate',
    from: SUITE_HEAD,
    to: SUITE_HEAD.replace('timeout-minutes: 15', 'timeout-minutes: 20'),
    accepted: false,
  },
  {
    why: 'windows-install timeout differs in release.yml',
    side: 'release',
    from: WINDOWS_HEAD,
    to: WINDOWS_HEAD.replace('timeout-minutes: 15', 'timeout-minutes: 20'),
    accepted: false,
  },
  {
    why: 'windows-install timeout differs in release-candidate.yml',
    side: 'candidate',
    from: WINDOWS_HEAD,
    to: WINDOWS_HEAD.replace('timeout-minutes: 15', 'timeout-minutes: 20'),
    accepted: false,
  },
  {
    why: 'a suite step name differs in release.yml',
    side: 'release',
    from: 'name: Run the suite against the packed packages',
    to: 'name: Run the packed suite',
    accepted: false,
  },
  {
    why: 'a windows-install step name differs in release-candidate.yml',
    side: 'candidate',
    from: 'name: Install the tarballs cleanly and start the keeper',
    to: 'name: Install the tarballs',
    accepted: false,
  },
  {
    why: 'only the build job differs in release.yml',
    side: 'release',
    from: BUILD_HEAD,
    to: BUILD_HEAD.replace('timeout-minutes: 15', 'timeout-minutes: 20'),
    accepted: true,
  },
  {
    why: 'only the build job differs in release-candidate.yml',
    side: 'candidate',
    from: BUILD_HEAD,
    to: BUILD_HEAD.replace('timeout-minutes: 15', 'timeout-minutes: 25'),
    accepted: true,
  },
];

for (const row of sharedRows) {
  test(`shared jobs: ${row.why} is ${row.accepted ? 'accepted' : 'refused'}`, () => {
    const release = row.side === 'release' ? mutate(releaseYml, row.from, row.to) : releaseYml;
    const candidate =
      row.side === 'candidate' ? mutate(candidateYml, row.from, row.to) : candidateYml;
    const problems = sharedJobProblems(release, candidate);
    assert.equal(problems.length === 0, row.accepted, JSON.stringify(problems));
  });
}
