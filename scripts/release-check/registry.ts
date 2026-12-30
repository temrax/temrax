import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { parseExactJson } from '../ci/exact-json.ts';
import {
  digestLines,
  pendingPackages,
  releaseSet,
  readWorkspace,
  RELEASE_ROOTS,
  type Manifest,
  type PackedPackage,
  type ReleaseManifest,
  type RegistryState,
  type WorkspacePackage,
} from '../release.ts';

const registry = 'https://registry.npmjs.org/';
const fields = ['dependencies', 'optionalDependencies'] as const;
const REQUEST_MS = 15_000;
const PROPAGATION_MINUTES = 20;
// One initial attempt, three short waits (10, 20, 40 s), then at most one retry per minute.
const MAX_ROUNDS = 4 + PROPAGATION_MINUTES;
type Read = (url: string, method?: 'HEAD', timeoutMs?: number) => Promise<Response>;
const request: Read = (url, method, timeoutMs = REQUEST_MS) =>
  fetch(url, {
    method: method ?? 'GET',
    redirect: 'manual',
    signal: AbortSignal.timeout(timeoutMs),
  });
interface Version extends Manifest {
  stub?: boolean;
  dist: {
    integrity: string;
    tarball: string;
    attestations?: { url?: string; provenance?: { predicateType: string } };
  };
  _npmUser?: { trustedPublisher?: { id: string } };
}
interface PackageRecord {
  name: string;
  versions: Record<string, Version>;
  'dist-tags': { latest: string };
}
const trusted = (v: Version) =>
  v._npmUser?.trustedPublisher?.id === 'github' &&
  v.dist.attestations?.provenance?.predicateType === 'https://slsa.dev/provenance/v1';

class Delayed extends Error {
  retryAt = 0;
}

async function responseFor(read: Read, url: string, method?: 'HEAD') {
  assert(new URL(url).origin === new URL(registry).origin, 'foreign npm URL');
  let response: Response;
  try {
    response = await read(url, method);
  } catch {
    throw new Delayed('registry transport');
  }
  if ([404, 408, 429].includes(response.status) || response.status >= 500) {
    const error = new Delayed('HTTP ' + response.status);
    const header = response.headers.get('retry-after');
    if (header)
      error.retryAt = /^\d+$/.test(header)
        ? Date.now() + Number(header) * 1000
        : Date.parse(header) || 0;
    await response.body?.cancel();
    throw error;
  }
  assert(
    response.status === 200 && !response.redirected,
    'unexpected registry response ' + response.status,
  );
  return response;
}

async function bytes(read: Read, url: string, limit: number) {
  const response = await responseFor(read, url);
  assert(response.body, 'missing npm body');
  return readBody(response.body, limit);
}

async function readBody(body: NonNullable<Response['body']>, limit: number) {
  let size = 0;
  const parts: Uint8Array[] = [];
  try {
    for await (const part of body) {
      size += part.length;
      assert(size <= limit, 'oversize npm response');
      parts.push(part);
    }
  } catch (error) {
    if (size > limit) throw error;
    throw new Delayed('interrupted download');
  }
  return Buffer.concat(parts);
}

async function metadata(name: string, read: Read) {
  const record = JSON.parse(
    (await bytes(read, registry + encodeURIComponent(name), 8 * 1024 * 1024)).toString('utf8'),
  ) as PackageRecord;
  assert(
    record.name === name && typeof record['dist-tags'].latest === 'string' && record.versions,
    'unexpected npm record for ' + name,
  );
  return record;
}

export function checkPins(source: Manifest, packed: Manifest) {
  let count = 0;
  for (const field of fields) {
    const wanted = Object.fromEntries(
      Object.entries(source[field] ?? {}).map(([name, version]) => {
        if (version.startsWith('workspace:')) count++;
        return [name, version.replace(/^workspace:/, '')];
      }),
    );
    assert.deepEqual(packed[field] ?? {}, wanted, source.name + ' has unexpected ' + field);
  }
  return count;
}

// Only the two optional keepers lack predecessors. Keep the old dependency
// graph check intact by accounting for the new names separately.
// npm retained one public stub per name before the first macOS publication.
// Pin the two observed archives so an ordinary prior version cannot qualify.
const placeholders = new Map([
  [
    '@temrax/keeper-darwin-arm64',
    'sha512-1/NB0QXE3pPpW9nvveZ34COw97Q6o6OnUnMTNNUZViOymWrIVtsksUsuat2TVWcLkQON/K18QtMd5a7s0EE65g==',
  ],
  [
    '@temrax/keeper-darwin-x64',
    'sha512-whMdPTLkq3Sm/aTOBSUTlFfAIq3r10Cvt/gpjj4XvfPCwSIK+I8T/k2bPrUOqBhgOJNvn4mUKOl9XY+C4sozOg==',
  ],
]);
const keepers = new Set(placeholders.keys());
const firstVersion = '0.10.0';
const byHand = (v: Version) =>
  v._npmUser?.trustedPublisher === undefined && v.dist.attestations?.provenance === undefined;

function firstKeeperRecord(record: PackageRecord, entry: Version) {
  if (entry.version !== firstVersion || entry.stub !== undefined || !byHand(entry)) return false;
  const versions = Object.keys(record.versions);
  if (versions.length === 1) return true;
  const stage = '0.0.0-stage';
  const stub = record.versions[stage];
  const integrity = placeholders.get(record.name);
  return (
    versions.length === 2 &&
    integrity !== undefined &&
    stub?.name === record.name &&
    stub.version === stage &&
    stub.stub === true &&
    stub.dist.integrity === integrity &&
    stub.dist.tarball ===
      registry + record.name + '/-/' + record.name.split('/').at(-1) + '-' + stage + '.tgz' &&
    stub.scripts === undefined &&
    stub.bin === undefined &&
    stub.dependencies === undefined &&
    stub.optionalDependencies === undefined &&
    stub.peerDependencies === undefined
  );
}

function firstKeepers(set: readonly WorkspacePackage[], previous: string) {
  if (!set.some((p) => p.manifest.version === firstVersion)) return new Set<string>();
  const names = new Set(set.map((p) => p.manifest.name));
  const supervisor = set.find((p) => p.manifest.name === '@temrax/supervisor');
  assert(
    previous === '0.9.0' &&
      set.length === 25 &&
      names.size === set.length &&
      set.every((p) => p.manifest.version === firstVersion),
    'unexpected macOS transition',
  );
  for (const name of keepers) {
    assert(
      names.has(name) &&
        supervisor?.manifest.optionalDependencies?.[name] === 'workspace:' + firstVersion,
      'missing optional keeper ' + name,
    );
  }
  return keepers;
}

async function firstPublication(
  source: Manifest,
  read: Read,
  compared: boolean,
): Promise<RegistryState> {
  const { name, version } = source;
  const response = await read(registry + encodeURIComponent(name));
  if (response.status === 404) {
    assert(!response.redirected && response.body, 'ambiguous registry absence');
    const message = new TextDecoder('utf-8', { fatal: true }).decode(
      await readBody(response.body, 1024),
    );
    assert.deepEqual(parseExactJson(message), { error: 'Not found' }, 'ambiguous registry absence');
    return { published: false };
  }
  const record = await metadata(name, async () => response);
  const entry = record.versions[version];
  assert(
    compared &&
      entry &&
      entry.name === name &&
      entry.version === version &&
      record['dist-tags'].latest === version &&
      firstKeeperRecord(record, entry),
    'name already present or unexpected first publication for ' + name,
  );
  checkPins(source, entry);
  return { published: true, integrity: entry.dist.integrity };
}

export async function preflight(
  set: readonly WorkspacePackage[],
  previous: string,
  artifact?: ReleaseManifest,
  read: Read = request,
  phase: 'inspect' | 'compare' = 'inspect',
) {
  const added = firstKeepers(set, previous);
  const newNames: string[] = [];
  const before = new Map<string, Version>();
  const states = new Map<string, RegistryState>();
  const setup: string[] = [];
  for (const { manifest } of set) {
    const { name, version } = manifest;
    if (added.has(name)) {
      const state = await firstPublication(
        manifest,
        read,
        phase === 'compare' && artifact !== undefined,
      );
      if (!state.published) newNames.push(name);
      states.set(name, state);
      continue;
    }
    const record = await metadata(name, read);
    const prior = record.versions[previous];
    assert(
      prior && prior.name === name && prior.version === previous,
      'publisher onboarding required for ' + name,
    );
    if (!trusted(prior)) {
      assert(
        previous === firstVersion && keepers.has(name) && byHand(prior),
        'unproven publisher for ' + name,
      );
      setup.push(name);
    }
    before.set(name, prior);
    const existing = record.versions[version];
    const latest = record['dist-tags'].latest;
    assert(
      latest === previous || (latest === version && existing),
      'unexpected latest for ' + name,
    );
    if (existing)
      assert(
        !added.size && artifact && existing.name === name && existing.version === version,
        'version already present for ' + name,
      );
    states.set(
      name,
      existing ? { published: true, integrity: existing.dist.integrity } : { published: false },
    );
  }
  const reached = new Set(RELEASE_ROOTS);
  for (const name of reached) {
    const prior = before.get(name);
    assert(prior, 'removed package ' + name);
    for (const field of fields)
      for (const [dependency, pin] of Object.entries(prior[field] ?? {})) {
        if (dependency.startsWith('@temrax/') || dependency === 'temrax') {
          assert(pin === previous, 'unexpected predecessor pin');
          reached.add(dependency);
        }
      }
  }
  assert.deepEqual(reached, new Set(before.keys()), 'changed release set');
  const pending = artifact ? pendingPackages(artifact, states).length : set.length;
  return { setup, pending, present: set.length - pending, newNames };
}

type Identity = Pick<PackedPackage, 'name' | 'version' | 'sha512'>;

const provenance = 'https://slsa.dev/provenance/v1';
async function available(read: Read, pkg: Identity) {
  const { name, version } = pkg;
  const record = await metadata(name, read);
  const entry = record.versions[version];
  if (!entry) throw new Delayed('version pending');
  assert(entry.name === name && entry.version === version, 'unexpected version');
  assert(entry.dist.integrity === pkg.sha512, 'integrity conflict');
  const latest = record['dist-tags'].latest;
  if (latest !== version) {
    assert(older(latest, version) || latest === '0.0.0-stage', 'unexpected latest version');
    throw new Delayed('latest pending');
  }
  const dist = entry.dist;
  const expected = registry + name + '/-/' + name.split('/').at(-1) + '-' + version + '.tgz';
  assert(dist.tarball === expected, 'unexpected tarball URL');
  // Only the explicitly onboarded first versions lack publisher attestations.
  // They still owe the exact identity, integrity, latest tag and download above/below.
  if (keepers.has(name) && firstKeeperRecord(record, entry)) {
    await responseFor(read, expected, 'HEAD');
    return name;
  }
  if (!dist.attestations?.provenance || !entry._npmUser?.trustedPublisher)
    throw new Delayed('provenance pending');
  assert(trusted(entry), 'unexpected publisher or predicate');
  const url = registry + '-/npm/v1/attestations/' + name.replace('/', '%2f') + '@' + version;
  assert(dist.attestations.url?.replace('%2F', '%2f') === url, 'unexpected attestation URL');
  const data = JSON.parse((await bytes(read, url, 4 * 1024 * 1024)).toString('utf8'));
  const proof = data.attestations?.find(
    (a: { predicateType: string }) => a.predicateType === provenance,
  );
  if (!proof?.bundle?.dsseEnvelope?.payload) throw new Delayed('attestation pending');
  // npm can advance latest before the tarball is served, even on a platform npm skips.
  await responseFor(read, expected, 'HEAD');
}

export async function reconcile(
  packages: readonly Identity[],
  until = Date.now() + PROPAGATION_MINUTES * 60_000,
  read: Read = request,
  wait: (ms: number) => Promise<unknown> = sleep,
) {
  const bounded: Read = (url, method) => {
    const remaining = until - Date.now();
    if (remaining <= 0) throw new Delayed('registry deadline');
    return read(url, method, Math.min(REQUEST_MS, remaining));
  };
  const manual: string[] = [];
  let pending = [...packages];
  for (let round = 0; pending.length; round++) {
    let retryAt = 0;
    const delayed: Identity[] = [];
    for (const pkg of pending) {
      if (retryAt > Date.now()) {
        delayed.push(pkg);
        continue;
      }
      try {
        const first = await available(bounded, pkg);
        if (Date.now() >= until) throw new Delayed('registry deadline');
        if (first) manual.push(first);
      } catch (error) {
        if (!(error instanceof Delayed)) throw error;
        delayed.push(pkg);
        retryAt = Math.max(retryAt, error.retryAt);
      }
    }
    pending = delayed;
    const pause = Math.max(retryAt - Date.now(), Math.min(60_000, 10_000 * 2 ** round));
    if (!pending.length || Date.now() + pause >= until || round + 1 >= MAX_ROUNDS) break;
    await wait(pause);
  }
  assert(
    !pending.length,
    'npm propagation incomplete for ' + pending.map((pkg) => pkg.name).join(', '),
  );
  return manual;
}

export function older(left: string, right: string) {
  if (!/^\d+\.\d+\.\d+$/.test(left)) return false;
  const values = right.split('.').map(Number);
  for (const [i, n] of left.split('.').map(Number).entries())
    if (n !== values[i]) return n < values[i]!;
  return false;
}

// Only npm runs. Do not inherit the operator's npm configuration or execute
// lifecycle scripts, the installed CLI or any package binary.
export function install(packages: readonly Identity[]) {
  assert(
    process.platform === 'win32' && process.arch === 'x64',
    'Windows x64 required for registry installation',
  );
  const cli = packages.find((p) => p.name === 'temrax');
  assert(cli && /^\d+\.\d+\.\d+$/.test(cli.version), 'missing CLI version');
  const project = mkdtempSync(join(tmpdir(), 'release-install-'));
  try {
    writeFileSync(
      join(project, 'package.json'),
      JSON.stringify({ name: 'release-consumer', private: true }),
    );
    const npm = join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    for (const command of [
      ['install', '--save-exact', '--include=optional', 'temrax@' + cli.version],
      ['ls', '--all'],
    ]) {
      const result = spawnSync(
        process.execPath,
        [
          npm,
          ...command,
          '--ignore-scripts',
          '--no-audit',
          '--no-fund',
          '--registry=' + registry,
          '--cache=cache',
          '--userconfig=empty-user.ini',
          '--globalconfig=empty-global.ini',
        ],
        {
          cwd: project,
          timeout: 180_000,
          env: {
            SystemRoot: process.env.SystemRoot,
            PATH: dirname(process.execPath),
            TEMP: project,
            TMP: project,
            USERPROFILE: project,
            HOME: project,
            APPDATA: project,
            LOCALAPPDATA: project,
          },
        },
      );
      assert(result.status === 0, 'npm ' + command[0] + ' failed');
    }
    checkRegistryInstall(project, packages);
    return 'Windows x64 install and npm ls passed';
  } finally {
    rmSync(project, { recursive: true, force: true });
  }
}

export function checkRegistryInstall(project: string, packages: readonly Identity[]) {
  const lock = JSON.parse(readFileSync(join(project, 'package-lock.json'), 'utf8')) as {
    packages: Record<string, { version: string; integrity: string; resolved: string }>;
  };
  for (const pkg of packages) {
    const installed = lock.packages['node_modules/' + pkg.name];
    assert(
      installed &&
        installed.version === pkg.version &&
        installed.integrity === pkg.sha512 &&
        installed.resolved.startsWith(registry),
      'lock mismatch at ' + pkg.name,
    );
  }
  // A lock entry alone does not tell us whether npm silently omitted an optional dependency.
  for (const { name, version } of packages) {
    const path = join(project, 'node_modules', name, 'package.json');
    if (name.startsWith('@temrax/keeper-darwin-')) {
      assert(!existsSync(path), 'unexpected macOS package ' + name);
    } else {
      assert(existsSync(path), 'missing installed package ' + name);
      const installed = JSON.parse(readFileSync(path, 'utf8'));
      assert(
        installed.name === name && installed.version === version,
        'unexpected installation ' + name,
      );
    }
  }
}

if (import.meta.main) {
  const [, , verb, file] = process.argv;
  if (verb === 'inputs' && file) {
    const manifest: ReleaseManifest = JSON.parse(readFileSync(file, 'utf8'));
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY!,
      ['### Tarball digests', '', ...digestLines(manifest).map((line) => '    ' + line), ''].join(
        '\n',
      ),
    );
    console.log(
      'packages=' +
        JSON.stringify(
          manifest.packages.map(({ name, version, sha512 }) => ({ name, version, sha512 })),
        ),
    );
  } else {
    assert(verb === 'verify' && process.env.RELEASE_PACKAGES, 'expected registry job inputs');
    const packages: Identity[] = parseExactJson(process.env.RELEASE_PACKAGES) as Identity[];
    const set = releaseSet(readWorkspace('.'));
    assert.deepEqual(
      packages.map((p) => [p.name, 'v' + p.version]),
      set.map(({ manifest }) => [manifest.name, process.env.GITHUB_REF_NAME]),
    );
    const started = Date.now();
    const manual = await reconcile(packages).finally(() => {
      console.log(`npm propagation check took ${Date.now() - started} ms`);
    });
    for (const name of manual) console.log(name + ' first publication without provenance');
    console.log(
      packages.length +
        ' versions, latest tags, integrity values and ' +
        (packages.length - manual.length) +
        ' provenance bundles available',
    );
    console.log(install(packages));
  }
}
