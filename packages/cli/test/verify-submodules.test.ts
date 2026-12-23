// V1.75 Point 4: Submodules (`160000` gitlinks) must be refused early by `verify plan` and
// `verify run` with `unsupported_submodule`, naming all submodule folders and guidance (never
// masked as `unbound_plan`), while preserving config-first precedence.
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
import { command, commitAll, configuration, makeRepository } from './support/test-command.ts';
import { gitPath, makeHost } from './support/world.ts';

function makeProject(t: TestContext) {
  const { root, host: baseHost, lines } = makeHost(t);
  const host = {
    ...baseHost,
    execution: (slot: string) =>
      basename(slot) === 'adapter' ? adapter : baseHost.execution(slot),
  };
  const folder = makeRepository(root, {
    'temrax.config.json': JSON.stringify(configuration([command()])),
  });
  const base = git(folder, ['rev-parse', 'HEAD']);
  return { folder, host, lines, base };
}

function addGitlink(folder: string, targetCommit: string, subPath: string, message: string) {
  git(folder, ['update-index', '--add', '--cacheinfo', `160000,${targetCommit},${subPath}`]);
  mkdirSync(join(folder, ...subPath.split('/')), { recursive: true });
  git(folder, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', message]);
}

test('verify plan and verify run refuse submodules early with folders and hint (not unbound_plan)', async (t) => {
  const { folder, host, lines, base } = makeProject(t);
  // S1/S2: unsorted gitlinks including nested and space-containing paths without .gitmodules.
  addGitlink(folder, base, 'gamma-sub', 'Add gamma submodule');
  addGitlink(folder, base, 'alpha sub', 'Add space submodule');
  addGitlink(folder, base, 'beta/nested/sub', 'Add nested submodule');
  commitAll(folder, { 'src/app.js': 'export const x = 1;\n' });

  for (const op of ['plan', 'run'] as const) {
    const exit = await run(
      ['verify', op, '--repository', folder, '--base', base, '--git', gitPath()],
      host,
    );
    assert.equal(exit, EXIT.domainBlocked, op);
    const answer = JSON.parse(lines.at(-1)!) as {
      outcome: string;
      stage: string;
      reason: string;
      detail: { submodules: string[]; hint: string };
    };
    assert.equal(answer.outcome, 'blocked', op);
    assert.equal(answer.stage, 'plan', op);
    assert.equal(answer.reason, 'unsupported_submodule', op);
    assert.deepEqual(answer.detail.submodules, ['alpha sub', 'beta/nested/sub', 'gamma-sub'], op);
    assert.equal(typeof answer.detail.hint, 'string', op);
    assert.ok(answer.detail.hint.length > 0, op);
  }

  // S3: unsafe_git_configuration (e.g. core.pager) still takes precedence over unsupported_submodule.
  git(folder, ['config', 'core.pager', 'cat']);
  const cfgExit = await run(
    ['verify', 'plan', '--repository', folder, '--base', base, '--git', gitPath()],
    host,
  );
  assert.equal(cfgExit, EXIT.domainBlocked);
  const cfgAnswer = JSON.parse(lines.at(-1)!) as { reason: string; detail: { keys: string[] } };
  assert.equal(cfgAnswer.reason, 'unsafe_git_configuration');
  assert.deepEqual(cfgAnswer.detail.keys, ['core.pager']);
});

test('verify plan refuses a gitlink when .gitmodules is also present (S2)', async (t) => {
  const { folder, host, lines, base } = makeProject(t);
  commitAll(folder, {
    '.gitmodules':
      '[submodule "lib"]\n\tpath = vendor/lib\n\turl = https://example.invalid/lib.git\n',
  });
  addGitlink(folder, base, 'vendor/lib', 'Add vendor/lib submodule');
  const exit = await run(
    ['verify', 'plan', '--repository', folder, '--base', base, '--git', gitPath()],
    host,
  );
  assert.equal(exit, EXIT.domainBlocked);
  const answer = JSON.parse(lines.at(-1)!) as {
    outcome: string;
    stage: string;
    reason: string;
    detail: { submodules: string[]; hint: string };
  };
  assert.equal(answer.outcome, 'blocked');
  assert.equal(answer.stage, 'plan');
  assert.equal(answer.reason, 'unsupported_submodule');
  assert.deepEqual(answer.detail.submodules, ['vendor/lib']);
  assert.equal(typeof answer.detail.hint, 'string');
  assert.ok(answer.detail.hint.length > 0);
});

test('verify plan accepts decoy .gitmodules and succeeds once a base submodule is removed', async (t) => {
  const { folder, host, lines, base } = makeProject(t);
  // 4-V2: decoy .gitmodules file and regular folder without any 160000 entry.
  commitAll(folder, {
    '.gitmodules': '[submodule "decoy"]\n\tpath = submodules/a\n',
    'submodules/a/file.txt': 'plain file\n',
  });
  const decoyExit = await run(
    ['verify', 'plan', '--repository', folder, '--base', base, '--git', gitPath()],
    host,
  );
  assert.equal(decoyExit, EXIT.passed, lines.at(-1));
  assert.equal((JSON.parse(lines.at(-1)!) as { outcome: string }).outcome, 'planned');

  // 4-R2 -> 4-V3: add submodule (refused), change its commit (refused), then remove it (planned).
  addGitlink(folder, base, 'deps/sub', 'Add submodule');
  const added = git(folder, ['rev-parse', 'HEAD']);
  const subBase = added;
  const changedTarget = git(folder, ['rev-parse', 'HEAD~1']);
  git(folder, ['update-index', '--cacheinfo', `160000,${changedTarget},deps/sub`]);
  git(folder, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Bump submodule pointer']);
  const bumpExit = await run(
    ['verify', 'plan', '--repository', folder, '--base', subBase, '--git', gitPath()],
    host,
  );
  assert.equal(bumpExit, EXIT.domainBlocked);
  assert.equal((JSON.parse(lines.at(-1)!) as { reason: string }).reason, 'unsupported_submodule');

  git(folder, ['rm', '--cached', '--quiet', 'deps/sub']);
  git(folder, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Remove submodule']);
  const removedExit = await run(
    ['verify', 'plan', '--repository', folder, '--base', subBase, '--git', gitPath()],
    host,
  );
  assert.equal(removedExit, EXIT.passed, lines.at(-1));
});
