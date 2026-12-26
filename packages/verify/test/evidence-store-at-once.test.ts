// The local evidence store when another run puts an entry at the same moment. Windows refuses to rename
// onto an entry that the other one is just writing; equal bytes are then no failure, all else is one.
import assert from 'node:assert/strict';
import fs, { readFileSync, readdirSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { sha256 } from '../src/canonical.ts';
import { localEvidenceStore } from '../src/evidence-store.ts';
import { temporaryFolder } from './support/world.ts';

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

test('the same bytes twice leave one entry and nothing else', async (t) => {
  const root = temporaryFolder(t, 'evidence');
  const store = localEvidenceStore(root);
  const digests = [await store.put(bytes), await store.put(bytes)];
  assert.deepEqual(digests, [sha256(bytes), sha256(bytes)]);
  assert.deepEqual(readdirSync(root), [digests[0]!.slice(0, 2)]);
  assert.deepEqual(readdirSync(join(root, digests[0]!.slice(0, 2))), [digests[0]]);
});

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
  for (const [name, target] of [
    ['to a file with these bytes', bytes],
    ['to a file with other bytes', 'forged report\n'],
    ['to a folder', null],
  ] as const)
    await t.test(name, async (t) => {
      let link: string | undefined;
      const put = await putBeside(t, bytes, (entry) => {
        const outside = temporaryFolder(t, 'outside');
        if (target !== null) writeFileSync(join(outside, 'file'), target);
        try {
          if (target === null) symlinkSync(outside, entry, 'junction');
          else symlinkSync(join(outside, 'file'), entry, 'file');
          link = readlinkSync(entry);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
        }
      });
      // Without a right of its own a user of Windows makes links to folders only.
      if (link === undefined && target !== null) return t.skip('no right to make a link to a file');
      assert.equal(put.answer, put.refusal);
      assert.deepEqual(put.left, [put.digest]);
      assert.equal(readlinkSync(put.entry), link);
    });
});
