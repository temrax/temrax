import assert from 'node:assert/strict';
import { test } from 'node:test';
import { init } from '../src/init.ts';
import { makeRepository } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

for (const loose of [false, true]) {
  test(
    'init reports a nested pytest filter ' +
      (loose ? 'beside a root test without a manifest' : 'on its own'),
    async (t) => {
      const world = makeHost(t);
      const root = makeRepository(world.root, {
        ...(loose ? { 'test_loose.py': 'def test_loose(): pass\n' } : {}),
        'python/pyproject.toml':
          '[project]\nname = "sample"\nversion = "1"\ndependencies = ["pytest"]\n',
        'python/tox.ini': '[testenv]\ncommands = pytest -m "not e2e"\n',
        'python/tests/test_read.py': 'def test_read(): pass\n',
        'python/tests/test_send.py': 'import pytest\n@pytest.mark.e2e\ndef test_send(): pass\n',
      });
      const notes: string[] = [];
      await init(['--repository', root], {
        ...world.host,
        terminal: () => ({
          show: (line) => notes.push(line),
          ask: async () => assert.fail('unexpected prompt'),
        }),
      });
      const answer = JSON.parse(world.lines.at(-1)!);
      assert.equal(answer.exit, 0);
      assert.equal(answer.commands.length, 1);
      assert.equal(answer.commands[0].cwd, 'python');
      assert.deepEqual(answer.commands[0].args.slice(3, 5), ['-m', 'not e2e']);
      const notices: { folder: string; file: string; reason: string }[] = answer.notRun;
      assert.deepEqual(notices.map(({ folder, file }) => [folder, file]).sort(), [
        ...(loose ? [['.', 'test_loose.py']] : []),
        ['python', 'python/tox.ini'],
      ]);
      assert.match(
        notices.find((entry) => entry.folder === 'python')!.reason,
        /filters tests through -m "not e2e"/u,
      );
      assert.match(notes.join('\n'), /not e2e/u);
    },
  );
}
