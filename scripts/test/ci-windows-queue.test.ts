import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
  assert.deepEqual(requiredWindows([source, other], tree), full);
  assert.equal(partitionProblem('windows', [expected], expected, 'merge_group'), undefined);
  for (const omitted of [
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
    'packages/unit/test/support.ts',
    'packages/unit/src/windows.ts',
    'packages/unit/src/deleted.ts',
    'scripts/ci/plan.ts',
  ]) {
    assert.equal(requiredWindows([source, path], tree), undefined, path);
  }
  assert.equal(requiredWindows([source], { ...tree, files: tree.files.slice(1) }), undefined);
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
  const mapped = await groupPlan();
  assert.deepEqual(
    mapped.windowsParts?.flat().sort(),
    full.filter((f) => f !== other),
  );
  assert.equal(mapped.jobs['windows-proof'], true);
  assert.equal(mapped.linuxParts, null);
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
    const before = commit();
    writeFileSync(join(cwd, source), 'export const choice=true;\n');
    const after = commit();
    const eventPath = join(cwd, 'event.json');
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
    const expected = full.filter((file) => file !== other);
    const valid = run(after, expected);
    assert.equal(valid.status, 0, valid.stderr);
    assert.deepEqual(valid.stdout.trim().split(/\r?\n/), expected);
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
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
