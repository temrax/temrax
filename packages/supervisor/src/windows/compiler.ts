import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { keeperSource } from './keeper.ts';
import { win32Source } from './win32.ts';

const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const directoryCheck = fileURLToPath(new URL('./check-storage.js', import.meta.url));

export function prepare(slot: string) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !isAbsolute(slot)) {
    throw new Error('unsupported-windows-slot');
  }
  slot = resolve(slot);
  if (realpathSync.native(slot).toLowerCase() !== slot.toLowerCase())
    throw new Error('redirected-slot');
  const windows = process.env.SystemRoot!;
  const quiet = { windowsHide: true, encoding: 'utf8', timeout: 15000 } as const;
  const user = execFileSync(
    join(windows, 'System32', 'whoami.exe'),
    ['/user', '/fo', 'csv', '/nh'],
    quiet,
  );
  const sid = /"(S-1-[0-9-]+)"\s*$/i.exec(user)?.[1];
  if (!sid) throw new Error('unknown-owner');
  execFileSync(
    join(windows, 'System32', 'cscript.exe'),
    ['//nologo', '//E:JScript', directoryCheck, slot, sid],
    quiet,
  );
  const compiler = join(windows, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe');
  const source = win32Source + keeperSource;
  const flags = [
    '/nologo',
    '/noconfig',
    '/target:exe',
    '/platform:x64',
    '/reference:System.dll',
    '/reference:System.Core.dll',
  ];
  const version = statSync(compiler, { bigint: true }).mtimeNs.toString();
  const cache = join(
    slot,
    'compiler-' +
      digest(JSON.stringify([source, compiler, digest(readFileSync(compiler)), version, flags])),
  );
  function verify() {
    if (!lstatSync(cache).isDirectory()) throw new Error('invalid-compiler-cache');
    const exe = join(cache, 'keeper.exe');
    const sum = join(cache, 'sha256');
    if (
      !lstatSync(exe).isFile() ||
      !lstatSync(sum).isFile() ||
      digest(readFileSync(exe)) !== readFileSync(sum, 'utf8')
    ) {
      throw new Error('invalid-compiler-cache');
    }
    return exe;
  }
  try {
    return verify();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const temp = mkdtempSync(join(slot, 'build-'));
  try {
    const input = join(temp, 'keeper.cs');
    const output = join(temp, 'keeper.exe');
    writeFileSync(input, source, { flag: 'wx' });
    execFileSync(compiler, [...flags, '/out:' + output, input], {
      ...quiet,
      cwd: temp,
      env: { ...process.env, TEMP: temp, TMP: temp },
    });
    writeFileSync(join(temp, 'sha256'), digest(readFileSync(output)), { flag: 'wx' });
    try {
      renameSync(temp, cache);
    } catch (error) {
      if (!['EEXIST', 'EPERM', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? ''))
        throw error;
    }
    return verify();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
