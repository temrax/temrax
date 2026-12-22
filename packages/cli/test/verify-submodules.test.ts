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
  // 4-R4 & 4-R6: nested, multiple, and space-containing submodule paths without .gitmodules.
  addGitlink(folder, base, 'vendor/my lib', 'Add space submodule');
  addGitlink(folder, base, 'packages/core/vendor/beta', 'Add nested submodule');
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
    assert.deepEqual(answer.detail.submodules, ['packages/core/vendor/beta', 'vendor/my lib'], op);
    assert.match(answer.detail.hint, /submodule/iu, op);
  }

  // 4-R8: unsafe_git_configuration still takes precedence over unsupported_submodule.
  git(folder, ['config', 'filter.evil.smudge', 'cat']);
  const cfgExit = await run(
    ['verify', 'plan', '--repository', folder, '--base', base, '--git', gitPath()],
    host,
  );
  assert.equal(cfgExit, EXIT.domainBlocked);
  const cfgAnswer = JSON.parse(lines.at(-1)!) as { reason: string; detail: { keys: string[] } };
  assert.equal(cfgAnswer.reason, 'unsafe_git_configuration');
  assert.deepEqual(cfgAnswer.detail.keys, ['filter.evil.smudge']);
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
