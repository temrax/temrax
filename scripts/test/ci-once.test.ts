// The full suite runs once per delivery, in the merge group, and that run decides. This is the
// counter-test to the short pull request stage: a change breaks a test the selection does not see.
// The pull request stage must stay green and the merge group must stop the change. A repository
// written here is planned by the real plan, its parts are read and run as ci.yml does, by the real
// part scripts and `node --test`, and the real gate judges the results.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  OBLIGATIONS,
  contractOutput,
  judge,
  windowsPartsOutput,
  type Contract,
} from '../ci/gate.ts';
import { outputLines, plan, type PlanInput, type PlanSources } from '../ci/plan.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const BASE = 'c'.repeat(40);

/** What ci.yml passes to the part script, and a tree with files for each. */
const PATTERNS = ['packages/*/test/**/*.test.ts', 'scripts/test/**/*.test.ts'];
const NEAR = 'packages/toy/test/toy.test.ts';
const FAR = 'packages/far/test/far.test.ts';
const FAR_SCRIPT = 'scripts/test/far.test.ts';
const CHANGED = 'packages/toy/src/toy.ts';

const testOf = (from: string, expected: string) =>
  `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limit } from '${from}';
test('limit', () => assert.${expected});
`;

/** The repository after the change: `limit` has the given value, and `far` still expects 1. */
function files(limit: number): Record<string, string> {
  return {
    'package.json': '{"type":"module"}',
    'temrax.config.json': '{"schemaVersion":1}',
    [CHANGED]: `export const limit: number = ${limit};\n`,
    [NEAR]: testOf('../src/toy.ts', "equal(typeof limit, 'number')"),
    // Three imports lie between the changed file and these tests.
    'packages/far/src/one.ts': "export { limit } from '../../toy/src/toy.ts';\n",
    'packages/far/src/two.ts': "export { limit } from './one.ts';\n",
    [FAR]: testOf('../src/two.ts', 'equal(limit, 1)'),
    [FAR_SCRIPT]: testOf('../../packages/far/src/two.ts', 'equal(limit, 1)'),
  };
}

function sources(tree: Record<string, string>, verified: boolean): PlanSources {
  return {
    rulesOfMain: async () => [
      { type: 'merge_queue' },
      {
        type: 'required_status_checks',
        parameters: { required_status_checks: [{ context: 'ci-gate', integration_id: 15368 }] },
      },
    ],
    pullRequest: async (number) => ({
      number,
      state: 'open',
      draft: false,
      head: { sha: HEAD },
      base: { ref: 'main' },
    }),
    changedPaths: async () => [CHANGED],
    baseConfiguration: () =>
      JSON.stringify({
        schemaVersion: 9,
        operation: { mode: 'single-user' },
        evidence: { stack: { checks: ['typecheck', 'format'] } },
        delivery: {
          stages: ['queue-gate', 'verify'].map((component) => ({
            component,
            stage: verified ? 'required' : 'observing',
          })),
        },
      }),
    tree: () => ({ files: Object.keys(tree), read: (file) => tree[file] ?? '' }),
  };
}

const EVENTS: Readonly<Record<'pull_request' | 'merge_group', PlanInput['event']>> = {
  pull_request: {
    pull_request: { number: 7, draft: false, head: { sha: HEAD }, base: { sha: BASE } },
  },
  merge_group: { merge_group: { head_sha: SHA, base_sha: BASE, base_ref: 'refs/heads/main' } },
};

/** Runs every part of one job the way ci.yml does; returns the files that ran and the result. */
function runParts(
  folder: string,
  contract: Contract,
  parts: Contract['linuxParts'],
  script: string,
  argumentsOf: (part: number) => string[],
): { ran: string[]; result: string } {
  if (parts === null) return { ran: [], result: 'skipped' };
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GITHUB_EVENT_NAME: contract.event,
    TEST_PLAN: contractOutput(contract),
    WINDOWS_PARTS: windowsPartsOutput(contract),
  };
  delete env.NODE_TEST_CONTEXT;
  const node = (args: string[]) =>
    spawnSync(process.execPath, args, { cwd: folder, env, encoding: 'utf8' });
  const ran: string[] = [];
  let result = 'success';
  for (const at of parts.keys()) {
    const listed = node([path.join(ROOT, 'scripts/ci', script), ...argumentsOf(at + 1)]);
    assert.equal(listed.status, 0, listed.stderr);
    const own = listed.stdout.trim().split('\n');
    ran.push(...own);
    if (node(['--test', ...own]).status !== 0) result = 'failure';
  }
  return { ran: ran.sort(), result };
}

/** One run of ci.yml over the repository on disk. Jobs that run no tests of it succeed. */
async function run(
  eventName: 'pull_request' | 'merge_group',
  limit: number,
  verified: boolean,
): Promise<{ green: boolean; problems: readonly string[]; linux: string[]; windows: string[] }> {
  const tree = files(limit);
  const folder = mkdtempSync(path.join(tmpdir(), 'temrax-ci-once-'));
  try {
    for (const [file, text] of Object.entries(tree)) {
      mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
      writeFileSync(path.join(folder, file), text);
    }
    const contract = await plan(
      { eventName, sha: SHA, repositoryId: 1101, event: EVENTS[eventName] },
      sources(tree, verified),
    );
    const linux = runParts(folder, contract, contract.linuxParts, 'linux-part.ts', (part) => [
      String(part),
      ...PATTERNS,
    ]);
    const windows = runParts(
      folder,
      contract,
      contract.windowsParts,
      'windows-parts.ts',
      (part) => ['part', String(part)],
    );
    const outputs = Object.fromEntries(
      outputLines(contract).map((line) => {
        const at = line.indexOf('=');
        return [line.slice(0, at), line.slice(at + 1)];
      }),
    );
    const needs = {
      plan: { result: 'success', outputs },
      ...Object.fromEntries(
        OBLIGATIONS.map((name) => [
          name,
          { result: contract.jobs[name] ? 'success' : 'skipped', outputs: {} },
        ]),
      ),
      'test-part': { result: linux.result },
      'windows-test-part': { result: windows.result },
    };
    const { passed, problems } = judge(JSON.stringify(needs), eventName, SHA);
    return { green: passed, problems, linux: linux.ran, windows: windows.ran };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test('a change that breaks an unrelated test passes the pull request stage and stops in the merge group', async () => {
  const [admission, beside, alone] = await Promise.all([
    run('pull_request', 2, true),
    run('merge_group', 2, true),
    run('merge_group', 2, false),
  ]);
  assert.deepEqual(admission.linux, [NEAR], 'the broken test is not selected');
  assert.deepEqual(admission.problems, []);
  assert.equal(admission.green, true);
  // Beside the queue verifier, which runs the Linux suite, the package tests on Windows fail.
  assert.deepEqual(beside.windows, [FAR, NEAR]);
  assert.deepEqual(beside.problems, ['required job windows-test-part is failure']);
  // Without the verifier CI runs both suites, and both fail.
  assert.deepEqual(alone.linux, [FAR, NEAR, FAR_SCRIPT]);
  assert.deepEqual(alone.problems, [
    'required job test-part is failure',
    'required job windows-test-part is failure',
  ]);
});

test('the matching change that breaks nothing passes both stages', async () => {
  const runs = await Promise.all([
    run('pull_request', 1, true),
    run('merge_group', 1, true),
    run('merge_group', 1, false),
  ]);
  for (const { green, problems } of runs) {
    assert.deepEqual(problems, []);
    assert.equal(green, true);
  }
  assert.deepEqual(runs[2].linux, [FAR, NEAR, FAR_SCRIPT]);
});
