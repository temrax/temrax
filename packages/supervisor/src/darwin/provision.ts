// No compiler or download path. A warm helper store cannot repair a missing or damaged package.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkedHelper, provisionHelper, provisionRefusal } from '../artifact.ts';
import type { ArtifactRecord, HelperBuilder } from '../artifact.ts';
import { callCause, classifyHelper } from '../helper.ts';
import { checkPrivateFolder } from '../posix/compiler.ts';
import { darwinKeepers } from './pins.ts';

const arch = process.arch;
const pin = arch === 'arm64' || arch === 'x64' ? darwinKeepers[arch] : undefined;
const environment = { PATH: '/usr/bin:/bin', LC_ALL: 'C' };

function unmarked(path: string) {
  const result = spawnSync('/usr/bin/xattr', [path], {
    encoding: 'utf8',
    timeout: 5000,
    env: environment,
  });
  if (result.error || result.status !== 0) throw new Error('macos-attributes-unavailable');
  if (result.stdout.split('\n').includes('com.apple.quarantine'))
    throw new Error('macos-keeper-quarantined');
}

function installedBytes() {
  if (!pin) throw new Error('unsupported-macos-architecture');
  let root: string;
  try {
    root = dirname(
      fileURLToPath(import.meta.resolve('@temrax/keeper-darwin-' + arch + '/package.json')),
    );
  } catch {
    throw new Error('macos-keeper-missing');
  }
  const dist = join(root, 'dist');
  const file = join(dist, 'keeper');
  if (
    !lstatSync(dist, { throwIfNoEntry: false })?.isDirectory() ||
    !lstatSync(file, { throwIfNoEntry: false })?.isFile()
  )
    throw new Error('macos-keeper-missing');
  // Rewriting quarantined bytes to the store would discard the user's first-launch protection.
  for (const path of [root, dist, file]) unmarked(path);
  const bytes = readFileSync(file);
  if (createHash('sha256').update(bytes).digest('hex') !== pin)
    throw new Error('macos-keeper-changed');
  return bytes;
}

export const darwinBuilder: HelperBuilder = {
  variant: 'darwin-' + arch,
  executable: 'keeper',
  prebuilt: true,
  authorised: pin ? [pin] : [],
  identity() {
    installedBytes();
    return 'mach-o-' + pin;
  },
  createFolder(folder) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
  },
  ownFolder() {},
  checkFolder: checkPrivateFolder,
  build(temporary) {
    const file = join(temporary, 'keeper');
    writeFileSync(file, installedBytes(), { flag: 'wx', mode: 0o700 });
    return file;
  },
  verify(file) {
    if (!pin || createHash('sha256').update(readFileSync(file)).digest('hex') !== pin)
      throw new Error('macos-keeper-changed');
    const since = Date.now();
    const result = spawnSync('/usr/bin/codesign', ['--verify', '--strict', file], {
      stdio: 'ignore',
      timeout: 5000,
      env: environment,
    });
    if (result.error || result.status !== 0)
      throw classifyHelper(callCause('verify', file, result, 'macos-signature-invalid'), since);
  },
};

export function desktopDomain(uid: number, available: (domain: string) => boolean) {
  const domain = 'gui/' + uid;
  if (!Number.isSafeInteger(uid) || uid < 1 || !available(domain))
    throw new Error('macos-desktop-required');
  return domain;
}

export function darwinCall(artifact: ArtifactRecord, args: readonly string[]) {
  const executable = checkedHelper(artifact, darwinBuilder);
  return spawnSync(executable, args, { encoding: 'utf8', timeout: 5000, env: environment });
}

/** Run both kernel queries on every preflight, including on a cache hit. */
export function prepareDarwin() {
  try {
    if (process.platform !== 'darwin') throw new Error('unsupported-platform');
    const domain = desktopDomain(process.getuid!(), (name) => {
      const result = spawnSync('/bin/launchctl', ['print', name], {
        stdio: 'ignore',
        timeout: 5000,
        env: environment,
      });
      return !result.error && result.status === 0;
    });
    const artifact = provisionHelper(darwinBuilder);
    const check = darwinCall(artifact, ['check']);
    return { domain, artifact, ...readCheck(check) };
  } catch (error) {
    throw provisionRefusal(error);
  }
}

type Reply = {
  readonly status: number | null;
  readonly stdout: string | null;
  readonly error?: unknown;
};
const boot = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function counter(value: string | undefined): value is string {
  return (
    value !== undefined && /^[1-9][0-9]{0,19}$/.test(value) && BigInt(value) <= 0xffffffffffffffffn
  );
}

export function validBirth(value: string) {
  const [session, id, ...extra] = value.split(':');
  return !!session && boot.test(session) && counter(id) && extra.length === 0;
}

export function readCheck(reply: Reply) {
  const [birth, coalition, ...extra] = (reply.stdout ?? '').split('\n');
  if (
    reply.error ||
    reply.status !== 0 ||
    !birth ||
    !validBirth(birth) ||
    !counter(coalition) ||
    extra.length !== 0
  )
    throw new Error('macos-coalition-unavailable');
  return { boot: birth.split(':')[0]!, coalition };
}

export function readBirth(reply: Reply) {
  if (!reply.error && reply.status === 3 && reply.stdout === '') return;
  if (reply.error || reply.status !== 0 || !reply.stdout || !validBirth(reply.stdout))
    throw new Error('identity-unavailable');
  return reply.stdout;
}

export function darwinIdentity(artifact: ArtifactRecord, pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff)
    throw new Error('identity-unavailable');
  const created = readBirth(darwinCall(artifact, ['identity', String(pid)]));
  return created === undefined ? undefined : { pid, created };
}
