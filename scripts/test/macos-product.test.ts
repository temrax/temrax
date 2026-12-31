// The two columns in docs/delivery/macos-process-proof.md are the independent
// control. No prototype or product job, clock or network is needed to grade them.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tagged, published, registry } from '../macos-product/release.ts';
import {
  cleanInstall,
  doctor,
  firstDay,
  initialized,
  verified,
  steps,
} from '../macos-product/first-day.ts';
import { installation } from '../macos-product/installation.ts';
import { initial, quarantine, record, run } from '../macos-product/measure.ts';
import {
  compare,
  decide,
  outcome,
  type Evidence,
  type Observation,
} from '../macos-product/oracle.ts';

const text = (path: string) =>
  readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r', '');
test('only a public manual matrix measures the product, with evidence even on failure', () => {
  const workflow = text('../../.github/workflows/macos-product.yml');
  assert.equal(
    workflow.split('\non:\n')[1]?.split('\n\n')[0],
    `  workflow_dispatch:
    inputs:
      version:
        description: Published Temrax version (without v)
        type: string
        required: true
        default: '1.6.4'`,
  );
  assert.match(workflow, /permissions:\n  contents: read\n\njobs:/);
  assert.match(workflow, /persist-credentials: false\n +fetch-depth: 0/);
  assert.match(workflow, /timeout-minutes: 9/);
  assert.deepEqual(workflow.match(/.*inputs\.version.*/g), [
    '          PRODUCT_VERSION: ${{ inputs.version }}',
  ]);
  assert.deepEqual(workflow.match(/^\S.*:.*$/gm), [
    'name: Published macOS product proof',
    'on:',
    'permissions:',
    'jobs:',
  ]);
  assert.deepEqual(workflow.match(/^ +runs-on:.+$/gm), ['    runs-on: ${{ matrix.runner }}']);
  assert.match(
    workflow,
    /fail-fast: false\n +matrix:\n +runner: \[macos-26, macos-15, macos-26-intel\]/,
  );
  assert.doesNotMatch(
    workflow,
    /continue-on-error|needs:|include:|exclude:|sudo|pull_request|secrets\./,
  );
  assert.deepEqual(workflow.match(/^ +if:.+$/gm), [
    '    if: github.event.repository.private == false',
    '        if: always()',
  ]);
  assert.deepEqual(workflow.match(/^ +run:.+$/gm), [
    '        run: node scripts/macos-product/measure.ts "${{ matrix.runner }}" "$RUNNER_TEMP/product.json"',
  ]);
  assert.match(workflow, /actions\/upload-artifact@[a-f0-9]{40}[^\n]*\n +if: always\(\)/);
  assert.match(workflow, /path: \$\{\{ runner.temp \}\}\/product.json/);
  assert.deepEqual(
    Array.from(workflow.matchAll(/uses: (\S+)@([a-f0-9]{40})/g), (m) => m[1]),
    ['actions/checkout', 'actions/setup-node', 'actions/upload-artifact'],
  );
});

test('runtime imports reach only installed exports and independent observers', () => {
  const visited = new Set<string>();
  function follow(url: URL) {
    if (visited.has(url.href)) return;
    visited.add(url.href);
    // The string literal is a file written inside the invented project.
    const body = readFileSync(url, 'utf8').replace('"import { sum } from \'../sum.mjs\';"', '');
    for (const [, path] of body.matchAll(/(?:from\s+|import\s*(?:\(\s*)?)['"]([^'"]+)['"]/g)) {
      if (path!.startsWith('node:')) continue;
      assert(path!.startsWith('.'), path);
      const next = new URL(path!, url);
      assert.match(
        next.pathname,
        /\/scripts\/(macos-product\/(measure|cases|installation|oracle|release|first-day)|macos-proof\/(facts|process-table|fixture))\.ts$/,
      );
      follow(next);
    }
  }
  for (const path of ['../macos-product/measure.ts', '../macos-proof/fixture.ts'])
    follow(new URL(path, import.meta.url));
  assert.equal(visited.size, 9);
  const calls = text('../macos-product/cases.ts');
  for (const method of ['start', 'recover', 'inspect', 'cancel', 'reap'])
    assert(calls.includes('jobs.' + method + '('));
  assert.match(calls, /await import\(install\.posix\)/);
  assert.match(text('../macos-product/installation.ts'), /resolve\('@temrax\/supervisor\/posix'\)/);
});

const version = '1.6.4';
const keeper = '@temrax/keeper-darwin-arm64';
const other = '@temrax/keeper-darwin-x64';
const supervisor = '@temrax/supervisor';
const router = '@temrax/router';
const integrity = 'sha512-' + 'A'.repeat(86) + '==';
const sha256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const manifest = (name: string) =>
  JSON.stringify({
    name,
    version,
    ...(name === supervisor
      ? { exports: { './posix': './dist/src/posix/index.js', './host': './dist/src/host.js' } }
      : {}),
  });
const release = () => {
  const names = [keeper, other, router, supervisor, 'temrax'].sort();
  const packages = names.map((name) => ({
    name,
    version,
    integrity,
    unpackedSize: Buffer.byteLength(manifest(name)),
    resolved: registry + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz',
  }));
  return { names, packages, version, keeper: sha256, schemaVersion: 7, commit: 'a'.repeat(40) };
};

test('only an exact tag supplies the dependency closure, platform digest and Node schema', async () => {
  const expected = release();
  const git = (args: string[]) => {
    if (args[0] === 'rev-parse') {
      assert.deepEqual(args, ['rev-parse', '--verify', 'refs/tags/v1.6.4^{commit}']);
      return expected.commit;
    }
    const prefix = expected.commit + ':packages/';
    assert(args[1]!.startsWith(prefix));
    const path = args[1]!.slice(prefix.length);
    if (path === 'supervisor/src/darwin/pins.ts') return "  arm64: '" + sha256 + "',";
    if (path === 'cli/src/init.ts') return 'const configuration = {\n  schemaVersion: 7,';
    const name = path === 'cli/package.json' ? 'temrax' : '@temrax/' + path.split('/')[0];
    return JSON.stringify({
      name,
      version,
      devDependencies: { omitted: 'workspace:0.0.0' },
      dependencies: name === 'temrax' ? { [supervisor]: 'workspace:1.6.4' } : {},
      optionalDependencies:
        name === supervisor ? { [keeper]: 'workspace:1.6.4', [other]: 'workspace:1.6.4' } : {},
    });
  };
  for (const input of [
    '',
    'latest',
    '1.6',
    'v1.6.4',
    '01.6.4',
    '1.6.4\n',
    '1.6.4; echo x',
    '--help',
  ])
    assert.throws(() => tagged(input, 'arm64', git), /exact version/);
  assert.throws(() => tagged(version, 'x64', git), /keeper digest/);
  const tag = tagged(version, 'arm64', git);
  const registryAnswer = (patch: object) =>
    published(tag, async (url) => {
      const pkg = expected.packages.find(
        (p) => registry + p.name.replace('/', '%2f') + '/' + version === url,
      )!;
      return Response.json({
        name: pkg.name,
        version,
        dist: { integrity, tarball: pkg.resolved, unpackedSize: pkg.unpackedSize, ...patch },
      });
    });
  assert.deepEqual(await registryAnswer({}), expected);
  for (const change of [{ integrity: 'sha512-' }, { unpackedSize: 0 }, { tarball: 'file:cli.tgz' }])
    await assert.rejects(registryAnswer(change));
});

test('only canonical installed entries, exact bytes and the full registry lock qualify', (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'product-install-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const expected = release();
  const lock: Record<string, object> = { '': {} };
  const folder = (name: string) => join(root, 'node_modules', name);
  for (const pkg of expected.packages) {
    const name = pkg.name;
    lock['node_modules/' + name] = { ...pkg };
    if (name === other) continue;
    const dir = folder(name);
    mkdirSync(join(dir, 'dist', 'src', 'posix'), { recursive: true });
    if (name === 'temrax') writeFileSync(join(dir, 'dist/src/main.js'), '');
    if (name === keeper) writeFileSync(join(dir, 'dist/keeper'), '');
    if (name === supervisor) {
      writeFileSync(join(dir, 'dist/src/posix/index.js'), '');
      writeFileSync(join(dir, 'dist/src/host.js'), '');
    }
    writeFileSync(join(dir, 'package.json'), manifest(name));
  }
  const read = (arch = 'arm64') => {
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages: lock }));
    return installation(root, join(root, 'checkout'), arch, expected);
  };
  assert.deepEqual(
    read()
      .packages.filter((p) => !p.installed)
      .map((p) => p.name),
    [other],
  );
  // The measurement opens this file, so the name of its package is not enough.
  assert.equal(read().keeper, join(realpathSync.native(folder(keeper)), 'dist', 'keeper'));
  assert.throws(() => installation(root, root, 'arm64', expected), /checkout-based/);
  assert.throws(() => read('x64'), /installed packages/);
  for (const pkg of expected.packages) {
    const key = 'node_modules/' + pkg.name;
    delete lock[key];
    assert.throws(() => read(), /lock packages/);
    for (const change of [
      { version: '0.9.0' },
      { link: true },
      { resolved: 'file:../pkg' },
      { integrity: 'sha512-wrong' },
    ]) {
      lock[key] = { ...pkg, ...change };
      assert.throws(() => read(), /lock record/);
    }
    lock[key] = pkg;
  }
  mkdirSync(folder(other));
  assert.throws(() => read(), /installed packages/);
  rmSync(folder(other), { recursive: true });
  writeFileSync(join(folder(router), 'package.json'), manifest(router).replace(version, '0.0.1'));
  assert.throws(() => read(), /manifest/);
  writeFileSync(join(folder(router), 'package.json'), manifest(router) + ' ');
  assert.throws(() => read(), /size/);
  writeFileSync(join(folder(router), 'package.json'), manifest(router));
  expected.keeper = '0'.repeat(64);
  assert.throws(() => read(), /Keeper differs/);
});

const reading = (answer: unknown, status = 0) => ({
  stdout: JSON.stringify(answer),
  stderr: '',
  status,
});
const artifact = { sha256, steps: ['provision', 'desktop', 'coalition', 'job'] };
const checks = [
  { id: 'native.helper', status: 'passed', detail: { artifacts: [artifact] } },
  { id: 'native.launcher', status: 'passed' },
];
const health = {
  command: 'doctor',
  exit: 0,
  host: { platform: 'darwin', arch: 'arm64', node: process.version },
  checks,
};
const config = {
  schemaVersion: 7,
  operation: { mode: 'single-user' },
  evidence: { verify: { effectLevel: 'required' } },
  mergeGovernance: { gate: { effectLevel: 'required' } },
};
const init = { command: 'init', exit: 0, stack: 'node', changed: ['temrax.config.json'] };

function verification(red: boolean) {
  const outcome = red ? 'failed' : 'passed';
  const exit = red ? 1 : 0;
  const cases = { total: 1, passed: red ? 0 : 1, failed: red ? 1 : 0, skipped: 0 };
  const body = {
    command: 'verify',
    operation: 'run',
    exit,
    plan: { base: 'base', head: 'head' },
    outcome,
    verdict: outcome,
    mode: 'required',
    blocks: red,
    reason: red ? 'red_evidence' : null,
    green: red ? null : sha256,
    obligations: [{ outcome, cases }],
  };

  return body;
}
test('a warning, a wrong helper, a failed launcher or the wrong default setup stops the proof', () => {
  const npm = reading('installed');
  cleanInstall(npm);
  for (const change of [
    { status: 1 },
    { stdout: 'npm WARN old' },
    { stderr: 'npm warn deprecated' },
    { stderr: 'Warning: old' },
  ])
    assert.throws(() => cleanInstall({ ...npm, ...change }));
  const check = (body: object) => doctor(reading(body), 'arm64', sha256);
  check(health);
  for (const change of [
    { exit: 1 },
    { command: 'init' },
    { checks: checks.slice(1) },
    { checks: [checks[0], { ...checks[1], status: 'blocked' }] },
  ])
    assert.throws(() => check({ ...health, ...change }));
  assert.throws(() => doctor(reading(health), 'arm64', 'wrong'));
  initialized(reading(init), config, 7);
  assert.throws(() => initialized(reading(init), config, 10));
  assert.throws(() => initialized(reading({ ...init, changed: [] }), config, 7));
});

test('a blocked, stale, empty or green run cannot stand for the one failed case and vice versa', () => {
  for (const red of [false, true]) {
    const body = verification(red);
    const { exit, outcome } = body;
    const cases = body.obligations[0]!.cases;
    const check = (change: object, status = exit) =>
      verified(reading({ ...body, ...change }, status), 'base', 'head', red);
    check({});
    assert.throws(() => check({}, 1 - exit));
    for (const change of [
      { operation: 'plan' },
      { blocks: !red },
      { outcome: 'blocked' },
      { plan: { base: 'base', head: 'old' } },
      { reason: 'no_results' },
      { green: red ? sha256 : null },
      { obligations: [] },
      { obligations: [{ outcome, cases: { ...cases, skipped: 1 } }] },
    ])
      assert.throws(() => check(change));
  }
});

test('one offline project and one setup commit serve three different verify heads', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'first-day-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'sum');
  const results = {};
  let commits = 0;
  const versions = ['a + b', 'a - b', 'b + a'];
  const run = (cwd: string, args: string[]) => {
    if (args[0] === '--version') return { stdout: '1.6.4\n', status: 0, stderr: '' };
    if (args[0] === 'doctor')
      return reading({ ...health, host: { ...health.host, arch: process.arch } });
    assert.equal(cwd, project);
    if (args[0] === 'init') {
      assert.deepEqual(args, ['init', '--repository', project, '--json']);
      writeFileSync(join(cwd, 'temrax.config.json'), JSON.stringify(config));
      return reading(init);
    }
    assert.deepEqual(args, ['verify', 'run', '--repository', project, '--base', '2']);
    assert.equal(
      readFileSync(join(cwd, 'sum.mjs'), 'utf8'),
      'export const sum = (a, b) => ' + versions.shift() + ';\n',
    );
    const body = verification(commits === 4);
    return reading({ ...body, plan: { base: '2', head: String(commits) } }, body.exit);
  };
  firstDay(
    root,
    release(),
    run,
    results,
    () => {},
    (cwd, args) => {
      assert.equal(cwd, project);
      if (args.includes('commit')) commits++;
      return String(commits);
    },
  );
  assert.deepEqual(versions, []);
  assert.deepEqual(Object.keys(results), ['version', 'doctor', 'init', 'green', 'red', 'recovery']);
  assert.throws(() =>
    firstDay(
      root,
      release(),
      () => ({ stdout: '1.6.3\n', status: 0, stderr: '' }),
      {},
      () => {},
    ),
  );
  assert.throws(
    () =>
      firstDay(
        root,
        release(),
        () => ({ stdout: '1.6.4\n', status: 0, stderr: '', error: 'spawnSync ETIMEDOUT' }),
        {},
        () => {},
      ),
    /ETIMEDOUT/,
  );
});

const tree = ['child', 'grandchild', 'orphan', 'root'];
const timing = { earliest: 100, latest: 120, stopped: 90, read: 130 };
function observed(id: string, state: string, living: string[], runs: number): Observation {
  return { id, state, living, replacement: runs ? 'permitted' : 'refused', runs };
}

function column(baseline = false): Observation[] {
  return [
    observed('normal-end/after-exit', 'confirmed-end', [], 1),
    observed('child-grandchild/root-exited', 'running', ['child', 'grandchild'], 0),
    observed('child-grandchild/all-exited', 'confirmed-end', [], 1),
    observed(
      'orphan/orphan-alive',
      baseline ? 'confirmed-end' : 'running',
      ['daemon'],
      baseline ? 1 : 0,
    ),
    observed('orphan/orphan-exited', 'confirmed-end', [], 1),
    observed('pipe-writer/writer-alive', 'running', ['writer'], 0),
    observed('pipe-writer/writer-exited', 'confirmed-end', [], 1),
    observed('abort/requested', 'stop-requested', tree, 0),
    baseline
      ? observed('abort/survivor', 'stop-requested', ['orphan'], 0)
      : observed('abort/settled', 'confirmed-end', [], 1),
    { ...observed('timeout/deadline-passed', 'running', tree, 0), timing },
    baseline
      ? observed('timeout/settled', 'running', ['orphan'], 0)
      : observed('timeout/settled', 'confirmed-end', [], 1),
    observed('client-restart/recovered-running', 'running', ['child', 'family', 'grandchild'], 0),
    observed('client-restart/after-end', 'confirmed-end', [], 1),
    observed('keeper-loss/lost-alive', 'unconfirmed', ['orphan'], 0),
    observed(
      'keeper-loss/lost-gone',
      baseline ? 'unconfirmed' : 'crash-cleanup',
      [],
      baseline ? 0 : 1,
    ),
  ];
}
function good(): Evidence & { firstDay: Record<string, unknown> } {
  return {
    firstDay: Object.fromEntries(steps.map((step) => [step, 'passed'])),
    desktop: true,
    installed: true,
    firstLaunch: 'passed',
    observations: column(),
    errors: [],
    violations: [],
    leaks: [],
  };
}

test('the reference coalition passes 18 observations and the process group misses exactly three', () => {
  const pass = decide(good());
  assert.equal(pass.verdict, 'passed');
  assert.equal(pass.exit, 0);
  assert.equal(pass.rows.length, 19);
  assert.equal(pass.rows.filter((r) => r.result === 'passed').length, 18);
  assert.deepEqual(
    pass.rows.filter((r) => r.result === 'alternate').map((r) => r.id),
    ['abort/survivor'],
  );
  const bad = decide({ ...good(), observations: column(true) });
  assert.equal(bad.verdict, 'failed');
  assert.equal(bad.exit, 1);
  assert.deepEqual(bad.failed, ['orphan/orphan-alive', 'abort/survivor', 'timeout/settled']);
  assert.deepEqual(bad.violations, ['orphan/orphan-alive']);
});
test('only known states can count and every replacement must be witnessed in the right state', () => {
  for (const [state, value] of Object.entries({
    'confirmed-end': 'confirmed-end',
    'crash-cleanup': 'confirmed-end',
    unconfirmed: 'unconfirmed',
    running: 'not-ended',
    'stop-requested': 'not-ended',
    'launch-failed': 'invalid',
    reserved: 'invalid',
    other: 'invalid',
    '': 'invalid',
  }))
    assert.equal(outcome(state), value);
  function check(id: string, change: Partial<Observation>) {
    const observations = column().map((o) => (o.id === id ? { ...o, ...change } : o));
    const result = decide({ ...good(), observations });
    assert.equal(result.exit, 1, id);
    return result.failed;
  }
  for (const change of [
    { runs: 0 },
    { runs: 2 },
    { replacement: 'refused', runs: 0 },
    { state: 'unconfirmed' },
    { living: ['root'] },
  ] satisfies Partial<Observation>[])
    check('timeout/settled', change);
  check('timeout/settled', { state: 'unconfirmed', replacement: 'refused', runs: 0 });
  check('client-restart/recovered-running', { state: 'unconfirmed' });
  check('pipe-writer/writer-alive', { runs: 1 });
  check('pipe-writer/writer-alive', { living: [] });
  assert.deepEqual(check('abort/requested', { living: ['child', 'grandchild', 'root'] }), [
    'abort/requested',
  ]);
  assert.deepEqual(check('pipe-writer/writer-alive', { living: ['daemon'] }), [
    'pipe-writer/writer-alive',
  ]);
  assert.deepEqual(
    check('orphan/orphan-exited', {
      state: 'unconfirmed',
      living: ['daemon'],
      replacement: 'refused',
      runs: 0,
    }),
    ['orphan/orphan-exited'],
  );
  check('orphan/orphan-alive', { replacement: 'permitted', runs: 1 });
  check('orphan/orphan-alive', { replacement: undefined });
  check('orphan/orphan-alive', { state: 'confirmed-end', replacement: 'permitted', runs: 1 });
  check('orphan/orphan-exited', { state: 'unconfirmed' });
  check('timeout/deadline-passed', { timing: { ...timing, read: 119 } });
  check('timeout/deadline-passed', { timing: { ...timing, stopped: 101 } });
  assert.deepEqual(check('keeper-loss/lost-alive', { state: 'running' }), [
    'replacement/while-unconfirmed',
  ]);
  assert.deepEqual(check('child-grandchild/root-exited', { state: 'unconfirmed' }), [
    'replacement/while-not-ended',
  ]);
});

test('missing, repeated and conflicting observations cannot be overwritten', () => {
  const rows = column();
  for (const row of rows) {
    const rest = rows.filter((r) => r !== row);
    assert(compare(rest).missing.includes(row.id));
    assert.equal(decide({ ...good(), observations: rest }).exit, 1);
    assert.equal(
      decide({ ...good(), observations: [{ ...row, state: 'invalid' }, ...rows] }).exit,
      1,
    );
  }
  const survivor = observed('abort/survivor', 'unconfirmed', ['orphan'], 0);
  assert.equal(decide({ ...good(), observations: [survivor, ...rows] }).exit, 1);
  assert.equal(
    decide({ ...good(), observations: [survivor, ...rows.filter((r) => r.id !== 'abort/settled')] })
      .exit,
    0,
  );
});

test('host limitations, absent attributes and actual launch are separate from policy assessment', () => {
  assert.equal(quarantine({ status: 1, stdout: '' }), 'unavailable');
  assert.equal(quarantine({ status: 0, stdout: 'other: value' }), 'absent');
  assert.equal(
    quarantine({ status: 0, stdout: 'other: value\ncom.apple.quarantine: flag' }),
    'present',
  );
  const report = {
    ...initial('macos-26'),
    ...good(),
    assessment: { status: 0, stdout: 'accepted', stderr: '', error: undefined },
  };
  for (const step of steps) {
    const firstDay = { ...report.firstDay, [step]: undefined };
    assert.equal(record({ ...report, firstDay }).verdict, 'failed');
  }
  for (const status of [0, 3]) {
    const result = record({ ...report, assessment: { ...report.assessment, status } });
    assert.equal(result.verdict, 'passed');
    assert.equal(result.exit, 0);
  }
  for (const change of [
    { installed: false },
    { desktop: false },
    { firstLaunch: 'not attempted' },
    { firstLaunch: 'failed' },
    { observations: column().slice(1) },
    {
      observations: column().map((o) =>
        o.id === 'pipe-writer/writer-alive' ? { ...o, runs: 1 } : o,
      ),
    },
    { errors: ['stopped'] },
    { violations: ['false end'] },
    { leaks: ['daemon'] },
  ] satisfies Partial<Evidence>[]) {
    const result = record({ ...report, ...change });
    assert.equal(result.verdict, 'failed');
    assert.equal(result.exit, 1);
  }
});

test('only a successful setup with no GUI domain can attribute missing cases to the session', () => {
  const setup = initial('macos-15');
  const absent = record({ ...setup, installed: true });
  assert.equal(absent.verdict, 'desktop unavailable');
  assert.equal(absent.exit, 1);
  assert(absent.limitations.includes('No GUI domain for the runner account'));
  assert.deepEqual(absent.failed, []);
  assert.equal(absent.missing.length, 19);
  for (const change of [
    { installed: false },
    { errors: ['setup'] },
    { violations: ['end'] },
    { leaks: ['writer'] },
    { observations: column(true) },
  ]) {
    const failed = record({ ...setup, installed: true, ...change });
    assert.equal(failed.verdict, 'failed');
    assert.equal(failed.exit, 1);
  }
});

test('an unreadable attribute listing is missing even if both outputs are empty', () => {
  function snapshot(status: number) {
    const attributes = { status, stdout: '', stderr: '', error: undefined };
    return { sha256: 'same', attributes, quarantine: quarantine(attributes) };
  }
  const report = { ...initial('macos-26'), ...good() };
  for (const [before, after] of [
    [0, 0],
    [1, 1],
    [1, 0],
    [0, 1],
  ] as const) {
    const r = record({ ...report, before: snapshot(before), after: snapshot(after) });
    assert.equal(r.missingFacts.includes('attributes before'), before !== 0);
    assert.equal(r.missingFacts.includes('attributes after'), after !== 0);
    assert.equal(r.errors.includes('Installed keeper or its attributes changed'), before !== after);
    if (before !== after) assert.equal(r.verdict, 'failed');
  }
});

test('setup exceptions and failed measurements keep the final upload and working evidence', async (t) => {
  for (const early of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), 'product-test-'));
    t.after(() => rmSync(dir, { force: true, recursive: true }));
    const file = join(dir, 'product.json');
    let witness = '';
    const result = await run('macos-26', file, async (report, _checkout, root, flush) => {
      t.after(() => rmSync(root, { recursive: true, force: true }));
      witness = join(root, 'evidence');
      writeFileSync(witness, 'retained');
      report.os = '26';
      flush();
      if (early) throw new Error('setup');
      Object.assign(report, good(), { observations: column().slice(1), errors: ['case'] });
    });
    assert.equal(result.exit, 1);
    assert.equal(readFileSync(witness, 'utf8'), 'retained');
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(saved.verdict, 'failed');
    assert.equal(saved.os, '26');
    assert.deepEqual(saved.errors, early ? ['Error: setup'] : ['case']);
    assert(saved.missing.includes('normal-end/after-exit'));
    assert.equal(saved.rows.length, 19);
    assert.equal(
      saved.rows.filter((r: { result: string }) => r.result === 'passed').length,
      early ? 0 : 16,
    );
    assert.equal(saved.exit, 1);
  }
});
