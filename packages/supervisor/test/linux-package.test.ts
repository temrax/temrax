// Release-suite oracle. Only mutate our copy of the actual installed package and job store.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { freshHelperStore } from './support/helper-store.ts';

test(
  'installed Linux keeper needs no toolchain and refuses changed bytes before reservation',
  {
    skip: process.platform !== 'linux' || !process.env.TEMRAX_BUILT_PACKAGES,
  },
  async (t) => {
    const entry = import.meta.resolve('../src/posix/index.ts');
    assert.ok(entry.endsWith('/dist/src/posix/index.js'));
    const original = fileURLToPath(new URL('../../../', entry));
    const root = mkdtempSync(join(tmpdir(), 'linux-package-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const store = freshHelperStore(t);
    const copy = join(root, 'node_modules/@temrax/supervisor');
    cpSync(original, copy, { recursive: true });
    symlinkSync(join(original, '../core'), join(copy, '../core'));
    const posix: typeof import('../src/posix/index.ts') = await import(
      pathToFileURL(join(copy, 'dist/src/posix/index.js')).href
    );
    const executable = join(copy, 'dist/keeper-linux-' + process.arch);
    const bytes = readFileSync(executable);
    // Change one byte in the last section. A startability test alone can miss that.
    const changed = Buffer.from(bytes);
    changed[changed.length - 1] = changed.at(-1)! ^ 1;
    const command = { executable: process.execPath, cwd: root, args: ['-e', 'process.exit(0)'] };
    const previous = process.env.PATH;
    process.env.PATH = join(root, 'absent');
    t.after(() => {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
    });

    async function refused(name: string) {
      const slot = join(root, name);
      await assert.rejects(posix.start(slot, command), (error) => {
        assert.equal(
          (error as { record: { outcome: string } }).record.outcome,
          'helper_start_failed',
        );
        return true;
      });
      assert.equal(posix.recover(slot), undefined);
      assert.equal(existsSync(join(slot, 'generation-1')), false);
    }

    writeFileSync(executable, changed);
    await refused('damaged');
    writeFileSync(executable, bytes);
    const slot = join(root, 'valid');
    const ticket = await posix.start(slot, command);
    for (let i = 0; i < 200 && posix.inspect(ticket).state !== 'confirmed-end'; i++)
      await delay(50);
    assert.equal(posix.inspect(ticket).state, 'confirmed-end');
    writeFileSync(executable, changed);
    await refused('cached');
    unlinkSync(executable);
    await refused('missing');
    writeFileSync(executable, bytes);
    const record = JSON.parse(readFileSync(join(slot, 'generation-1/artifact'), 'utf8'));
    const stored = record.path as string;
    assert.ok(realpathSync(stored).startsWith(store + '/'));
    assert.equal(realpathSync(stored), stored);
    writeFileSync(stored, changed);
    await refused('store');
    writeFileSync(join(stored, '../sha256'), createHash('sha256').update(changed).digest('hex'));
    await refused('forged');
  },
);
