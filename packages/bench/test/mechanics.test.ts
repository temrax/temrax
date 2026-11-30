import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { replay } from '../src/replay.ts';

async function scratch(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'temrax-mechanics-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function documents(id: string) {
  const directory = new URL('../cases/' + id + '/', import.meta.url);
  return Promise.all(
    ['task.json', 'assessment.json'].map((name) => readFile(new URL(name, directory), 'utf8')),
  ) as Promise<[string, string]>;
}

for (const id of ['toy-lantern', 'toy-windmill']) {
  test(id + ' satisfies its oracle and repeats byte for byte', async (t) => {
    const root = await scratch(t);
    const [task, assessment] = await documents(id);
    const protocols: Buffer[] = [];
    for (const label of ['first', 'second']) {
      const directory = join(root, label);
      await mkdir(directory);
      protocols.push(Buffer.from(await replay(directory, task, assessment)));
    }
    assert.deepEqual(protocols[1], protocols[0]);
    t.diagnostic(protocols[0]!.toString().trim());
  });
}

test('a different handwritten block reason fails the same recording', async (t) => {
  const [task, assessment] = await documents('toy-windmill');
  const root = await scratch(t);
  await assert.rejects(replay(root, task, assessment.replace('stale_base', 'wrong_state')), {
    code: 'ERR_ASSERTION',
  });
});
