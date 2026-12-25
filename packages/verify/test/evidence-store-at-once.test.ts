// The local evidence store when another run puts an entry at the same moment. Windows refuses to rename
// onto an entry that the other one is just writing; equal bytes are then no failure, all else is one.
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import fs, { lstatSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { sha256 } from '../src/canonical.ts';
import { localEvidenceStore } from '../src/evidence-store.ts';
import { bytesOf } from './support/put-at-once.ts';
import { temporaryFolder } from './support/world.ts';

const program = fileURLToPath(new URL('./support/put-at-once.ts', import.meta.url));

test('two processes put the same bytes at the same moment, and both have their entry', async (t) => {
  const root = join(temporaryFolder(t, 'evidence'), 'store');
  const both = [0, 1].map(() => fork(program, [root]));
  t.after(() => both.map((child) => child.kill()));
  const answers = async (ask: () => void) => {
    const said = both.map(async (child) => (await once(child, 'message'))[0]);
    ask();
    return Promise.all(said);
  };
  assert.deepEqual(await answers(() => {}), ['ready', 'ready']);
  const rounds = 300;
  for (let round = 0; round < rounds; round++) {
    const at = Date.now() + 3;
    const said = await answers(() => both.forEach((child) => child.send({ round, at })));
    assert.deepEqual(said, [null, null], `round ${round}`);
  }
  const names = readdirSync(root).flatMap((folder) => readdirSync(join(root, folder)));
  const expected = Array.from({ length: rounds }, (_, round) => sha256(bytesOf(round)));
  assert.deepEqual(names.sort(), expected.sort(), 'every entry once and no temporary file');
  const store = localEvidenceStore(root);
  for (let round = 0; round < rounds; round++) {
    const read = await store.get(sha256(bytesOf(round)));
    assert.ok(read && bytesOf(round).equals(read), `round ${round}`);
  }
});

/** Puts `bytes` while the rename fails for real, after `other` has done its work at the entry. */
async function putBeside(t: TestContext, bytes: Uint8Array, other: (entry: string) => void) {
  const root = temporaryFolder(t, 'evidence');
  const digest = sha256(bytes);
  const entry = join(root, digest.slice(0, 2), digest);
  const rename = fs.renameSync;
  let refusal: unknown;
  fs.renameSync = (from) => {
    other(entry);
    try {
      rename(from, join(dirname(entry), 'no such folder', digest));
    } catch (error) {
      refusal = error;
      throw error;
    }
  };
  syncBuiltinESMExports();
  let answer: unknown;
  try {
    answer = await localEvidenceStore(root).put(bytes);
  } catch (error) {
    answer = error;
  } finally {
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  assert.ok(refusal instanceof Error, 'the rename failed');
  return { entry, digest, refusal, answer, left: readdirSync(dirname(entry)) };
}

const bytes = Buffer.from('toy report\n');

test('after a refused rename an entry with exactly these bytes is the answer', async (t) => {
  const put = await putBeside(t, bytes, (entry) => writeFileSync(entry, bytes));
  assert.equal(put.answer, put.digest);
  assert.deepEqual(put.left, [put.digest]);
});

test('after a refused rename with nothing there the store throws the refusal', async (t) => {
  const put = await putBeside(t, bytes, () => {});
  assert.equal(put.answer, put.refusal);
  assert.deepEqual(put.left, []);
});

test('after a refused rename an entry with other bytes stays a refusal and as it is', async (t) => {
  const put = await putBeside(t, bytes, (entry) => writeFileSync(entry, 'forged report\n'));
  assert.equal(put.answer, put.refusal);
  assert.deepEqual(put.left, [put.digest]);
  assert.equal(readFileSync(put.entry, 'utf8'), 'forged report\n');
});

test('after a refused rename a link is no entry, whatever it leads to', async (t) => {
  for (const target of [bytes, 'forged report\n']) {
    const put = await putBeside(t, bytes, (entry) => {
      const outside = temporaryFolder(t, 'outside');
      writeFileSync(join(outside, 'file'), target);
      try {
        symlinkSync(join(outside, 'file'), entry, 'file');
      } catch (error) {
        // Without a right of its own a user of Windows makes links to folders only.
        if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        symlinkSync(outside, entry, 'junction');
      }
    });
    assert.equal(put.answer, put.refusal);
    assert.deepEqual(put.left, [put.digest]);
    assert.ok(lstatSync(put.entry).isSymbolicLink());
  }
});
