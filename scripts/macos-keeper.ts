// Build-time only. Use the same pinned compiler as the Linux keepers.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const targets = { arm64: 'aarch64', x64: 'x86_64' } as const;
type Architecture = keyof typeof targets;
export type DarwinPins = Readonly<Record<Architecture, string>>;

export function checkDarwinKeeper(file: string, arch: Architecture, pins: DarwinPins) {
  if (
    !lstatSync(file, { throwIfNoEntry: false })?.isFile() ||
    createHash('sha256').update(readFileSync(file)).digest('hex') !== pins[arch]
  )
    throw new Error('Missing or changed macOS keeper for ' + arch);
}

export function buildDarwinKeepers(
  root: string,
  scratch: string,
  source: string,
  pins: DarwinPins,
) {
  const zig = join(root, process.platform === 'win32' ? 'zig.exe' : 'zig');
  function build(arch: Architecture) {
    const cwd = join(scratch, arch);
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'keeper.c'), source.replaceAll('\r\n', '\n'));
    // Ask the linker for an ad-hoc signature on Intel as well. Grant no entitlements.
    writeFileSync(
      join(cwd, 'empty.plist'),
      '<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict/></plist>',
    );
    // The output name is also the signing identifier. Keep machine paths out of it.
    execFileSync(
      zig,
      [
        'build-exe',
        '-target',
        targets[arch] + '-macos.14.0',
        '-O',
        'ReleaseFast',
        '-fstrip',
        '-lc',
        '--entitlements',
        'empty.plist',
        '-femit-bin=keeper',
        '-cflags',
        '-std=c11',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-Werror=date-time',
        '--',
        'keeper.c',
      ],
      {
        cwd,
        stdio: 'inherit',
        env: {
          ...process.env,
          SOURCE_DATE_EPOCH: '0',
          ZIG_GLOBAL_CACHE_DIR: join(scratch, 'cache'),
        },
      },
    );
    const file = join(cwd, 'keeper');
    checkDarwinKeeper(file, arch, pins);
    return file;
  }
  return { arm64: build('arm64'), x64: build('x64') };
}
