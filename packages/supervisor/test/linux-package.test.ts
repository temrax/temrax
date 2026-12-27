// Release-suite oracle. Only mutate our copy of the actual installed package and job store.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { linuxKeepers } from '../src/posix/linux-pins.ts';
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

test('emitted posix compiler authorises the pinned Linux keeper for x64 and arm64', async (t) => {
  if (process.arch !== 'x64' && process.arch !== 'arm64') return;
  const expectedPin = linuxKeepers[process.arch];
  const resolved = fileURLToPath(import.meta.resolve('../src/posix/compiler.ts'));
  let moduleUrl: string;
  const fromBuiltPackage = resolved.endsWith('.js');
  if (fromBuiltPackage) {
    moduleUrl = pathToFileURL(resolved).href;
  } else {
    const root = mkdtempSync(join(tmpdir(), 'posix-compiler-emitted-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const replacements: readonly [string, string][] = [
      ['../artifact.ts', import.meta.resolve('../src/artifact.ts')],
      ['../helper.ts', import.meta.resolve('../src/helper.ts')],
      ['./linux-pins.ts', import.meta.resolve('../src/posix/linux-pins.ts')],
      ['./keeper-source.ts', import.meta.resolve('../src/posix/keeper-source.ts')],
    ];
    let stripped = stripTypeScriptTypes(readFileSync(resolved, 'utf8'), { mode: 'strip' });
    for (const [specifier, target] of replacements)
      stripped = stripped.replaceAll(`'${specifier}'`, `'${target}'`);
    const nested = join(root, 'a', 'b');
    mkdirSync(nested, { recursive: true });
    writeFileSync(join(root, `keeper-linux-${process.arch}`), 'wrong-bytes');
    const emitted = join(nested, 'compiler.mjs');
    writeFileSync(emitted, stripped);
    moduleUrl = pathToFileURL(emitted).href;
  }
  const mod = (await import(moduleUrl)) as typeof import('../src/posix/compiler.ts');
  assert.equal(mod.posixBuilder.prebuilt, true);
  assert.deepEqual(mod.posixBuilder.authorised, [expectedPin]);
  if (fromBuiltPackage) {
    assert.equal(mod.posixBuilder.identity(), `static-musl-${expectedPin}`);
  } else {
    assert.throws(() => mod.posixBuilder.identity(), /invalid-linux-keeper/u);
  }
});
