// Shared fixtures of the marker tests of `temrax verify` (verify-marker.test.ts,
// verify-marker-running.test.ts, verify-marker-window.test.ts, verify-marker-listing.test.ts and
// verify-marker-end.test.ts): the invented passing and failing
// projects, their contract head, the world that approves and runs them, and the marker read back
// from its store. The tests are registered in those files and never here: Node's JUnit reporter
// names the file that registers a case as its file, and that mapping feeds execution evidence
// (test/support-modules.test.mjs).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { gitMarkerStore, readMarker } from '@temrax/verify';
import { run } from '../../src/cli.ts';
import { EXIT } from '../../src/outcome.ts';
import { gitPath, makeWorld, type World } from './world.ts';

const passing =
  "import test from 'node:test';\ntest('adds', () => {});\ntest('keeps', () => {});\n";
export const failing =
  "import test from 'node:test';\ntest('breaks', () => { throw new Error('x'); });\n";
const project = (body: string) => ({
  'package.json': JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs"' } }),
  'test/a.test.mjs': body,
  '.gitignore': '.temrax/\n',
});
export const CONTRACT = {
  schemaVersion: 1,
  kind: 'contract-head',
  package: 'EXAMPLE.1',
  scope: 'repository',
  risks: [],
  criteria: [],
  protective: false,
};
export const APPROVE = ['--approver-profile', 'example-architect', '--evidence', 'package.json:1'];
export const MARKER_REF = 'refs/temrax/marker';

export interface MarkerWorld extends World {
  readonly state: string;
  line(): Record<string, any>;
  shared(base?: string): string[];
  location(base?: string): string[];
  git(args: string[]): string;
  /** Every file and folder below the verify state's journal and job folders. */
  activity(): string[];
}

export function markerWorld(
  t: TestContext,
  body = passing,
  config: Record<string, unknown> = { schemaVersion: 4 },
): MarkerWorld {
  const world = makeWorld(t, { config, candidateFiles: project(body) });
  const contract = world.file('contract.json', JSON.stringify(CONTRACT));
  const state = join(world.home, '.temrax', 'state', 'verify');
  const git = (args: string[]) =>
    execFileSync(
      gitPath(),
      [
        '-C',
        world.repository,
        '-c',
        'user.name=Example Author',
        '-c',
        'user.email=author@example.invalid',
        ...args,
      ],
      {
        encoding: 'utf8',
        // The world's repository is read without the host's Git configuration.
        env: {
          ...process.env,
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        },
      },
    ).trim();
  return {
    ...world,
    state,
    git,
    line: () => JSON.parse(world.lines.at(-1)!),
    shared: (base = world.base) => [
      '--repository',
      world.repository,
      '--base',
      base,
      '--contract',
      contract,
      '--git',
      gitPath(),
    ],
    location: (base = world.base) => [
      '--repository',
      world.repository,
      '--base',
      base,
      '--git',
      gitPath(),
    ],
    activity: () =>
      ['journal', 'jobs']
        .map((folder) => join(state, folder))
        .filter((folder) => existsSync(folder))
        .flatMap((folder) => readdirSync(folder, { recursive: true }).map(String))
        .sort(),
  };
}

export async function approve(world: MarkerWorld, base = world.base): Promise<string> {
  assert.equal(await run(['verify', 'approve', ...world.shared(base), ...APPROVE], world.host), 0);
  return world.line().approval;
}

export async function greenRun(world: MarkerWorld): Promise<string> {
  const approval = await approve(world);
  const line = ['verify', 'run', ...world.shared(), '--approval', approval];
  assert.equal(await run(line, world.host), EXIT.passed);
  const ran = world.line();
  assert.equal(ran.outcome, 'passed');
  return ran.green;
}

export const marker = (world: MarkerWorld) =>
  readMarker(
    gitMarkerStore({ repository: world.repository, git: gitPath(), ref: MARKER_REF }),
  ).then((stored) => stored.marker);
