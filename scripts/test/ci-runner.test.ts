// The runner label of the Linux jobs: the table of allowed labels written out by hand, the fork
// rule, and the real `plan` script run as GitHub runs it, so a bad `CI_RUNNER` value is shown to
// fail the plan before it writes any output.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { RUNNER_LABELS, RunnerRefused, isForkPullRequest, linuxRunner } from '../ci/runner.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const REPOSITORY = 'temrax/temrax';
const ALLOWED = [
  'ubuntu-latest',
  'ubicloud-standard-2',
  'ubicloud-standard-4',
  'ubicloud-standard-8',
];

test('the allowed labels are exactly GitHub and Ubicloud with 2, 4 and 8 cores', () => {
  assert.deepEqual([...RUNNER_LABELS], ALLOWED);
});

test('an allowed value gives that label', () => {
  for (const label of ALLOWED) assert.equal(linuxRunner(label, false), label);
});

test('any other value, an empty or missing one included, is refused and the message names the allowed values', () => {
  const others = [
    undefined,
    '',
    ' ',
    'ubuntu-22.04',
    'ubuntu-latest ',
    ' ubuntu-latest',
    'Ubuntu-Latest',
    'ubicloud',
    'ubicloud-standard-16',
    'ubicloud-standard-4-arm',
    'ubicloud-standard-2,ubicloud-standard-4',
    'windows-latest',
    'self-hosted',
  ];
  for (const value of others) {
    assert.throws(
      () => linuxRunner(value, false),
      (error: unknown) =>
        error instanceof RunnerRefused && ALLOWED.every((label) => error.message.includes(label)),
      `refused: ${JSON.stringify(value)}`,
    );
  }
});

test('a pull request from a fork always gets GitHub, whatever the variable says', () => {
  for (const value of [...ALLOWED, undefined, '', 'ubicloud-standard-8', 'junk'])
    assert.equal(linuxRunner(value, true), 'ubuntu-latest');
});

test('isForkPullRequest: only a pull request whose head repository differs is a fork; a doubt counts as a fork', () => {
  const same = { pull_request: { head: { repo: { full_name: REPOSITORY } } } };
  const other = { pull_request: { head: { repo: { full_name: 'someone/temrax' } } } };
  assert.equal(isForkPullRequest('pull_request', same, REPOSITORY), false);
  assert.equal(isForkPullRequest('pull_request', other, REPOSITORY), true);
  assert.equal(
    isForkPullRequest('pull_request', { pull_request: { head: { repo: null } } }, REPOSITORY),
    true,
  );
  assert.equal(isForkPullRequest('pull_request', { pull_request: {} }, REPOSITORY), true);
  assert.equal(isForkPullRequest('pull_request', null, REPOSITORY), true);
  assert.equal(isForkPullRequest('merge_group', { merge_group: {} }, REPOSITORY), false);
  assert.equal(isForkPullRequest('merge_group', other, REPOSITORY), false);
});

/** Runs the actual planner at the checkout's commit with the given runner and event. */
function runPlan(
  variable: string | undefined,
  eventName = 'merge_group',
  ref?: string,
): {
  status: number | null;
  stdout: string;
  output: string;
} {
  const folder = mkdtempSync(path.join(tmpdir(), 'temrax-ci-runner-'));
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const eventPath = path.join(folder, 'event.json');
    const outputPath = path.join(folder, 'output.txt');
    writeFileSync(
      eventPath,
      JSON.stringify(
        eventName === 'merge_group'
          ? {
              merge_group: { head_sha: sha, base_sha: 'd'.repeat(40), base_ref: 'refs/heads/main' },
            }
          : {},
      ),
    );
    writeFileSync(outputPath, '');
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? '',
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? '' } : {}),
      GITHUB_EVENT_NAME: eventName,
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: sha,
      GITHUB_REPOSITORY: REPOSITORY,
      GITHUB_OUTPUT: outputPath,
      TEMP: folder,
      TMP: folder,
    };
    if (ref !== undefined) env.GITHUB_REF = ref;
    if (variable !== undefined) env.CI_RUNNER = variable;
    const result = spawnSync(process.execPath, ['scripts/ci/plan.ts'], {
      cwd: ROOT,
      env,
      encoding: 'utf8',
    });
    return {
      status: result.status,
      stdout: result.stdout,
      output: readFileSync(outputPath, 'utf8'),
    };
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

test('the nightly run and a manual start plan the whole Linux suite, the manual one Windows too', () => {
  function outputs(event: string) {
    const result = runPlan('ubuntu-latest', event, 'refs/heads/main');
    assert.equal(result.status, 0, result.stdout);
    const lines = result.output.trim().split('\n');
    const contract = JSON.parse(lines.shift()!.slice('contract='.length));
    assert.equal(contract.event, event);
    assert.ok(lines.includes('test-part=true'));
    for (const job of ['windows-test-part', 'windows-proof'])
      assert.ok(lines.includes(`${job}=${event === 'workflow_dispatch'}`), job);
    return contract.linuxParts;
  }
  assert.deepEqual(outputs('workflow_dispatch'), outputs('schedule'));
});

test('manual runs cannot post a green gate on another branch, a tag or an unknown ref', () => {
  for (const ref of ['refs/heads/feature', 'refs/tags/main', 'main', undefined]) {
    const result = runPlan('ubuntu-latest', 'workflow_dispatch', ref);
    assert.equal(result.status, 1, String(ref));
    assert.match(result.stdout, /manual runs require refs\/heads\/main/);
    assert.equal(result.output, '');
  }
});

test('plan.ts writes the runner as the output linux-runner for each allowed value', () => {
  for (const label of ALLOWED) {
    const result = runPlan(label);
    assert.equal(result.status, 0, result.stdout);
    assert.ok(result.output.split('\n').includes(`linux-runner=${label}`), label);
  }
});

test('plan.ts fails on a value outside the list, names the allowed values and writes no output', () => {
  for (const value of [undefined, '', 'ubicloud-standard-16', 'ubuntu-latest ']) {
    const result = runPlan(value);
    assert.equal(result.status, 1, JSON.stringify(value));
    assert.match(result.stdout, /^plan: failed \(CI_RUNNER is /);
    for (const label of ALLOWED) assert.ok(result.stdout.includes(label), label);
    assert.match(result.stdout, /no job runs and ci-gate is red/);
    assert.equal(result.output, '');
  }
});
