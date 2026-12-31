import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Release } from './release.ts';

interface Reading {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export function cleanInstall(npm: Reading) {
  assert(!npm.error && npm.status === 0, 'npm install failed');
  assert.doesNotMatch(npm.stdout + '\n' + npm.stderr, /\bwarn(?:ing)?s?\b/iu, 'npm install warned');
}

function answer(result: Reading, command: string, exit = 0) {
  assert(!result.error, result.error);
  assert.equal(result.status, exit, command + ' returned ' + result.status + ', expected ' + exit);
  const body = JSON.parse(result.stdout);
  assert.equal(body.command, command);
  assert.equal(body.exit, exit);
  return body;
}

// v1.6.4 packages/cli/src/doctor.ts and packages/supervisor/src/host.ts.
export function doctor(result: Reading, arch: string, keeper: string) {
  const body = answer(result, 'doctor');
  assert.partialDeepStrictEqual(body.host, { platform: 'darwin', arch, node: process.version });
  const check = (id: string) => {
    const matches = body.checks.filter((entry: { id: string }) => entry.id === id);
    assert.equal(matches.length, 1, id);
    assert.equal(matches[0].status, 'passed', id);
    return matches[0];
  };
  check('native.launcher');
  const [artifact] = check('native.helper').detail.artifacts;
  assert.equal(artifact.sha256, keeper);
  assert.deepEqual(artifact.steps, ['provision', 'desktop', 'coalition', 'job']);
}

export function initialized(result: Reading, configuration: unknown, schemaVersion: number) {
  const body = answer(result, 'init');
  assert.equal(body.stack, 'node');
  assert(Array.isArray(body.changed) && body.changed.includes('temrax.config.json'));
  assert.deepEqual(configuration, {
    schemaVersion,
    operation: { mode: 'single-user' },
    evidence: { verify: { effectLevel: 'required' } },
    mergeGovernance: { gate: { effectLevel: 'required' } },
  });
}

// Compare the CLI runView to the one known case, including its committed inputs.
// A blocked run, a signal or a runner failure without a failed case cannot prove red.
export function verified(result: Reading, base: string, head: string, red: boolean) {
  const body = answer(result, 'verify', red ? 1 : 0);
  const outcome = red ? 'failed' : 'passed';
  assert.equal(body.operation, 'run');
  assert.equal(body.plan.base, base);
  assert.equal(body.plan.head, head);
  assert.equal(body.outcome, outcome);
  assert.equal(body.verdict, outcome);
  assert.equal(body.reason, red ? 'red_evidence' : null);
  assert.equal(body.mode, 'required');
  assert.equal(body.blocks, red);
  if (red) assert.equal(body.green, null);
  else assert.match(body.green, /^[a-f0-9]{64}$/u);
  assert.equal(body.obligations.length, 1);
  const [step] = body.obligations;
  assert.equal(step.outcome, outcome);
  assert.deepEqual(step.cases, { total: 1, passed: red ? 0 : 1, failed: red ? 1 : 0, skipped: 0 });
  return {
    base,
    head,
    exit: result.status,
    outcome,
    reason: body.reason,
    green: body.green,
    cases: step.cases,
  };
}

export const steps = ['version', 'doctor', 'init', 'green', 'red', 'recovery'] as const;
export type Results = Partial<Record<(typeof steps)[number], unknown>>;

function localGit(cwd: string, args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    timeout: 10000,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

export function firstDay(
  root: string,
  release: Release,
  call: (cwd: string, args: string[]) => Reading,
  results: Results,
  flush: () => void,
  executeGit = localGit,
) {
  // A program that ends cleanly on the signal of the time limit still ran out of time.
  const run = (cwd: string, args: string[]) => {
    const reading = call(cwd, args);
    assert(!reading.error, reading.error);
    return reading;
  };
  const version = run(root, ['--version']);
  assert.equal(version.status, 0);
  assert.equal(version.stdout, release.version + '\n');
  results.version = release.version;
  flush();
  const health = run(root, ['doctor']);
  doctor(health, process.arch, release.keeper);
  results.doctor = 'passed';
  flush();

  const project = join(root, 'sum');
  mkdirSync(project, { mode: 0o700 });
  const git = (...args: string[]) => executeGit(project, args);
  const commit = (message: string) => {
    git('add', '--all');
    git(
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      message,
    );
    return git('rev-parse', 'HEAD');
  };
  git('init', '--quiet', '--initial-branch', 'main');
  const write = (path: string, content: string) =>
    writeFileSync(join(project, path), content + '\n');
  write('package.json', JSON.stringify({ private: true, scripts: { test: 'node --test' } }));
  mkdirSync(join(project, 'test'));
  write(
    'test/sum.test.mjs',
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { sum } from '../sum.mjs';",
      "test('addition', () => assert.equal(sum(2, 3), 5));",
    ].join('\n'),
  );
  write('sum.mjs', 'export function sum(a, b) { return a + b; }');
  commit('Create addition test');
  // Bare init in 1.6.4 checks the remote and default branch.
  const init = run(project, ['init', '--repository', project, '--json']);
  const config = JSON.parse(readFileSync(join(project, 'temrax.config.json'), 'utf8'));
  initialized(init, config, release.schemaVersion);
  results.init = config;
  const base = commit('Initialize Temrax');
  flush();
  for (const [step, expression] of [
    ['green', 'a + b'],
    ['red', 'a - b'],
    ['recovery', 'b + a'],
  ] as const) {
    write('sum.mjs', 'export const sum = (a, b) => ' + expression + ';');
    const head = commit(step);
    const result = run(project, ['verify', 'run', '--repository', project, '--base', base]);
    results[step] = verified(result, base, head, step === 'red');
    flush();
  }
}
