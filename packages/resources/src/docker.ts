// The Docker command-line calls of `postgres-docker`: an allow-list of argument vectors built here
// from fixed words and checked values (nothing is passed through), and exact readers of Docker's
// JSON answers. The client is pinned to Engine API version 1.44 through `DOCKER_API_VERSION`, so
// the answers have the shape of that version on every daemon that still serves it, and the version
// `docker version` reports is the observed format version.
import { decodeExternalFormat, type ExternalFormat } from '@temrax/core';
import type { PostgresDockerResource } from '@temrax/core/execution';
import { readJson } from './json.ts';

export const dockerApiVersion = '1.44';
/** Labels the adapter gives the shared container; a container without them is not its own. */
export const ownLabels: Readonly<Record<string, string>> = Object.freeze({
  'temrax.provider': 'postgres-docker',
  'temrax.adapter': '1',
});
const containerPattern = /^[A-Za-z0-9][A-Za-z0-9_.-]{1,127}$/u;
const imagePattern = /^[a-z0-9][A-Za-z0-9._/:@-]{0,254}$/u;
const idPattern = /^[0-9a-f]{64}$/u;
const passwordPattern = /^[0-9a-f]{64}$/u;
const holderNamePattern = /^temrax-[0-9a-f]{32}$/u;
/** One entry of a list row's `Names`: a container name, or a link alias `<container>/<alias>`. */
const listedNamePattern = /^[A-Za-z0-9][A-Za-z0-9_.-]*(?:\/[A-Za-z0-9][A-Za-z0-9_.-]*)*$/u;

/** Environment names a Docker client may need; everything else is left out. */
const environmentNames = [
  'PATH',
  'HOME',
  'USERPROFILE',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'SYSTEMROOT',
  'WINDIR',
  'TEMP',
  'TMP',
  'XDG_RUNTIME_DIR',
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
];

/** The allow-listed part of `source` plus the pinned API version. */
export function dockerEnvironment(
  source: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const wanted = new Set(environmentNames);
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(source)) {
    const key = platform === 'win32' ? name.toUpperCase() : name;
    if (typeof value === 'string' && wanted.has(key) && !value.includes('\0')) env[name] = value;
  }
  env.DOCKER_API_VERSION = dockerApiVersion;
  return env;
}

function checkedResource(resource: PostgresDockerResource): PostgresDockerResource {
  if (
    !containerPattern.test(resource.container) ||
    !imagePattern.test(resource.image) ||
    !Number.isSafeInteger(resource.port) ||
    resource.port < 1 ||
    resource.port > 65535
  )
    throw new Error('invalid-resource');
  return resource;
}
function checkedId(id: string): string {
  if (!idPattern.test(id)) throw new Error('invalid-container-id');
  return id;
}

/** Every argument vector the adapter runs. */
export const dockerArgs = {
  version: (): string[] => ['version', '--format', '{{json .}}'],
  list: (resource: PostgresDockerResource): string[] => [
    'container',
    'ls',
    '--all',
    '--no-trunc',
    '--filter',
    'name=' + checkedResource(resource).container,
    '--format',
    '{{json .}}',
  ],
  inspect: (id: string): string[] => [
    'container',
    'inspect',
    '--format',
    '{{json .}}',
    checkedId(id),
  ],
  /** The password comes from the client's environment (`POSTGRES_PASSWORD`), never the arguments. */
  create: (resource: PostgresDockerResource): string[] => {
    const checked = checkedResource(resource);
    return [
      'container',
      'run',
      '--detach',
      '--name',
      checked.container,
      ...Object.entries(ownLabels).flatMap(([key, value]) => ['--label', key + '=' + value]),
      '--publish',
      '127.0.0.1:' + String(checked.port) + ':5432',
      '--env',
      'POSTGRES_PASSWORD',
      '--',
      checked.image,
    ];
  },
  start: (id: string): string[] => ['container', 'start', checkedId(id)],
  ready: (id: string): string[] => [
    'container',
    'exec',
    checkedId(id),
    'pg_isready',
    '--quiet',
    '--host',
    '127.0.0.1',
    '--port',
    '5432',
    '--username',
    'postgres',
    '--dbname',
    'postgres',
  ],
  /** `psql` over the container's local socket; the script comes on standard input. */
  psql: (id: string, application: string): string[] => {
    if (!holderNamePattern.test(application) && application !== 'temrax-status')
      throw new Error('invalid-application-name');
    return [
      'container',
      'exec',
      '--interactive',
      '--env',
      'PGAPPNAME=' + application,
      checkedId(id),
      'psql',
      '--no-psqlrc',
      '--quiet',
      '--no-align',
      '--tuples-only',
      '--set',
      'ON_ERROR_STOP=1',
      '--username',
      'postgres',
      '--dbname',
      'postgres',
      '--file',
      '-',
    ];
  },
} as const;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}
function stringRecord(value: unknown): Readonly<Record<string, string>> | null {
  if (value === null) return {};
  if (!isRecord(value)) return null;
  const result: Record<string, string> = {};
  for (const [key, item] of Object.entries(value)) {
    if (typeof item !== 'string') return null;
    result[key] = item;
  }
  return result;
}
function strings(value: unknown): readonly string[] | null {
  if (value === null) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return null;
  return value as string[];
}
/** One JSON text followed by one line feed, nothing else. */
function oneLine(text: string): Json {
  if (!text.endsWith('\n') || text.indexOf('\n') !== text.length - 1)
    throw new Error('not-one-line');
  return readJson(text.slice(0, -1)) as Json;
}

/** What `docker version` says: the pinned client API version and a Linux daemon. */
export interface DockerVersion {
  readonly clientApi: string;
  readonly serverOs: string;
}
export function readVersion(stdout: string): DockerVersion {
  const value = oneLine(stdout);
  if (!isRecord(value)) throw new Error('version-shape');
  const client = own(value, 'Client');
  const server = own(value, 'Server');
  if (!isRecord(client) || !isRecord(server)) throw new Error('version-shape');
  const clientApi = own(client, 'ApiVersion');
  const serverOs = own(server, 'Os');
  if (typeof clientApi !== 'string' || typeof serverOs !== 'string')
    throw new Error('version-shape');
  return { clientApi, serverOs };
}

/** The container answers of one API version: list lines and the inspected container. */
export interface ContainerAnswers {
  /** The id of the container named exactly `container`, or `null` when none is. */
  listed(stdout: string, container: string): string | null;
  inspected(stdout: string, id: string): InspectedContainer;
}
export interface InspectedContainer {
  readonly id: string;
  readonly name: string;
  readonly image: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly env: readonly string[];
  readonly state: string;
  readonly ports: Readonly<Record<string, readonly { HostIp: string; HostPort: string }[]>>;
}

const api144: ContainerAnswers = {
  listed(stdout, container) {
    if (stdout === '') return null;
    if (!stdout.endsWith('\n')) throw new Error('list-shape');
    let found: string | null = null;
    for (const line of stdout.slice(0, -1).split('\n')) {
      const value = readJson(line);
      if (!isRecord(value)) throw new Error('list-shape');
      const id = own(value, 'ID');
      const names = own(value, 'Names');
      if (typeof id !== 'string' || !idPattern.test(id) || typeof names !== 'string')
        throw new Error('list-shape');
      // A row whose names do not read is never taken for another container.
      if (!names.split(',').every((name) => listedNamePattern.test(name)))
        throw new Error('list-shape');
      if (!names.split(',').includes(container)) continue;
      if (found !== null) throw new Error('list-twice');
      found = id;
    }
    return found;
  },
  inspected(stdout, id) {
    const value = oneLine(stdout);
    if (!isRecord(value)) throw new Error('inspect-shape');
    const config = own(value, 'Config');
    const state = own(value, 'State');
    const host = own(value, 'HostConfig');
    if (!isRecord(config) || !isRecord(state) || !isRecord(host)) throw new Error('inspect-shape');
    const inspectedId = own(value, 'Id');
    const name = own(value, 'Name');
    const image = own(config, 'Image');
    const labels = stringRecord(own(config, 'Labels'));
    const env = strings(own(config, 'Env'));
    const status = own(state, 'Status');
    const bindings = own(host, 'PortBindings');
    if (
      inspectedId !== id ||
      typeof name !== 'string' ||
      typeof image !== 'string' ||
      labels === null ||
      env === null ||
      typeof status !== 'string' ||
      !(bindings === null || isRecord(bindings))
    )
      throw new Error('inspect-shape');
    const ports: Record<string, { HostIp: string; HostPort: string }[]> = {};
    for (const [port, list] of Object.entries(bindings ?? {})) {
      if (list === null) {
        ports[port] = [];
        continue;
      }
      if (!Array.isArray(list)) throw new Error('inspect-shape');
      ports[port] = list.map((item: unknown) => {
        if (!isRecord(item) || Object.keys(item).sort().join() !== 'HostIp,HostPort')
          throw new Error('inspect-shape');
        const hostIp = own(item, 'HostIp');
        const hostPort = own(item, 'HostPort');
        if (typeof hostIp !== 'string' || typeof hostPort !== 'string')
          throw new Error('inspect-shape');
        return { HostIp: hostIp, HostPort: hostPort };
      });
    }
    return { id, name, image, labels, env, state: status, ports };
  },
};

const containerFormats: readonly ExternalFormat<ContainerAnswers>[] = [
  { version: dockerApiVersion, decode: () => api144 },
];

/** The answer readers of the observed API version; an unregistered version refuses. */
export function containerAnswers(version: DockerVersion): ContainerAnswers {
  return decodeExternalFormat({ version: version.clientApi }, '', containerFormats);
}

/** How the inspected container compares with the configured resource. */
export type ContainerFit =
  | {
      readonly fit: 'own';
      readonly running: boolean;
      readonly state: string;
    }
  | { readonly fit: 'foreign' };

/**
 * The container is the adapter's own shared container for `resource` only when its name, image,
 * labels, published port and password entry are exactly what `create` gives; anything else is
 * foreign and never started, changed or removed.
 */
export function fitOf(
  container: InspectedContainer,
  resource: PostgresDockerResource,
): ContainerFit {
  const foreign = { fit: 'foreign' } as const;
  if (container.name !== '/' + resource.container || container.image !== resource.image)
    return foreign;
  for (const [key, value] of Object.entries(ownLabels))
    if (!Object.hasOwn(container.labels, key) || container.labels[key] !== value) return foreign;
  const ports = Object.keys(container.ports);
  const binding = Object.hasOwn(container.ports, '5432/tcp')
    ? container.ports['5432/tcp']
    : undefined;
  if (
    ports.length !== 1 ||
    binding === undefined ||
    binding.length !== 1 ||
    binding[0]!.HostIp !== '127.0.0.1' ||
    binding[0]!.HostPort !== String(resource.port)
  )
    return foreign;
  const passwords = container.env.filter((entry) => entry.startsWith('POSTGRES_PASSWORD='));
  if (
    passwords.length !== 1 ||
    container.env.some((entry) => /^POSTGRES_(?:USER|DB)=/u.test(entry))
  )
    return foreign;
  // The superuser's password is checked for the form create gives and never read further.
  if (!passwordPattern.test(passwords[0]!.slice('POSTGRES_PASSWORD='.length))) return foreign;
  return { fit: 'own', running: container.state === 'running', state: container.state };
}
