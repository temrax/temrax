// The two columns in docs/delivery/macos-process-proof.md are the independent
// control. No prototype or product job, clock or network is needed to grade them.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { installation, validate } from '../macos-product/installation.ts';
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
  assert.equal(workflow.split('on:\n')[1]?.split('\n\n')[0], '  workflow_dispatch:');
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
    const body = readFileSync(url, 'utf8');
    for (const [, path] of body.matchAll(/(?:from\s+|import\s*(?:\(\s*)?)['"]([^'"]+)['"]/g)) {
      if (path!.startsWith('node:')) continue;
      assert(path!.startsWith('.'), path);
      const next = new URL(path!, url);
      assert.match(
        next.pathname,
        /\/scripts\/(macos-product\/(measure|cases|installation|oracle)|macos-proof\/(facts|process-table|fixture))\.ts$/,
      );
      follow(next);
    }
  }
  for (const path of ['../macos-product/measure.ts', '../macos-proof/fixture.ts'])
    follow(new URL(path, import.meta.url));
  assert.equal(visited.size, 7);
  const calls = text('../macos-product/cases.ts');
  for (const method of ['start', 'recover', 'inspect', 'cancel', 'reap'])
    assert(calls.includes('jobs.' + method + '('));
  assert.match(calls, /await import\(install\.posix\)/);
  assert.match(text('../macos-product/installation.ts'), /resolve\('@temrax\/supervisor\/posix'\)/);
});

test('accept the official trio only at canonical entries outside the checkout', () => {
  const root = resolve('installation');
  const repo = resolve('checkout');
  const packages = ['temrax', '@temrax/supervisor', '@temrax/keeper-darwin-arm64'].map(
    (name, i) => ({
      name,
      version: '0.10.0',
      resolved:
        'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-0.10.0.tgz',
      entry: join(
        root,
        'node_modules',
        name,
        ['dist/src/main.js', 'dist/src/posix/index.js', 'dist/keeper'][i]!,
      ),
    }),
  );
  const run = (items = packages) => validate(root, repo, 'arm64', items);
  run();
  const inside = join(repo, 'install');
  assert.throws(() => validate(inside, repo, 'arm64', packages), {
    message: 'checkout-based installation at ' + inside,
  });
  assert.throws(() => run(packages.slice(0, 2)), {
    message: 'missing @temrax/keeper-darwin-arm64',
  });
  assert.throws(() => validate(root, repo, 'x64', packages), {
    message: 'mismatched @temrax/keeper-darwin-x64',
  });
  for (const p of packages) {
    const change = (v: Partial<typeof p>) =>
      run(packages.map((item) => (item === p ? { ...p, ...v } : item)));
    assert.throws(() => change({ version: '0.9.0' }), { message: 'mismatched ' + p.name });
    const redirected = { message: 'checkout-based, non-registry or redirected ' + p.name };
    assert.throws(() => change({ entry: join(repo, 'dist', 'entry') }), redirected);
    for (const resolved of [
      'file:../pkg',
      'link:../pkg',
      'https://registry.npmjs.org/x.tgz',
      'http://127.0.0.1/a.tgz',
    ])
      assert.throws(() => change({ resolved }), redirected);
  }
});

test('read the installed manifests and reject a linked package even with matching lock versions', (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'product-install-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const lock: Record<string, { version: string; resolved: string; link?: boolean }> = {};
  const version = '0.10.0';
  for (const [name, entry] of [
    ['temrax', 'src/main.js'],
    ['@temrax/supervisor', 'src/posix/index.js'],
    ['@temrax/keeper-darwin-arm64', 'keeper'],
  ] as const) {
    const dir = join(root, 'node_modules', name);
    const supervisor = name === '@temrax/supervisor';
    mkdirSync(join(dir, 'dist', 'src', 'posix'), { recursive: true });
    writeFileSync(join(dir, 'dist', entry), '');
    if (supervisor) writeFileSync(join(dir, 'dist/src/host.js'), '');
    const exports = supervisor
      ? { './posix': './dist/src/posix/index.js', './host': './dist/src/host.js' }
      : undefined;
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version, exports }));
    lock['node_modules/' + name] = {
      version,
      resolved:
        'https://registry.npmjs.org/' + name + '/-/' + name.split('/').at(-1) + '-0.10.0.tgz',
    };
  }
  const read = () => {
    writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages: lock }));
    return installation(root, join(root, 'checkout'), 'arm64');
  };
  assert.equal(read().packages.length, 3);
  for (const [key, item] of Object.entries(lock)) {
    item.link = true;
    assert.throws(read, {
      message: 'checkout-based or redirected ' + key.slice('node_modules/'.length),
    });
    delete item.link;
  }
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
function good(): Evidence {
  return {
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
