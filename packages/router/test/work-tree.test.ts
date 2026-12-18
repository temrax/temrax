import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  copyFileSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test, { after, describe } from 'node:test';
import { runWorkTurn } from '../src/work/turn.ts';
import { removeWorkFixtures, workFixture } from './support/work.ts';

after(removeWorkFixtures);

describe('Saving worker changes', { concurrency: 2 }, () => {
  test('one tool commit includes new and deleted files through both hooks', async () => {
    const f = workFixture();
    const lookup = join(f.root, 'hook-lookup');
    if (process.platform === 'win32') {
      copyFileSync(process.execPath, join(f.tree, 'node.exe'));
      appendFileSync(join(f.main, '.git', 'info', 'exclude'), '\nnode.exe\n');
      const hook = join(f.main, '.githooks', 'pre-commit');
      const script = join(f.main, '.githooks', 'lookup.cjs');
      const trace = join(f.main, '.githooks', 'trace');
      writeFileSync(
        script,
        [
          "const { spawnSync } = require('node:child_process');",
          "const { appendFileSync } = require('node:fs');",
          "const run = spawnSync('node', ['-e', 'process.stdout.write(process.execPath)'], { encoding: 'utf8' });",
          'if (run.status !== 0) process.exit(1);',
          `appendFileSync(${JSON.stringify(lookup)}, run.stdout.trim() + '\\n');`,
          `appendFileSync(${JSON.stringify(trace)}, 'pre-commit\\n');`,
        ].join('\n') + '\n',
      );
      writeFileSync(
        hook,
        `#!/bin/sh\n"${process.execPath.replaceAll('\\', '/')}" "${script.replaceAll('\\', '/')}"\n`,
      );
    }
    f.onStart = () => {
      rmSync(join(f.tree, 'original'));
      writeFileSync(join(f.tree, 'new file'), 'after');
    };
    const result = await runWorkTurn(f.request());
    assert.equal(result.cause, null);
    assert.equal(result.clean, true);
    assert.equal(result.head, f.git('rev-parse', 'HEAD'));
    assert.equal(f.git('rev-parse', 'HEAD^'), f.base);
    assert.equal(f.git('ls-tree', '--name-only', 'HEAD'), 'new file');
    if (process.platform === 'win32')
      assert.deepEqual(
        readFileSync(lookup, 'utf8')
          .trim()
          .split(/\r?\n/u)
          .map((path) => path.toLowerCase()),
        [process.execPath.toLowerCase()],
      );
    assert.deepEqual(
      readFileSync(join(f.main, '.githooks', 'trace'), 'utf8')
        .trim()
        .split(/\r?\n/u),
      ['pre-commit', 'commit-msg'],
    );
    const next = f.request();
    const empty = await runWorkTurn({
      ...next,
      adapter: {
        ...next.adapter,
        async run() {
          return { conversation: randomUUID(), text: 'owner_needed', usage: null, cause: null };
        },
      },
    });
    assert.equal(empty.head, result.head);
    assert.equal(empty.reportState, 'owner_needed');
  });

  test('hook refusal preserves the changed index, the answer and only hook diagnostics', async () => {
    const f = workFixture();
    const hook = join(f.main, '.githooks', 'pre-commit');
    const original = readFileSync(hook);
    writeFileSync(
      hook,
      '#!/bin/sh\necho private >&2\necho "temrax-hook: blocked: fixture" >&2\nexit 1\n',
    );
    f.onStart = () => writeFileSync(join(f.tree, 'original'), 'repair me');
    const refused = await runWorkTurn(f.request());
    assert.equal(refused.cause, 'commit_refused');
    assert.equal(refused.reportState, 'blocked');
    assert.equal(refused.clean, false);
    assert.equal(f.git('rev-parse', 'HEAD'), f.base);
    assert.equal(f.git('show', ':original'), 'repair me');
    assert.equal(readFileSync(join(f.tree, 'original'), 'utf8'), 'repair me');
    assert.equal(
      readFileSync(join(refused.directory, 'commit-findings'), 'utf8'),
      'temrax-hook: blocked: fixture\n',
    );
    assert.equal(readFileSync(join(refused.directory, 'answer'), 'utf8'), 'finished');
    writeFileSync(hook, original);
    f.onStart = () => writeFileSync(join(f.tree, 'original'), 'repaired');
    const repaired = await runWorkTurn(f.request());
    assert.equal(repaired.cause, null);
    assert.equal(f.git('show', 'HEAD:original'), 'repaired');
  });

  test('a different branch or disabled hooks at the end prevent staging', async () => {
    for (const change of ['branch', 'hooks']) {
      const f = workFixture();
      f.onStart = () => {
        if (change === 'branch') f.git('switch', '-c', 'codex/other');
        else renameSync(join(f.main, '.githooks', 'commit-msg'), join(f.main, 'removed'));
        writeFileSync(join(f.tree, 'original'), 'kept');
      };
      const result = await runWorkTurn(f.request());
      assert.equal(result.cause, change === 'branch' ? 'worktree_changed' : 'hooks_invalid');
      assert.equal(f.git('show', ':original'), 'before');
      assert.equal(result.clean, false);
    }
  });

  test('a throwing commit inspection still observes the advanced head and clean tree', async () => {
    const f = workFixture();
    f.onStart = () => {
      f.git('commit', '--allow-empty', '-m', 'Concurrent advance');
      renameSync(join(f.main, '.githooks', 'commit-msg'), join(f.main, 'removed'));
    };
    const turn = await runWorkTurn(f.request());
    assert.equal(turn.cause, 'hooks_invalid');
    assert.notEqual(turn.head, f.base);
    assert.equal(turn.head, f.git('rev-parse', 'HEAD'));
    assert.equal(turn.clean, true);
  });

  test('a shadowed wrong hooks path and a missing executable each refuse admission', async () => {
    const f = workFixture();
    f.git('config', '--add', 'core.hooksPath', f.main);
    f.git('config', '--add', 'core.hooksPath', join(f.main, '.githooks'));
    await assert.rejects(runWorkTurn(f.request()), { code: 'hooks_invalid' });
    f.git('config', '--replace-all', 'core.hooksPath', join(f.main, '.githooks'));
    rmSync(join(f.main, '.githooks', 'pre-commit'));
    await assert.rejects(runWorkTurn(f.request()), { code: 'hooks_invalid' });
    assert.equal(f.starts, 0);
  });
});
