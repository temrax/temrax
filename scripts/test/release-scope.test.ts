// The release scope decides from the changed paths of a pull request whether `release-dry-run`
// has anything to find. The Git cases use a repository below a temporary folder.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

import { changedPaths, decideReleaseScope, isReleaseRelevant } from '../ci/release-scope.ts';

const SCRIPT = path.resolve(import.meta.dirname, '..', 'ci', 'release-scope.ts');
const scratch = mkdtempSync(path.join(tmpdir(), 'temrax-release-scope-'));
after(() => rmSync(scratch, { recursive: true, force: true }));

const RELEVANT = [
  'packages/router/src/dispatch.ts',
  'packages/cli/README.md',
  // The suite runs the package tests against the packed packages: tests, support and fixtures count.
  'packages/router/test/dispatch.test.ts',
  'packages/router/test/support/fixture.ts',
  'packages/router/test/fixtures/case.json',
  'packages/router/src/dispatch.test.ts',
  'packages/pricing/price-catalog.json',
  'packages/bench/synthetic/case.py',
  'packages/router/package.json',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'packages/core/tsconfig.build.json',
  'scripts/release.ts',
  'scripts/build-package.ts',
  'scripts/built-package-hooks.ts',
  'LICENSE',
  'NOTICE',
  'docs/delivery/releasing.md',
  '.github/workflows/ci.yml',
  // Case is not trusted: a doubt runs the job.
  'Packages/router/src/dispatch.ts',
  // Paths that are not plain run the job too.
  '',
  '/packages/router/src/a.ts',
  'packages/../scripts/x.ts',
  'packages\\router\\src\\a.ts',
  'packages//router/src/a.ts',
];

const IRRELEVANT = [
  'docs/delivery/packages.md',
  'docs/design/x.md',
  'scripts/ci/tree-check.ts',
  'scripts/checked-gh.ts',
  'scripts/test/release.test.ts',
  'scripts/windows-proof/run.ts',
  '.githooks/lib/checks.ts',
  '.github/workflows/release.yml',
  '.github/workflows/macos-proof.yml',
  'README.md',
  'CHANGELOG.md',
  'AGENTS.md',
  'test/startup.test.mjs',
  'temrax.config.json',
];

for (const file of RELEVANT)
  test(`${JSON.stringify(file)} is release-relevant`, () => {
    assert.equal(isReleaseRelevant(file), true);
  });

for (const file of IRRELEVANT)
  test(`${JSON.stringify(file)} is not release-relevant`, () => {
    assert.equal(isReleaseRelevant(file), false);
  });

test('a pull request that changes only docs, other scripts and other workflows skips the job', () => {
  const verdict = decideReleaseScope([
    'docs/delivery/packages.md',
    'scripts/test/release.test.ts',
    'scripts/ci/tree-check.ts',
    '.github/workflows/macos-proof.yml',
  ]);
  assert.equal(verdict.relevant, false);
});

for (const [name, file] of [
  ['a package test', 'packages/router/test/a.test.ts'],
  ['a test support file', 'packages/router/test/support/helper.ts'],
  ['a fixture', 'packages/router/test/fixtures/input.json'],
] as const)
  test(`a pull request that changes ${name} runs the job`, () => {
    assert.deepEqual(decideReleaseScope(['docs/a.md', file]), {
      relevant: true,
      reason: `${file} is release-relevant`,
    });
  });

test('one relevant path among many runs the job', () => {
  const verdict = decideReleaseScope(['docs/a.md', 'packages/cli/src/main.ts', 'docs/b.md']);
  assert.deepEqual(verdict, {
    relevant: true,
    reason: 'packages/cli/src/main.ts is release-relevant',
  });
});

test('an empty or unreadable change list runs the job', () => {
  assert.equal(decideReleaseScope([]).relevant, true);
  assert.equal(decideReleaseScope(undefined).relevant, true);
});

// ---- Git: the change list of a real pull request, with renames and deletes ------------------

function git(folder: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd: folder, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

function write(folder: string, file: string, text: string): void {
  mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
  writeFileSync(path.join(folder, file), text);
}

interface Pair {
  folder: string;
  base: string;
  head: string;
}

/** A base commit with some files, then a head commit made by `change`. */
function pullRequest(name: string, change: (folder: string) => void): Pair {
  const folder = path.join(scratch, name);
  mkdirSync(folder);
  git(folder, 'init', '--quiet', '--initial-branch=main');
  write(folder, 'packages/router/src/dispatch.ts', 'export const a = 1;\n');
  write(folder, 'packages/router/test/dispatch.test.ts', 'test\n');
  write(folder, 'docs/guide.md', 'guide\n');
  git(folder, 'add', '.');
  git(folder, 'commit', '--quiet', '-m', 'base');
  const base = git(folder, 'rev-parse', 'HEAD').trim();
  change(folder);
  git(folder, 'add', '-A');
  git(folder, 'commit', '--quiet', '--allow-empty', '-m', 'head');
  return { folder, base, head: git(folder, 'rev-parse', 'HEAD').trim() };
}

function verdictOf(pair: Pair) {
  return decideReleaseScope(
    changedPaths(pair.base, pair.head, (args) => git(pair.folder, ...args)),
  );
}

test('real Git: a docs-only change skips the job', () => {
  const pair = pullRequest('docs-only', (folder) => {
    write(folder, 'docs/guide.md', 'changed\n');
    write(folder, 'docs/new.md', 'new\n');
  });
  assert.equal(verdictOf(pair).relevant, false);
});

test('real Git: a changed package test runs the job', () => {
  const pair = pullRequest('tests-docs', (folder) => {
    write(folder, 'packages/router/test/dispatch.test.ts', 'changed\n');
    write(folder, 'docs/guide.md', 'changed\n');
  });
  assert.equal(verdictOf(pair).relevant, true);
});

test('real Git: deleting a product file runs the job', () => {
  const pair = pullRequest('delete', (folder) => {
    rmSync(path.join(folder, 'packages/router/src/dispatch.ts'));
  });
  assert.equal(verdictOf(pair).relevant, true);
});

test('real Git: moving a product file into docs runs the job, because the old path is read', () => {
  const pair = pullRequest('rename-out', (folder) => {
    rmSync(path.join(folder, 'packages/router/src/dispatch.ts'));
    write(folder, 'docs/dispatch.md', 'export const a = 1;\n');
  });
  assert.equal(verdictOf(pair).relevant, true);
});

test('real Git: moving a doc into the product sources runs the job, because the new path is read', () => {
  const pair = pullRequest('rename-in', (folder) => {
    rmSync(path.join(folder, 'docs/guide.md'));
    write(folder, 'packages/router/src/guide.ts', 'guide\n');
  });
  assert.equal(verdictOf(pair).relevant, true);
});

test('real Git: a rename with identical content shows both paths', () => {
  const pair = pullRequest('rename-same', (folder) => {
    git(folder, 'mv', 'docs/guide.md', 'docs/moved.md');
  });
  assert.deepEqual(changedPaths(pair.base, pair.head, (args) => git(pair.folder, ...args)).sort(), [
    'docs/guide.md',
    'docs/moved.md',
  ]);
  assert.equal(verdictOf(pair).relevant, false);
});

test('real Git: paths with spaces, quotes and accents are read exactly', () => {
  const pair = pullRequest('odd-names', (folder) => {
    write(folder, "docs/a b'c.md", 'x\n');
    write(folder, 'packages/router/src/ünï code.ts', 'x\n');
  });
  const paths = changedPaths(pair.base, pair.head, (args) => git(pair.folder, ...args));
  assert.ok(paths.includes("docs/a b'c.md"));
  assert.ok(paths.includes('packages/router/src/ünï code.ts'));
  assert.equal(verdictOf(pair).relevant, true);
});

test('real Git: a head without changes has an empty list and runs the job', () => {
  const pair = pullRequest('empty', () => {});
  assert.deepEqual(
    changedPaths(pair.base, pair.head, (args) => git(pair.folder, ...args)),
    [],
  );
  assert.equal(verdictOf(pair).relevant, true);
});

test('commits that are not full SHAs fail', () => {
  assert.throws(() => changedPaths('main', 'HEAD', () => ''), /full SHAs/);
});

test('the command writes relevant=true and exits 0 when its environment is incomplete', () => {
  const outputFile = path.join(scratch, 'github-output.txt');
  writeFileSync(outputFile, '');
  const result = spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    env: { ...process.env, BASE_SHA: '', HEAD_SHA: '', GITHUB_OUTPUT: outputFile },
  });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /relevant=true/);
  assert.equal(readFileSync(outputFile, 'utf8'), 'relevant=true\n');
});

test('the command writes relevant=false for a docs-only pull request', () => {
  const pair = pullRequest('command', (folder) => {
    write(folder, 'docs/guide.md', 'changed\n');
  });
  const outputFile = path.join(scratch, 'command-output.txt');
  writeFileSync(outputFile, '');
  const result = spawnSync(process.execPath, [SCRIPT], {
    cwd: pair.folder,
    encoding: 'utf8',
    env: { ...process.env, BASE_SHA: pair.base, HEAD_SHA: pair.head, GITHUB_OUTPUT: outputFile },
  });
  assert.equal(result.status, 0);
  assert.equal(readFileSync(outputFile, 'utf8'), 'relevant=false\n');
});
