import assert from 'node:assert/strict';
import test from 'node:test';
import { localPlan, planWithTools, runSelection, wslPlan } from '../ci/local-selection.ts';
import {
  installedLinks,
  readCompilerProbe,
  runWslFiles,
  wslDistribution,
  wslTestArguments,
} from '../ci/local-wsl.ts';

const script = 'scripts/test/pinned-gate.test.ts';
const guard = 'scripts/test/ci-select.test.ts';
const scanner = 'scripts/test/checked-gh.test.ts';
const router = 'packages/router/test/router.test.ts';

test('only one explicit distribution enables WSL', () => {
  assert.equal(wslDistribution([]), undefined);
  assert.equal(wslDistribution(['--wsl', 'Example-26.04']), 'Example-26.04');
  for (const args of [
    ['--wsl'],
    ['--wsl', ''],
    ['--wsl', '--exec'],
    ['--wsl', 'a\nb'],
    ['--wsl', 'a', '--wsl', 'b'],
    ['--other', 'a'],
  ])
    assert.throws(() => wslDistribution(args), /usage/);
});

test('the same selection supplies the host, the WSL files and the reported remainder', () => {
  const changes = ['scripts/ci/plan.ts'];
  const plan = localPlan(changes, { files: [script, scanner, guard, router], read: () => '' });
  const { run, left } = planWithTools(changes, plan.left, () => ({ gitleaks: false, gh: false }));
  const lines: string[] = [];
  const host: string[] = [];
  runSelection(
    { run: plan.run, left },
    (file) => {
      host.push(file);
      return true;
    },
    (line) => lines.push(line),
    run,
  );
  assert.deepEqual(host, [guard]);
  assert.deepEqual(run, [script]);
  assert.deepEqual(lines.slice(0, 5), [
    'selected 4 Linux test files',
    `left to CI: ${scanner} (needs gitleaks)`,
    `left to CI: ${router} (outside the local test folders)`,
    `selected for WSL: ${script}`,
    `selected locally: ${guard}`,
  ]);
});

test('only selected tool users under a changed root cause a tool probe', (t) => {
  const probe = t.mock.fn(() => ({ gitleaks: true, gh: false }));
  const left = [scanner, script].map((file) => ({ file, reason: 'host' }));
  const changes = ['scripts/example.ts'];
  assert.deepEqual(planWithTools(changes, left), { run: [], left });
  assert.deepEqual(planWithTools(['docs/guide.md'], left, probe), { run: [], left });
  assert.deepEqual(planWithTools(changes, left.slice(1), probe).run, [script]);
  assert.equal(probe.mock.callCount(), 0);
  assert.deepEqual(planWithTools(changes, left, probe).run, [scanner, script]);
  assert.equal(probe.mock.callCount(), 1);
  const review = { file: 'scripts/test/pinned-review.test.ts', reason: 'host' };
  assert.deepEqual(planWithTools(changes, [review], probe).left, [
    { ...review, reason: 'needs gh' },
  ]);
  assert.equal(probe.mock.callCount(), 2);
});

test('Docker and npm stay in CI before the compiler probe', () => {
  const changes = ['packages/bench/package.json', 'packages/core/README.md'];
  const files = [
    'packages/bench/test/resources-docker.test.ts',
    'packages/bench/test/directions.test.ts',
    'packages/core/test/packed.test.ts',
    'packages/bench/test/synthetic-suite.test.ts',
    'packages/core/test/evidence-seams.test.ts',
  ];
  const deferred = files.map((file) => ({ file, reason: 'host' }));
  const plan = wslPlan(changes, deferred, { gitleaks: true, gh: true });
  assert.deepEqual(plan.run, [files[1], ...files.slice(3)]);
  assert.deepEqual(plan.left, [
    { file: files[0], reason: 'needs Docker' },
    { file: files[2], reason: 'needs npm' },
  ]);
  assert.deepEqual(wslPlan([], deferred, { gitleaks: true, gh: true }).left, deferred);
});

test('a single plain test path cannot expand to tests outside the selection', () => {
  const plan = (file: string) =>
    wslPlan(['scripts/a.ts'], [{ file, reason: 'host' }], { gitleaks: false, gh: false });
  assert.deepEqual(plan('scripts/test/sub/a.test.ts').run, ['scripts/test/sub/a.test.ts']);
  assert.throws(() => plan('scripts/test/sub/*.test.ts'), /plain test path/);
  assert.throws(() => plan('scripts/test/../other.test.ts'), /plain test path/);
});

test('each Linux child gets a fresh environment, a timeout and one literal file argument', () => {
  assert.deepEqual(wslTestArguments('Example-1', '/tmp/preview', script, 1250), [
    '--distribution',
    'Example-1',
    '--cd',
    '/tmp/preview/repo',
    '--exec',
    '/usr/bin/env',
    '-i',
    'PATH=/usr/local/bin:/usr/bin:/bin',
    'HOME=/dev/null',
    'TMPDIR=/tmp/preview/tmp',
    'timeout',
    '--kill-after=5',
    '1.25s',
    'node',
    '--test',
    '--test-isolation=none',
    script,
  ]);
});

test('only verified links to committed members can be reproduced in Linux', () => {
  const root = 'packages/demo/package.json';
  const files = [root, 'packages/core/package.json', 'packages/schema/package.json'];
  const read = (file: string) =>
    file === root
      ? JSON.stringify({
          dependencies: { '@temrax/core': 'workspace:0.4.0' },
          devDependencies: { '@temrax/schema': 'workspace:0.4.0' },
        })
      : '{}';
  const resolve = (link: string) => link.replace('demo/node_modules/@temrax/', '');
  assert.deepEqual(installedLinks({ files, read }, resolve), [
    'packages/demo/node_modules/@temrax/core',
    'packages/demo/node_modules/@temrax/schema',
  ]);
  assert.throws(
    () => installedLinks({ files, read }, () => 'elsewhere'),
    /unexpected workspace link/,
  );
  assert.throws(
    () => installedLinks({ files: files.slice(0, 2), read }, resolve),
    /workspace dependency/,
  );
});

test('an empty or unexpected compiler probe cannot authorize a run', () => {
  assert.equal(readCompilerProbe('present'), undefined);
  const name = '@typescript/typescript-linux-arm64';
  assert.equal(readCompilerProbe(name), name);
  for (const output of ['', 'unknown', 'present\nextra', '@typescript/typescript-win32-x64'])
    assert.throws(() => readCompilerProbe(output), /unexpected WSL compiler probe/);
});

test('a missing compiler leaves the remaining time for unrelated tests', async () => {
  const counts = await runWslFiles(
    ['packages/router/test/readme-example.test.ts', router],
    async (file, remaining) => {
      assert.equal(file, router);
      assert.equal(remaining, 598_000);
      return false;
    },
    () => {},
    { now: () => 2000, deadline: 600_000, missing: '@typescript/typescript-linux-arm64' },
  );
  assert.deepEqual(counts, { run: 1, failed: 1, left: 1 });
});

test('three workers share one queue and a failed file does not hide a later result', async () => {
  const files = ['one', 'two', 'three', 'four', 'five'];
  const started: string[] = [];
  const lines: string[] = [];
  let active = 0;
  let peak = 0;
  const counts = await runWslFiles(
    files,
    async (file, remaining) => {
      started.push(file);
      peak = Math.max(peak, ++active);
      assert.equal(remaining, 600_000);
      await Promise.resolve();
      active--;
      return file !== 'two';
    },
    (line) => lines.push(line),
    { now: () => 0 },
  );
  assert.deepEqual(counts, { run: 5, failed: 1, left: 0 });
  assert.equal(peak, 3);
  assert.deepEqual(started, files);
  assert.ok(lines.includes('failed in WSL: two (0.00 s)'));
  assert.ok(lines.includes('passed in WSL: five (0.00 s)'));
});

test('the deadline applies to the whole WSL part and names each file still waiting', async () => {
  let time = 0;
  const lines: string[] = [];
  const counts = await runWslFiles(
    ['first', 'second'],
    async (file) => {
      assert.equal(file, 'first');
      time = 600_000;
      return true;
    },
    (line) => lines.push(line),
    { now: () => time },
  );
  assert.deepEqual(counts, { run: 1, failed: 1, left: 0 });
  assert.deepEqual(lines.sort(), [
    'failed in WSL: second (part timed out)',
    'passed in WSL: first (600.00 s)',
  ]);
});
