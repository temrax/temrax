// Shared queue-plan fixtures and helpers for gate-queue-plan*.test.ts.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { run } from '../../src/cli.ts';
import { EXIT } from '../../src/outcome.ts';
import { queueWorld } from './queue-world.ts';
import type { VerifyWorld } from './verify.ts';
import { gitPath } from './world.ts';

export const REPOSITORY = 'toy-owner/toy-repo';
export const WORKFLOW_REF = 'toy-owner/toy-repo/.github/workflows/queue-gate.yml@refs/heads/main';

/**
 * Use a fixed checkout for the queue fixture. Real Git line-ending conversions and
 * conflicting settings are exercised separately by the verification run tests.
 */
const plainGit = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
};

/** V's own clone of the toy repository at the group commit. */
export function cloneAt(world: VerifyWorld, folder: string, commit: string): void {
  execFileSync(gitPath(), ['clone', '--quiet', '--no-local', world.repository, folder], {
    env: plainGit,
  });
  execFileSync(gitPath(), ['-C', folder, 'checkout', '--quiet', '--detach', commit], {
    env: plainGit,
  });
}

export const git = (world: VerifyWorld, ...args: string[]) =>
  execFileSync(gitPath(), ['-C', world.repository, ...args], { encoding: 'utf8' }).trim();

/** The group commit the queue forms for `head` on `base`: the merge's tree, one parent. */
export function groupCommitOn(
  world: VerifyWorld,
  base: string,
  head: string,
): { group: string; tree: string } {
  const tree = git(world, 'merge-tree', '--write-tree', base, head).split('\n')[0]!;
  const group = git(
    world,
    '-c',
    'user.name=Toy Queue',
    '-c',
    'user.email=queue@example.invalid',
    'commit-tree',
    tree,
    '-p',
    base,
    '-m',
    'Toy group',
  );
  return { group, tree };
}

/** The group commit the queue forms: the merge's tree on the base, one parent (a squash). */
export function groupCommit(world: VerifyWorld, head: string): { group: string; tree: string } {
  return groupCommitOn(world, world.base, head);
}

export function planLine(world: VerifyWorld, head: string, group: string, out: string): string[] {
  return [
    'gate',
    'queue-plan',
    '--repository',
    world.repository,
    '--repository-name',
    REPOSITORY,
    '--pull-request',
    '7',
    '--base',
    world.base,
    '--head',
    head,
    '--group',
    group,
    '--run-id',
    '4711',
    '--attempt',
    '1',
    '--workflow-ref',
    WORKFLOW_REF,
    '--workflow-sha',
    world.base,
    '--pin-tag',
    'pin-12',
    '--pin-commit',
    world.base,
    '--out',
    out,
    '--git',
    gitPath(),
  ];
}

// A single-user repository with no published approvals.
// One confirmed plan serves both the manifest checks and the first run. The moved-base cases write only to a copy of its repository.
export async function planWithoutApproval(t: TestContext) {
  const world = queueWorld(t);
  const head = world.candidate;
  const { group, tree } = groupCommit(world, head);
  git(world, 'update-ref', 'refs/heads/toy-group', group);
  assert.equal(git(world, 'for-each-ref', 'refs/temrax/approvals'), '');
  const out = join(world.root, 'plan');
  assert.equal(await run(planLine(world, head, group, out), world.host), EXIT.passed);
  return { world, head, group, tree, out, answer: world.line() };
}

let indexCount = 0;
/** A commit on `parent` with `files` added or replaced, written through a scratch index. */
export function commitOnto(
  world: VerifyWorld,
  parent: string,
  files: Record<string, string>,
): string {
  const index = join(world.root, `index-${parent.slice(0, 7)}-${(indexCount += 1)}`);
  const env = { ...process.env, GIT_INDEX_FILE: index };
  const exec = (args: string[], input?: string) =>
    execFileSync(gitPath(), ['-C', world.repository, ...args], {
      encoding: 'utf8',
      env,
      ...(input === undefined ? {} : { input }),
    }).trim();
  exec(['read-tree', parent]);
  for (const [path, text] of Object.entries(files)) {
    const blob = exec(['hash-object', '-w', '--stdin'], text);
    exec(['update-index', '--add', '--cacheinfo', `100644,${blob},${path}`]);
  }
  const tree = exec(['write-tree']);
  return exec([
    '-c',
    'user.name=Toy Base',
    '-c',
    'user.email=base@example.invalid',
    'commit-tree',
    tree,
    '-p',
    parent,
    '-m',
    'Toy base with checks',
  ]);
}

/**
 * A stand-in of the TypeScript compiler as an install writes it: its manifest at `version` and a
 * `tsc` launcher that, when Node runs it, writes `mark` (when given) and exits 0.
 */
export function compilerStandIn(version: string, mark: string | null): Record<string, string> {
  return {
    'node_modules/typescript/package.json': JSON.stringify({
      name: 'typescript',
      version,
      bin: { tsc: './bin/tsc' },
    }),
    'node_modules/typescript/bin/tsc':
      mark === null ? '' : `require('node:fs').writeFileSync(${JSON.stringify(mark)}, 'ran');\n`,
  };
}
