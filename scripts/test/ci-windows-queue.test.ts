import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { plan, type PlanSources } from '../ci/plan.ts';
import { partitionProblem } from '../ci/test-parts.ts';
import { WINDOWS_REGRESSIONS } from '../ci/windows-regressions.ts';
import { requiredWindows } from '../ci/windows-queue.ts';

const sha = 'a'.repeat(40);
const base = 'b'.repeat(40);
const source = 'packages/unit/src/choice.ts';
const direct = 'packages/unit/test/choice.test.ts';
const other = 'packages/unit/test/other.test.ts';
const files: Record<string, string> = {
  [source]: '',
  'packages/unit/src/second.ts': "import './choice.ts';",
  'packages/unit/src/third.ts': "import './second.ts';",
  'packages/unit/test/support.ts': "import '../src/third.ts';",
  [direct]: "import './support.ts';",
  [other]: '',
  'packages/unit/src/unmapped.ts': '',
  'packages/unit/test/unmapped.ts': '',
  'packages/unit/src/windows.ts': '',
  'scripts/ci/plan.ts': '',
};
const tree = {
  files: [...WINDOWS_REGRESSIONS, ...Object.keys(files)],
  read: (file: string) => files[file] ?? '',
};
const group = { merge_group: { base_sha: base, head_sha: sha, base_ref: 'refs/heads/main' } };
const full = [...WINDOWS_REGRESSIONS, direct, other].sort();

test('a mapped group keeps the regression witnesses and readers beyond two imports', () => {
  const expected = [...WINDOWS_REGRESSIONS, direct].sort();
  const selected = requiredWindows([source], tree);
  assert.deepEqual(selected, expected);
  assert.deepEqual(requiredWindows(['packages/unit/test/support.ts'], tree), expected);
  assert.deepEqual(requiredWindows([source, other], tree), full);
  assert.equal(partitionProblem('windows', [expected], expected, 'merge_group'), undefined);
  for (const omitted of [
    'packages/cli/test/command-paths-selection.test.ts',
    'packages/router/test/work-tree-instruction-delete.test.ts',
    'packages/router/test/work-tree-instruction-index.test.ts',
    'packages/cli/test/review-github.test.ts',
    'packages/cli/test/review-github-selection.test.ts',
    'packages/verify/test/v175-links-lfs-longpaths.test.ts',
    direct,
  ]) {
    assert.ok(expected.includes(omitted));
    assert.match(
      partitionProblem(
        'windows',
        [expected.filter((file) => file !== omitted)],
        expected,
        'merge_group',
      )!,
      /in no part/,
    );
  }
  for (const path of [
    'packages/unit/src/unmapped.ts',
    'packages/unit/test/unmapped.ts',
    'packages/unit/src/windows.ts',
    'packages/unit/src/deleted.ts',
    'scripts/ci/plan.ts',
  ]) {
    assert.equal(requiredWindows([source, path], tree), undefined, path);
  }
  assert.equal(requiredWindows([source], { ...tree, files: tree.files.slice(1) }), undefined);
});

test('a page keeps its package readers alongside a mapped change', () => {
  const log = 'CHANGELOG.md';
  const guide = 'docs/guide.md';
  const pages = {
    files: [...tree.files, log, guide, 'docs/history.md'],
    read: (file: string) =>
      file === other ? "read('CHANGELOG.md'); read('../../../docs/guide.md')" : tree.read(file),
  };
  assert.deepEqual(requiredWindows([source, log], pages), full);
  assert.deepEqual(requiredWindows([source, guide], pages), full);
  assert.deepEqual(
    requiredWindows([source, 'docs/history.md'], pages),
    full.filter((file) => file !== other),
  );
});

test('a quoted page name stays whole in a relative path and a list of path parts', () => {
  const page = 'docs/quick start.md';
  const pages = {
    files: [...tree.files, page],
    read: (file: string) =>
      file === direct
        ? "readFileSync('docs/quick start.md', 'utf8')"
        : file === other
          ? "readFileSync(join(root, 'docs', 'quick start.md'))"
          : tree.read(file),
  };
  assert.deepEqual(requiredWindows([page], pages), full);
});

test('an exact fixture reader does not replace a reader of its folder', () => {
  const fixture = 'packages/unit/test/fixtures/demo.txt';
  const data = {
    files: [...tree.files, fixture],
    read: (file: string) =>
      file === direct
        ? "new URL('./fixtures/demo.txt', import.meta.url)"
        : file === other
          ? "const name = 'demo.txt'; new URL('./fixtures/' + name, import.meta.url)"
          : tree.read(file),
  };
  assert.deepEqual(requiredWindows([fixture], data), full);
});

test('a deleted module retains its readers from the base or needs the full suite', () => {
  const old = 'packages/unit/src/old.ts';
  const previous = () => ({
    files: [...tree.files, old],
    read: (file: string) => (file === other ? "import '../src/old.ts'" : tree.read(file)),
  });
  assert.deepEqual(requiredWindows([old], tree, previous), [...WINDOWS_REGRESSIONS, other].sort());
  assert.equal(
    requiredWindows([old], tree, () => tree),
    undefined,
  );
  assert.equal(
    requiredWindows([old], tree, () => {
      throw new Error('missing base');
    }),
    undefined,
  );
});

test('an added module needs a reader even when the change also adds a test', () => {
  const module = 'packages/unit/src/new.ts';
  const added = 'packages/unit/test/new.test.ts';
  const fresh = { files: [...tree.files, module, added], read: tree.read };
  assert.equal(requiredWindows([added, module], fresh), undefined);
  assert.deepEqual(
    requiredWindows([added, module], {
      ...fresh,
      read: (file) => (file === source ? "import './new.ts'" : tree.read(file)),
    }),
    [...WINDOWS_REGRESSIONS, added, direct].sort(),
  );
});

test('only the verified, mapped group with fresh full evidence can use the smaller set', async () => {
  const sources: PlanSources = {
    rulesOfMain: async () => [],
    pullRequest: async () => ({}),
    changedPaths: async () => [source],
    tree: () => tree,
    baseConfiguration: () =>
      JSON.stringify({
        schemaVersion: 9,
        operation: { mode: 'single-user' },
        evidence: { stack: { checks: ['typecheck', 'format'] } },
        delivery: {
          stages: [
            { component: 'queue-gate', stage: 'required' },
            { component: 'verify', stage: 'required' },
          ],
        },
      }),
    allowMappedWindows: async () => true,
  };
  const groupPlan = (extra: Partial<PlanSources> = {}) =>
    plan({ sha, eventName: 'merge_group', event: group }, { ...sources, ...extra });
  const guide = 'docs/quick start.md';
  const pagePlan = (contents: string) =>
    groupPlan({
      changedPaths: async () => [guide],
      tree: () => ({
        files: [...tree.files, guide],
        read: (file) => (file === other ? contents : tree.read(file)),
      }),
    });
  assert.equal((await pagePlan('')).windowsParts, null);
  assert.deepEqual(
    (await pagePlan("read('docs/quick start.md')")).windowsParts?.flat().sort(),
    [...WINDOWS_REGRESSIONS, other].sort(),
  );
  const mapped = await groupPlan();
  assert.deepEqual(
    mapped.windowsParts?.flat().sort(),
    full.filter((f) => f !== other),
  );
  assert.equal(mapped.jobs['windows-proof'], true);
  assert.equal(mapped.linuxParts, null);
  // Only the requested 48 changes the split of a mapped group. The files and jobs stay the same.
  const mappedWithOpt = await plan(
    { sha, eventName: 'merge_group', event: group, fullWindowsParts: '48' },
    sources,
  );
  const selected = [...WINDOWS_REGRESSIONS, direct].sort();
  assert.equal(mappedWithOpt.windowsParts?.length, 48);
  assert.deepEqual(mappedWithOpt.windowsParts?.flat().sort(), selected);
  assert.equal(
    partitionProblem('windows', mappedWithOpt.windowsParts, selected, 'merge_group'),
    undefined,
  );
  assert.deepEqual({ ...mappedWithOpt, windowsParts: mapped.windowsParts }, mapped);
  for (const value of ['47', '49', '61', ' 48', 'x']) {
    const unchanged = await plan(
      { sha, eventName: 'merge_group', event: group, fullWindowsParts: value },
      sources,
    );
    assert.deepEqual(unchanged, mapped, value);
  }
  const fullWithOpt = await plan(
    { sha, eventName: 'merge_group', event: group, fullWindowsParts: '48' },
    { ...sources, allowMappedWindows: async () => false },
  );
  assert.equal(fullWithOpt.windowsParts?.length, Math.min(48, full.length));
  assert.deepEqual(fullWithOpt.windowsParts?.flat().sort(), full);
  for (const result of [
    await groupPlan({ allowMappedWindows: async () => false }),
    await groupPlan({ changedPaths: async () => [source, 'scripts/ci/plan.ts'] }),
    await groupPlan({ changedPaths: async () => undefined }),
    await groupPlan({
      baseConfiguration: () => JSON.stringify({ schemaVersion: 9, delivery: { stages: [] } }),
    }),
    await plan({ sha, eventName: 'schedule', event: {} }, sources),
    await plan({ sha, eventName: 'workflow_dispatch', ref: 'refs/heads/main', event: {} }, sources),
  ]) {
    assert.deepEqual(result.windowsParts?.flat().sort(), full);
    assert.equal(result.jobs['windows-proof'], true);
  }
});

test('the Windows runner rebuilds the required set from a real group diff before printing a part', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'queue-files-'));
  try {
    const git = (...args: string[]) =>
      execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    const commit = () => {
      git('add', '.');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'test');
      return git('rev-parse', 'HEAD');
    };
    git('init', '-q', '-b', 'main');
    for (const path of tree.files) {
      const file = join(cwd, path);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, tree.read(path));
    }
    writeFileSync(join(cwd, 'packages/unit/test/spare.test.ts'), '');
    const removed = 'packages/unit/src/old.ts';
    writeFileSync(join(cwd, removed), '');
    writeFileSync(join(cwd, other), "import '../src/old.ts';");
    const before = commit();
    writeFileSync(join(cwd, source), 'export const choice=true;\n');
    const after = commit();
    const eventPath = join(cwd, '.git', 'event.json');
    const run = (head: string, selected: string[], proof = head) => {
      writeFileSync(
        eventPath,
        JSON.stringify({
          merge_group: { base_sha: before, head_sha: head, base_ref: 'refs/heads/main' },
        }),
      );
      return spawnSync(
        process.execPath,
        [join(import.meta.dirname, '../ci/windows-parts.ts'), 'part', '1'],
        {
          cwd,
          encoding: 'utf8',
          env: {
            ...process.env,
            GITHUB_EVENT_PATH: eventPath,
            GITHUB_EVENT_NAME: 'merge_group',
            GITHUB_SHA: head,
            WINDOWS_GROUP: proof,
            WINDOWS_PARTS: JSON.stringify([selected]),
          },
        },
      );
    };
    const accepts = (head: string, selected: string[]) => {
      const result = run(head, selected);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(result.stdout.trim().split(/\r?\n/), selected);
    };
    const expected = full.filter((file) => file !== other);
    accepts(after, expected);
    assert.match(
      run(
        after,
        expected.filter((file) => file !== direct),
      ).stderr,
      /in no part/,
    );
    assert.match(
      run(
        after,
        expected.filter((file) => file !== WINDOWS_REGRESSIONS[0]),
      ).stderr,
      /in no part/,
    );
    assert.match(run(after, expected, before).stderr, /in no part/);
    writeFileSync(join(cwd, 'packages/unit/test/new.test.ts'), '');
    const added = commit();
    assert.match(run(added, expected).stderr, /in no part/);
    const withAdded = [...expected, 'packages/unit/test/new.test.ts'].sort();
    accepts(added, withAdded);
    writeFileSync(join(cwd, 'packages/unit/src/unread.ts'), '');
    const unread = commit();
    assert.match(run(unread, withAdded).stderr, /in no part/);
    writeFileSync(join(cwd, source), "import './unread.ts';");
    const imported = commit();
    accepts(imported, withAdded);
    renameSync(join(cwd, removed), join(cwd, 'packages/unit/src/moved.ts'));
    writeFileSync(join(cwd, source), "import './unread.ts'; import './moved.ts';");
    const moved = commit();
    assert.match(run(moved, withAdded).stderr, /in no part/);
    accepts(moved, [...withAdded, other].sort());
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
