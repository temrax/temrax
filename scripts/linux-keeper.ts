// Build-time only. The released supervisor never downloads or compiles a keeper.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { keeperSource } from '../packages/supervisor/src/posix/keeper-source.ts';
import { linuxKeepers } from '../packages/supervisor/src/posix/linux-pins.ts';
import { download, pinnedArchive } from './keeper-runtime.ts';

const version = '0.15.2';
// Official archive digests from https://ziglang.org/download/index.json.
const toolchains = new Map([
  ['x86_64-linux', '02aa270f183da276e5b5920b1dac44a63f1a49e55050ebde3aecc9eb82f93239'],
  ['x86_64-windows', '3a0ed1e8799a2f8ce2a6e6290a9ff22e6906f8227865911fb7ddedc3cc14cb0c'],
  ['aarch64-linux', '958ed7d1e00d0ea76590d27666efbf7a932281b3d7ba0c6b01b0ff26498f667f'],
  ['aarch64-macos', '3cc2bab367e185cdfb27501c4b30b1b0653c28d9f73df8dc91488e66ece5fa6b'],
  ['x86_64-macos', '375b6909fc1495d16fc2c7db9538f707456bfc3373b14ee83fdd3e22b3d43f7f'],
]);

const targets = { x64: 'x86_64', arm64: 'aarch64' } as const;
const architectures = ['x64', 'arm64'] as const;
const name = (arch: keyof typeof targets) => `keeper-linux-${arch}`;
export const linuxFiles = architectures.map((arch) => 'dist/' + name(arch));

/** Check the actual files after extraction as well as the compiler output. */
export function linuxProblems(dist: string): string[] {
  const problems: string[] = [];
  for (const arch of architectures) {
    const file = join(dist, name(arch));
    if (
      !lstatSync(file, { throwIfNoEntry: false })?.isFile() ||
      createHash('sha256').update(readFileSync(file)).digest('hex') !== linuxKeepers[arch]
    )
      problems.push(`missing or changed ${name(arch)}`);
  }
  return problems;
}

// Two fixed entries from https://ziglang.org/download/community-mirrors.txt.
// Bound all three transfers together below the old five-minute download budget.
export async function zigArchive(name: string, sha256: string, cache: string, read = download) {
  const url = `https://ziglang.org/download/${version}/${name}`;
  const timeout = 90_000;
  return pinnedArchive({ archive: { name, url, sha256 } }, cache, async (origin) => {
    for (const mirror of ['https://pkg.hexops.org/zig', 'https://zig.squirl.dev']) {
      try {
        const bytes = await read(`${mirror}/${name}?source=temrax`, timeout);
        if (createHash('sha256').update(bytes).digest('hex') === sha256) return bytes;
        console.warn(`Zig archive digest mismatch at ${mirror}`);
      } catch {
        console.warn(`Zig archive download failed at ${mirror}`);
      }
    }
    // pinnedArchive checks the final bytes before writing any cache entry.
    return read(origin, timeout);
  });
}

export async function zigCompiler(scratch: string): Promise<string> {
  const os =
    process.platform === 'win32'
      ? 'windows'
      : process.platform === 'darwin'
        ? 'macos'
        : process.platform;
  const arch =
    process.arch === 'x64' ? 'x86_64' : process.arch === 'arm64' ? 'aarch64' : process.arch;
  const host = arch + '-' + os;
  const sha256 = toolchains.get(host);
  if (!sha256) throw new Error('No pinned keeper cross compiler for ' + host);
  const folder = `zig-${host}-${version}`;
  const archive = folder + (os === 'windows' ? '.zip' : '.tar.xz');
  const bytes = await zigArchive(archive, sha256, join(tmpdir(), 'temrax-build'));
  const file = join(scratch, archive);
  writeFileSync(file, bytes, { flag: 'wx' });
  execFileSync('tar', ['-xf', archive], { cwd: scratch });
  return join(scratch, folder);
}

export async function buildLinuxKeepers(dist: string, scratch: string): Promise<void> {
  const root = await zigCompiler(scratch);
  const zig = join(root, process.platform === 'win32' ? 'zig.exe' : 'zig');
  writeFileSync(join(scratch, 'keeper.c'), keeperSource, { flag: 'wx' });
  for (const arch of architectures) {
    execFileSync(
      zig,
      [
        'cc',
        '-target',
        targets[arch] + '-linux-musl',
        '-std=c11',
        '-O2',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-static',
        '-s',
        '-Wl,--build-id=none',
        '-Werror=date-time',
        'keeper.c',
        '-o',
        join(dist, name(arch)),
      ],
      {
        cwd: scratch,
        stdio: 'inherit',
        env: {
          ...process.env,
          SOURCE_DATE_EPOCH: '0',
          ZIG_GLOBAL_CACHE_DIR: join(scratch, 'cache'),
        },
      },
    );
  }
  const failures = linuxProblems(dist);
  if (failures.length) throw new Error(failures.join('\n'));
  const notice = join(dist, 'NOTICE');
  appendFileSync(notice, `\nLinux keepers built with Zig ${version} and static musl.\n`);
  for (const license of ['LICENSE', 'lib/libc/musl/COPYRIGHT'])
    appendFileSync(
      notice,
      '\n' + readFileSync(join(root, license), 'utf8').replaceAll('\r\n', '\n'),
    );
}
