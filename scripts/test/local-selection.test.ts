import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import {
  checkGrafts,
  checkPaths,
  checkoutArguments,
  childEnvironment,
  committedTree,
  createScratchFolder,
  gitArguments,
  localPlan,
  removeScratchFolder,
  runSelection,
  testArguments,
  testPassed,
  trackedFiles,
} from '../ci/local-selection.ts';

const guard = 'scripts/test/ci-select.test.ts';
const settings = 'scripts/test/self-hosting.test.ts';
const helper = 'packages/core/test/evidence-seams.test.ts';
const launcher = 'scripts/test/pinned-review.test.ts';
const reader = 'packages/core/test/observation.test.ts';
const wholeFile = 'packages/router/test/own-view.test.ts';
const config = 'temrax.config.json';
const runner = 'scripts/test/ci-runner.test.ts';

function planFor(changes: string[], extra: Record<string, string> = {}) {
  const contents: Record<string, string> = {
    [guard]: '',
    [settings]: "read('temrax.config.json')",
    [reader]: "read('../../../temrax.config.json')",
    [helper]: "read('../../../temrax.config.json')",
    [launcher]: "read('temrax.config.json')",
    [wholeFile]: '',
    [config]: '{}',
    'test/support-modules.test.mjs': '',
    'test/workspace-inputs.test.mjs': '',
    ...extra,
  };
  return localPlan(changes, { files: Object.keys(contents), read: (file) => contents[file]! });
}

for (const name of ['queue-gate-v5-workflow', 'config-version-guard', 'observation-trigger']) {
  test(`a new ${name} that lists a folder runs the selector guard locally`, () => {
    const file = `scripts/test/${name}.test.ts`;
    // A listing in the invented file only. This test does not enumerate the repository.
    const listing = ['readdirSync', '(folder)'].join('');
    const plan = planFor([file], { [file]: listing });
    assert.ok(plan.run.includes(guard));
    assert.ok(!plan.run.includes(settings), 'a concrete selection does not add both guards');
    assert.ok(plan.left.some((row) => row.file === wholeFile));
  });
}

test('the changed input determines the readers, including a new relative reference', () => {
  const other = 'scripts/fixtures/other.json';
  const example = 'packages/core/test/execution.test.ts';
  const tree = { [other]: '{}', [example]: `read('../../../${other}')` };
  assert.deepEqual(planFor([config], tree).run, [reader, settings]);
  assert.deepEqual(planFor([other], tree).run, [example]);
  assert.deepEqual(planFor([other], { ...tree, [example]: '' }).run, []);
});

test('a failed reader does not hide the next result, and no helper or launcher starts', () => {
  const plan = planFor([config]);
  const ran: string[] = [];
  const lines: string[] = [];
  const failed = runSelection(
    plan,
    (file) => {
      ran.push(file);
      return file !== reader;
    },
    (line) => lines.push(line),
  );
  assert.equal(failed, 1);
  assert.deepEqual(ran, [reader, settings]);
  for (const file of [helper, launcher]) {
    assert.ok(lines.some((line) => line.startsWith(`left to CI: ${file} (`)));
  }
  assert.ok(lines.some((line) => line.startsWith(`failed: ${reader}`) && line.endsWith(' s)')));
  assert.ok(lines.some((line) => line.startsWith(`passed: ${settings}`) && line.endsWith(' s)')));
  assert.equal(
    runSelection(
      plan,
      () => true,
      () => {},
    ),
    0,
  );
});

test('a change to the planner alone runs the unchanged runner and all other listed tests', () => {
  const planner = 'scripts/ci/plan.ts';
  const plan = planFor([planner], { [planner]: '', [runner]: '' });
  assert.deepEqual([...plan.run].sort(), [reader, runner, guard, settings]);
});

test('the whole suite leaves a newly renamed unlisted test to CI and drops its old name', () => {
  const old = 'packages/core/test/old.test.ts';
  const renamed = 'packages/core/test/renamed.test.ts';
  const plan = planFor([old, renamed, helper], { [renamed]: '' });
  assert.deepEqual([...plan.run].sort(), [reader, guard, settings]);
  assert.deepEqual(plan.left.map(({ file }) => file).sort(), [
    helper,
    renamed,
    wholeFile,
    launcher,
    'test/support-modules.test.mjs',
    'test/workspace-inputs.test.mjs',
  ]);
  assert.ok(!plan.run.includes(old));
});

test('a private path stops the scan before any candidate is read', () => {
  for (const name of [
    '.env',
    '.ENV.example',
    'keys.env',
    'private.pem',
    'x.p12',
    'x.P12',
    '.local/file',
  ]) {
    assert.throws(() => checkPaths([`scripts/test/${name}`]), /private path/);
  }
  checkPaths([
    'scripts/test/ordinary.test.ts',
    'packages/cli/src/keys.ts',
    'scripts/test/x.p12.txt',
  ]);
});

test('Git disables the filesystem monitor, replacement objects and optional locks', () => {
  for (const command of [checkoutArguments('a'.repeat(40)).status, ['cat-file', '--batch']])
    assert.deepEqual(gitArguments(command), [
      '-c',
      'core.fsmonitor=false',
      '--no-replace-objects',
      '--no-optional-locks',
      ...command,
    ]);
});

test('the clean check includes untracked files even when status settings hide them', () => {
  assert.deepEqual(checkoutArguments('a'.repeat(40)).status, [
    'status',
    '--porcelain',
    '-z',
    '--untracked-files=all',
  ]);
});

test('Git resolves the grafts path for the worktree and only its absence permits selection', () => {
  assert.deepEqual(checkoutArguments('a'.repeat(40)).graftsPath, [
    'rev-parse',
    '--git-path',
    'info/grafts',
  ]);
  assert.throws(() => checkGrafts(true), /grafts/);
  assert.doesNotThrow(() => checkGrafts(false));
});

test('the diff starts at the merge base with the remote main ref and names both sides of a rename', () => {
  const head = 'a'.repeat(40);
  const args = checkoutArguments(head);
  assert.deepEqual(args.mergeBase, ['merge-base', 'refs/remotes/origin/main', head]);
  for (const base of ['b'.repeat(40), 'c'.repeat(40)])
    assert.deepEqual(args.changesFrom(base), [
      'diff',
      '--no-renames',
      '--name-only',
      '-z',
      base,
      head,
      '--',
    ]);
});

test('the index includes flags and modes, preserving whitespace in regular and executable paths', () => {
  // Build the command name in parts so the tree guard sees no repository listing in this test.
  assert.deepEqual(checkoutArguments('a'.repeat(40)).tracked, [
    ['ls', 'files'].join('-'),
    '-v',
    '--stage',
    '-z',
  ]);
  const id = 'd'.repeat(40);
  const paths = `H 100644 ${id} 0\tfirst file\0H 100755 ${id} 0\tsecond\tfile\n\0`;
  assert.deepEqual(trackedFiles(paths), [
    { id, path: 'first file' },
    { id, path: 'second\tfile\n' },
  ]);
  assert.deepEqual(trackedFiles(''), []);
});

test('a single assume-unchanged or skip-worktree entry refuses the entire tree', () => {
  const entry = `100644 ${'d'.repeat(40)} 0\t`;
  const first = `H ${entry}first\0`;
  const files = (tag: string) => first + `${tag} ${entry}second\0`;
  assert.deepEqual(
    trackedFiles(files('H')).map(({ path }) => path),
    ['first', 'second'],
  );
  for (const tag of ['h', 'S', 's', 'm'])
    assert.throws(() => trackedFiles(files(tag)), /assume-unchanged or skip-worktree/, tag);
});

test('links, submodules, unresolved stages and incomplete index entries are refused', () => {
  const id = 'e'.repeat(40);
  for (const record of [`H 120000 ${id} 0`, `H 160000 ${id} 0`, `M 100644 ${id} 2`])
    assert.throws(() => trackedFiles(`${record}\tfile\0`), /regular tracked files/);
  assert.throws(() => trackedFiles(`H 100644 ${id} 0\tfile`), /incomplete index entry/);
});

test('the batch counts bytes across embedded line feeds, multibyte text and empty blobs', () => {
  const first = 'a'.repeat(40);
  const second = 'b'.repeat(40);
  const entries = trackedFiles(`H 100644 ${first} 0\tone\0H 100644 ${second} 0\ttwo\0`);
  const batch = Buffer.from(`${first} blob 5\né\n\0z\n${second} blob 0\n\n`);
  const tree = committedTree(entries, batch);
  assert.deepEqual(tree.files, ['one', 'two']);
  assert.equal(tree.read('one'), 'é\n\0z');
  assert.equal(tree.read('two'), '');
  assert.throws(() => tree.read('absent'), /absent/);
});

test('only the committed reader text changes selection for the same worktree paths', () => {
  const named = 'a'.repeat(40);
  const empty = 'b'.repeat(40);
  const text = "read('../../../temrax.config.json')";
  const reference = `${named} blob ${Buffer.byteLength(text)}\n${text}\n`;
  const blank = `${empty} blob 0\n\n`;
  const run = (id: string, record: string) => {
    const tree = committedTree(
      [
        { path: reader, id },
        { path: wholeFile, id: empty },
        { path: 'test/workspace-inputs.test.mjs', id: empty },
        { path: config, id: empty },
      ],
      Buffer.from(record + blank + blank + blank),
    );
    return localPlan([config], tree).run;
  };
  assert.deepEqual(run(named, reference), [reader]);
  assert.deepEqual(run(empty, blank), []);
});

test('the complete batch is required before selection, even for a file no test reads', () => {
  const id = 'd'.repeat(64);
  const entries = [{ id, path: 'unused' }];
  const parse = (batch: string) => committedTree(entries, Buffer.from(batch));
  const valid = `${id} blob 3\nabc\n`;
  assert.equal(parse(valid).read('unused'), 'abc');
  assert.throws(() => parse(`${id} missing\n`), /missing tracked blob/);
  assert.throws(() => parse(''), /incomplete blob header/);
  assert.throws(() => parse(`${id} blob 3`), /incomplete blob header/);
  assert.throws(() => parse(`${id} blob 3\na\n`), /incomplete blob content/);
  assert.throws(() => parse(valid.slice(0, -1)), /incomplete blob content/);
  assert.throws(() => parse(`${id} blob 2\nabc\n`), /incomplete blob content/);
  assert.throws(() => parse(valid.replace('blob', 'tree')), /unexpected blob header/);
  assert.throws(() => parse(valid.replace(id, 'e'.repeat(64))), /unexpected blob header/);
  assert.throws(() => parse(valid + valid), /unexpected data/);
});

test('scratch space is created directly in the session temporary directory', (t) => {
  const folder = createScratchFolder();
  t.after(() => removeScratchFolder(folder));
  assert.equal(dirname(resolve(folder)), resolve(tmpdir()));
});

test('scratch cleanup requests retries and reports the folder if removal still fails', (t) => {
  const busy = new Error('busy');
  const remove = t.mock.fn(() => {
    throw busy;
  });
  assert.throws(() => removeScratchFolder('leftover', remove), {
    message: /could not remove scratch folder leftover/,
    cause: busy,
  });
  assert.deepEqual(remove.mock.calls[0]?.arguments, [
    'leftover',
    { recursive: true, force: true, maxRetries: 5, retryDelay: 200 },
  ]);
});

test('in-process tests can read the worktree and scratch folder and write only in scratch', () => {
  for (const file of [reader, settings]) {
    assert.deepEqual(testArguments(file, 'tree', 'scratch'), [
      '--permission',
      '--allow-fs-read=tree',
      '--allow-fs-read=scratch',
      '--allow-fs-write=scratch',
      '--test',
      '--test-isolation=none',
      file,
    ]);
  }
});

test('only the selector and runner get unrestricted arguments, unlisted files get none', () => {
  for (const file of [guard, runner])
    assert.deepEqual(testArguments(file, 'tree', 'scratch'), [
      '--test',
      '--test-isolation=none',
      file,
    ]);
  assert.throws(() => testArguments(launcher, 'tree', 'scratch'), /allowlist/);
});

test('children inherit only the search path and system root and get fresh temporary paths', () => {
  const source = {
    PATH: 'tools',
    SystemRoot: 'system',
    TEMP: 'old',
    TMP: 'old',
    TMPDIR: 'old',
    CI_TOKEN: 'omit',
    NODE_OPTIONS: 'omit',
  };
  const env = childEnvironment(source, 'scratch');
  const expected = {
    PATH: 'tools',
    SystemRoot: 'system',
    TEMP: 'scratch',
    TMP: 'scratch',
    TMPDIR: 'scratch',
  };
  // If the ambient environment leaks, fail before printing any of its values.
  assert.equal(Object.keys(env).length, Object.keys(expected).length);
  assert.deepEqual(env, expected);
});

test('a timeout, signal or error fails the file even with a zero exit status', () => {
  const timeout = Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' });
  assert.equal(testPassed({ status: 0, signal: null }), true);
  assert.equal(testPassed({ status: 1, signal: null }), false);
  assert.equal(testPassed({ status: null, signal: null }), false);
  assert.equal(testPassed({ status: null, signal: 'SIGKILL', error: timeout }), false);
  assert.equal(testPassed({ status: 0, signal: null, error: timeout }), false);
  assert.equal(testPassed({ status: null, signal: 'SIGTERM' }), false);
  assert.equal(testPassed({ status: 0, signal: 'SIGTERM' }), false);
  assert.equal(testPassed({ status: null, signal: null, error: new Error('spawn failed') }), false);
});
