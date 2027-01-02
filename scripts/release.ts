import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  globSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  KEEPER_RUNTIME,
  KEEPER_SCRIPT,
  type PinnedFile,
  type RuntimePin,
} from '../packages/supervisor/src/windows/runtime-pin.ts';
import { buildPackage, type BuildRecord } from './build-package.ts';
import type { BuiltPackages } from './built-package-hooks.ts';
import { install as installRuntime, runtimeProblems } from './keeper-runtime.ts';
import { TIMES_FILE, UNKNOWN_MS, readTimes } from './ci/test-parts.ts';
import { checkWorkflows } from './release-workflows.ts';
import { linuxFiles, linuxProblems, zigCompiler } from './linux-keeper.ts';
import { buildDarwinKeepers } from './macos-keeper.ts';
import { darwinKeeperSource } from '../packages/supervisor/src/darwin/keeper-source.ts';
import { darwinKeepers } from '../packages/supervisor/src/darwin/pins.ts';

// Release tooling. Verbs (each builds its own argument vectors; nothing is passed through):
//   pack --out <dir>              build, pack and check the release set; write <dir>/release.json
//   publish --from <dir> [--dry-run]
//                                 check every tarball against release.json and the registry, then
//                                 npm publish each one the registry does not hold yet
//   suite --from <dir> --part <k>/<n>
//                                 run part k of n of the shipped packages' tests against the
//                                 packed tarballs; the n parts together run every test file once
//   check-tag <tag>               refuse a tag that must not publish the workspace as it stands
//   check-candidate <tag>         refuse a release-candidate tag whose final tag would be refused
//   check-workflows               check the release and CI workflows against the release rules
//   version <x.y.z>               set the release set to one version for a release pull request

const root = fileURLToPath(new URL('../', import.meta.url));
export const REPOSITORY_URL = 'git+https://github.com/temrax/temrax.git';
export const HOMEPAGE_URL = 'https://github.com/temrax/temrax#readme';
export const BUGS_URL = 'https://github.com/temrax/temrax/issues';
/** The release set is these packages plus every workspace package they depend on. */
export const RELEASE_ROOTS: readonly string[] = ['temrax', '@temrax/router'];
/** The CLI name of REQ-DIST-002; no other package ships a binary. */
export const CLI = { package: 'temrax', bin: 'temrax' } as const;
/** npm's documented minimum for trusted publishing. */
export const MINIMUM_NPM = '11.5.1';
/** Dependencies that must never ship as a core dependency (REQ-DIST-004). */
const EXCLUDED_DEPENDENCIES = ['typescript', 'playwright'];
/** The platform packages of record 0017 decision 13, the only optional dependencies. */
const PLATFORM_PACKAGE = /^@temrax\/keeper-[a-z0-9]+-[a-z0-9]+$/u;
const windows = process.platform === 'win32';

type DarwinArch = keyof typeof darwinKeepers;
export type PlatformPins =
  { readonly script: PinnedFile; readonly runtime: RuntimePin } | { readonly darwin: DarwinArch };

export const RUNTIME_FOLDER = 'runtime';
/** Fail closed on an unrecognized platform. Never infer a digest from package contents. */
export const PLATFORM_PINS: ReadonlyMap<string, PlatformPins> = new Map<string, PlatformPins>([
  ['@temrax/keeper-win32-x64', { script: KEEPER_SCRIPT, runtime: KEEPER_RUNTIME }],
  ['@temrax/keeper-darwin-arm64', { darwin: 'arm64' }],
  ['@temrax/keeper-darwin-x64', { darwin: 'x64' }],
]);
export const platformFiles = (pins: PlatformPins): string[] =>
  'darwin' in pins ? ['dist'] : ['dist', pins.script.name, RUNTIME_FOLDER];

type Dependencies = Record<string, string>;
export interface Manifest {
  readonly name: string;
  readonly version: string;
  readonly description?: string;
  readonly private?: boolean;
  readonly license?: string;
  readonly homepage?: string;
  readonly bugs?: { readonly url?: string };
  readonly keywords?: readonly string[];
  readonly repository?: {
    readonly type?: string;
    readonly url?: string;
    readonly directory?: string;
  };
  readonly engines?: { readonly node?: string };
  readonly os?: readonly string[];
  readonly cpu?: readonly string[];
  readonly scripts?: Readonly<Record<string, string>>;
  readonly dependencies?: Dependencies;
  readonly peerDependencies?: Dependencies;
  readonly optionalDependencies?: Dependencies;
  readonly devDependencies?: Dependencies;
  readonly bundleDependencies?: unknown;
  readonly bundledDependencies?: unknown;
  readonly exports?: Record<string, unknown>;
  readonly bin?: Record<string, string> | string;
  readonly files?: readonly string[];
  readonly publishConfig?: { readonly access?: string; readonly exports?: Record<string, unknown> };
}

export interface WorkspacePackage {
  readonly folder: string;
  readonly directory: string;
  readonly manifest: Manifest;
}

export interface PackedPackage {
  readonly folder: string;
  readonly name: string;
  readonly version: string;
  readonly private: boolean;
  readonly tarball: string;
  readonly sha512: string;
  readonly files: readonly string[];
  readonly entries: readonly string[];
  readonly build: BuildRecord | PlatformRecord;
}

/** The verified executable or the pinned Windows runtime and its script. */
export type PlatformRecord =
  | { readonly folder: string; readonly darwin: DarwinArch; readonly sha256: string }
  | {
      readonly folder: string;
      readonly runtime: string;
      readonly archive: { readonly name: string; readonly sha256: string };
      readonly files: number;
      readonly script: { readonly name: string; readonly sha256: string };
    };

export interface ReleaseManifest {
  readonly format: 1;
  readonly packages: readonly PackedPackage[];
}

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

export function readWorkspace(workspaceRoot: string): WorkspacePackage[] {
  const packages = join(workspaceRoot, 'packages');
  return readdirSync(packages, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(packages, entry.name, 'package.json')),
    )
    .map((entry) => ({
      folder: entry.name,
      directory: join(packages, entry.name),
      manifest: readJson<Manifest>(join(packages, entry.name, 'package.json')),
    }))
    .sort((a, b) => a.folder.localeCompare(b.folder));
}

const isWorkspaceSpec = (spec: string): boolean => spec.startsWith('workspace:');

/** The workspace packages a manifest depends on, ordinary and optional (a platform package). */
function workspaceDependencies(manifest: Manifest): string[] {
  return [
    ...Object.entries(manifest.dependencies ?? {}),
    ...Object.entries(manifest.optionalDependencies ?? {}),
  ]
    .filter(([, spec]) => isWorkspaceSpec(spec))
    .map(([dependency]) => dependency);
}

/**
 * The release roots and their workspace dependencies, ordinary and optional, every package after
 * its dependencies. An optional dependency is a platform package: npm installs it only where its
 * `os` and `cpu` match, so a release that left it out would install without its keeper.
 */
export function releaseSet(workspace: readonly WorkspacePackage[]): WorkspacePackage[] {
  const byName = new Map(workspace.map((entry) => [entry.manifest.name, entry]));
  const wanted = new Set<string>();
  const visit = (name: string): void => {
    if (wanted.has(name)) return;
    const entry = byName.get(name);
    if (entry === undefined)
      throw new Error(`The release set needs ${name}, which is not in the workspace`);
    wanted.add(name);
    for (const dependency of workspaceDependencies(entry.manifest)) visit(dependency);
  };
  for (const name of RELEASE_ROOTS) visit(name);
  const ordered: WorkspacePackage[] = [];
  const placed = new Set<string>();
  while (ordered.length < wanted.size) {
    const ready = [...wanted]
      .filter((name) => !placed.has(name))
      .filter((name) =>
        workspaceDependencies((byName.get(name) as WorkspacePackage).manifest).every((dependency) =>
          placed.has(dependency),
        ),
      )
      .sort();
    if (ready.length === 0) throw new Error('The release set has a dependency cycle');
    for (const name of ready) {
      placed.add(name);
      ordered.push(byName.get(name) as WorkspacePackage);
    }
  }
  return ordered;
}

const EXACT_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const WORKSHOP_TERMS = /\b(?:REQ-[A-Z]+-\d+|Claim\s+\d+|Phase\s+P\d+|record\s+00\d+)\b/iu;
const KEYWORD = /^[a-z0-9][a-z0-9-]*$/u;
const MAX_DESCRIPTION_LENGTH = 200;

function descriptionProblems(name: string, description: string | undefined): string[] {
  if (typeof description !== 'string' || description.length === 0)
    return [`${name}: description must be a non-empty string`];
  if (description !== description.trim() || /[\r\n]/u.test(description))
    return [`${name}: description must be a single trimmed line`];
  if (description.length > MAX_DESCRIPTION_LENGTH)
    return [`${name}: description must be at most ${MAX_DESCRIPTION_LENGTH} characters`];
  if (WORKSHOP_TERMS.test(description))
    return [`${name}: description must not name internal workshop terms`];
  return [];
}

function keywordsValid(keywords: readonly string[] | undefined): boolean {
  return (
    Array.isArray(keywords) &&
    keywords.length > 0 &&
    keywords.every((entry) => typeof entry === 'string' && KEYWORD.test(entry)) &&
    new Set(keywords).size === keywords.length
  );
}

/** Extracts the plain-text opening paragraph of a package README, skipping headings and taglines. */
export function readmeOpeningParagraph(readme: string): string | null {
  const paragraphs = readme
    .replaceAll('\r\n', '\n')
    .split(/\n\s*\n/u)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  const prose = paragraphs.find((part) => !part.startsWith('#') && !/^\*\*[^*]+\*\*$/u.test(part));
  if (prose === undefined) return null;
  const plain = prose
    .replace(/\s+/gu, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .trim();
  return plain.length > 0 ? plain : null;
}

/** Checks that each shipped package has a README whose opening paragraph starts with its description. */
export function checkReadmeDescriptions(set: readonly WorkspacePackage[]): string[] {
  const problems: string[] = [];
  for (const { directory, manifest } of set) {
    const file = join(directory, 'README.md');
    if (!existsSync(file)) {
      problems.push(`${manifest.name}: missing README.md`);
      continue;
    }
    const opening = readmeOpeningParagraph(readFileSync(file, 'utf8'));
    if (opening === null) problems.push(`${manifest.name}: README.md has no opening paragraph`);
    else if (
      typeof manifest.description !== 'string' ||
      manifest.description.length === 0 ||
      (opening !== manifest.description && !opening.startsWith(`${manifest.description} `))
    )
      problems.push(`${manifest.name}: description must match the opening of README.md`);
  }
  return problems;
}

/** Publish fields every shipped manifest must carry; returns one line per problem. */
export function checkManifests(set: readonly WorkspacePackage[], engine: string): string[] {
  const problems: string[] = [];
  const names = new Set(set.map((entry) => entry.manifest.name));
  const versions = new Set(set.map((entry) => entry.manifest.version));
  if (versions.size !== 1)
    problems.push(`release set has more than one version: ${[...versions].join(', ')}`);
  for (const { folder, manifest } of set) {
    const at = manifest.name;
    problems.push(...descriptionProblems(at, manifest.description));
    if (manifest.license !== 'Apache-2.0') problems.push(`${at}: license must be Apache-2.0`);
    if (manifest.homepage !== HOMEPAGE_URL)
      problems.push(`${at}: homepage must be ${HOMEPAGE_URL}`);
    if (manifest.bugs?.url !== BUGS_URL) problems.push(`${at}: bugs.url must be ${BUGS_URL}`);
    if (!keywordsValid(manifest.keywords))
      problems.push(`${at}: keywords must be a non-empty list of distinct lowercase terms`);
    if (
      manifest.repository?.type !== 'git' ||
      manifest.repository.url !== REPOSITORY_URL ||
      manifest.repository.directory !== `packages/${folder}`
    )
      problems.push(`${at}: repository must name ${REPOSITORY_URL} and packages/${folder}`);
    if (manifest.engines?.node !== engine) problems.push(`${at}: engines.node must be ${engine}`);
    if (manifest.publishConfig?.access !== 'public')
      problems.push(`${at}: publishConfig.access must be public`);
    for (const field of ['peerDependencies', 'bundleDependencies', 'bundledDependencies'] as const)
      if (manifest[field] !== undefined) problems.push(`${at}: ${field} are not part of a release`);
    // Only platform packages may be optional. They still ship in lockstep.
    for (const [dependency, spec] of Object.entries(manifest.optionalDependencies ?? {})) {
      if (!PLATFORM_PACKAGE.test(dependency) || spec !== `workspace:${manifest.version}`)
        problems.push(
          `${at}: an optional dependency must be a platform package pinned as workspace:${manifest.version}`,
        );
      else if (!names.has(dependency))
        problems.push(`${at}: ${dependency} is not in the release set`);
    }
    if (PLATFORM_PACKAGE.test(at)) problems.push(...platformManifestProblems(manifest));
    for (const [dependency, spec] of Object.entries(manifest.dependencies ?? {})) {
      if (EXCLUDED_DEPENDENCIES.includes(dependency))
        problems.push(`${at}: ${dependency} must not be a core dependency`);
      if (isWorkspaceSpec(spec)) {
        if (!names.has(dependency)) problems.push(`${at}: ${dependency} is not in the release set`);
        if (spec !== `workspace:${manifest.version}`)
          problems.push(`${at}: ${dependency} must be pinned as workspace:${manifest.version}`);
      } else if (!EXACT_VERSION.test(spec))
        problems.push(`${at}: ${dependency} must be pinned to an exact version`);
    }
    const binaries =
      manifest.bin === undefined
        ? []
        : typeof manifest.bin === 'string'
          ? [manifest.name]
          : Object.keys(manifest.bin);
    const expected = manifest.name === CLI.package ? [CLI.bin] : [];
    if (JSON.stringify(binaries) !== JSON.stringify(expected))
      problems.push(
        `${at}: binaries must be [${expected.join(', ')}], found [${binaries.join(', ')}]`,
      );
  }
  if (!names.has(CLI.package)) problems.push(`release set lacks the CLI package ${CLI.package}`);
  return problems;
}

/**
 * A platform package ships its licence files and a pinned keeper for one target.
 */
function platformManifestProblems(manifest: Manifest): string[] {
  const at = manifest.name;
  const pins = PLATFORM_PINS.get(at);
  if (pins === undefined) return [`${at}: a platform package without pins in this release`];
  const problems: string[] = [];
  if (JSON.stringify(manifest.files) !== JSON.stringify(platformFiles(pins)))
    problems.push(`${at}: files must be ${JSON.stringify(platformFiles(pins))}`);
  const [, system, architecture] = /^@temrax\/keeper-([a-z0-9]+)-([a-z0-9]+)$/u.exec(at) ?? [];
  if (JSON.stringify(manifest.os) !== JSON.stringify([system]))
    problems.push(`${at}: os must be ["${system}"]`);
  if (JSON.stringify(manifest.cpu) !== JSON.stringify([architecture]))
    problems.push(`${at}: cpu must be ["${architecture}"]`);
  for (const field of ['dependencies', 'optionalDependencies'] as const)
    if (Object.keys(manifest[field] ?? {}).length > 0)
      problems.push(`${at}: a platform package has no ${field}`);
  return problems;
}

const RELEASE_TAG = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;

/** A tag publishes only a final version that the whole release set and the changelog carry. */
export function checkTag(
  tag: string,
  set: readonly WorkspacePackage[],
  changelog: string,
): string[] {
  const match = RELEASE_TAG.exec(tag);
  if (match === null)
    return [`${JSON.stringify(tag)} is not a release tag of the form v<major>.<minor>.<patch>`];
  const version = match[1] as string;
  const problems: string[] = [];
  if (version === '0.0.0') problems.push('0.0.0 is the unreleased workspace version');
  for (const { manifest } of set) {
    if (manifest.version !== version)
      problems.push(`${manifest.name} is ${manifest.version}, not ${version}`);
    if (manifest.private === true) problems.push(`${manifest.name} is private`);
  }
  const heading = new RegExp(`^## \\[?${version.replaceAll('.', '\\.')}\\]?(?:\\s|$)`, 'm');
  if (!heading.test(changelog)) problems.push(`CHANGELOG.md has no section for ${version}`);
  return problems;
}

const CANDIDATE_TAG = /^(v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-rc\.([1-9]\d*)$/;

/**
 * A release-candidate tag `v<x.y.z>-rc.<n>` runs the candidate path only. It is accepted where the
 * final tag `v<x.y.z>` on the same commit would be: the candidate proves what that tag would ship.
 */
export function checkCandidateTag(
  tag: string,
  set: readonly WorkspacePackage[],
  changelog: string,
): string[] {
  const match = CANDIDATE_TAG.exec(tag);
  if (match === null)
    return [
      `${JSON.stringify(tag)} is not a release-candidate tag of the form v<major>.<minor>.<patch>-rc.<n>`,
    ];
  return checkTag(match[1] as string, set, changelog);
}

function walk(directory: string, prefix = ''): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walk(join(directory, entry.name), prefix + entry.name + '/')
      : [prefix + entry.name],
  );
}

/**
 * The files a package's tarball must hold, derived from its sources and manifest alone; for a
 * platform package, its runtime folder holds exactly the pinned runtime files.
 */
export function expectedFiles(directory: string, manifest: Manifest): string[] {
  const files = new Set<string>(['package.json', 'dist/LICENSE', 'dist/NOTICE']);
  if (manifest.name === CLI.package) files.add('dist/src/conda-owner.js');
  if (manifest.name === '@temrax/supervisor') for (const file of linuxFiles) files.add(file);
  for (const name of readdirSync(directory))
    if (/^readme(\.|$)/i.test(name) && statSync(join(directory, name)).isFile()) files.add(name);
  for (const file of walk(join(directory, 'src')))
    if (file.endsWith('.ts') && !file.endsWith('.d.ts')) {
      const stem = 'dist/src/' + file.slice(0, -'.ts'.length);
      files.add(stem + '.js');
      files.add(stem + '.d.ts');
    } else if (file.startsWith('ui/page/')) files.add('dist/src/' + file);
  const pins = PLATFORM_PINS.get(manifest.name);
  if (pins && 'darwin' in pins) files.add('dist/keeper');
  if (pins && 'runtime' in pins) files.add('dist/THIRD-PARTY-NOTICES.txt');
  for (const entry of manifest.files ?? [])
    if (pins !== undefined && 'runtime' in pins && entry === RUNTIME_FOLDER)
      for (const file of pins.runtime.files) files.add(`${RUNTIME_FOLDER}/${file.name}`);
    else if (entry !== 'dist') files.add(entry);
  for (const target of Object.values(manifest.publishConfig?.exports ?? {}))
    if (typeof target === 'string') files.add(target.replace(/^\.\//, ''));
  return [...files].sort();
}

export function compareFiles(actual: readonly string[], expected: readonly string[]): string[] {
  const have = new Set(actual);
  const want = new Set(expected);
  return [
    ...expected.filter((file) => !have.has(file)).map((file) => `missing ${file}`),
    ...actual.filter((file) => !want.has(file)).map((file) => `unexpected ${file}`),
  ];
}

/** The lifecycle scripts npm runs when it installs or prepares a package. */
const INSTALL_SCRIPTS = [
  'preinstall',
  'install',
  'postinstall',
  'preprepare',
  'prepare',
  'postprepare',
];

/** Checks one extracted tarball against its source package. */
export function checkPacked(
  extracted: string,
  source: WorkspacePackage,
  version: string,
): string[] {
  const at = source.manifest.name;
  const problems = compareFiles(
    walk(extracted).sort(),
    expectedFiles(source.directory, source.manifest),
  ).map((line) => `${at}: ${line}`);
  const packed = readJson<Manifest>(join(extracted, 'package.json'));
  if (packed.name !== at || packed.version !== version)
    problems.push(`${at}: packed manifest names ${packed.name}@${packed.version}`);
  if (packed.description !== source.manifest.description)
    problems.push(`${at}: packed description differs from the source manifest`);
  if (packed.homepage !== source.manifest.homepage)
    problems.push(`${at}: packed homepage differs from the source manifest`);
  if (packed.bugs?.url !== source.manifest.bugs?.url)
    problems.push(`${at}: packed bugs.url differs from the source manifest`);
  if (JSON.stringify(packed.keywords ?? []) !== JSON.stringify(source.manifest.keywords ?? []))
    problems.push(`${at}: packed keywords differ from the source manifest`);
  for (const field of ['dependencies', 'optionalDependencies'] as const) {
    const sourceSpecs = source.manifest[field] ?? {};
    const packedSpecs = packed[field] ?? {};
    for (const dependency of new Set([...Object.keys(sourceSpecs), ...Object.keys(packedSpecs)]))
      if (packedSpecs[dependency] !== sourceSpecs[dependency]?.replace(/^workspace:/, ''))
        problems.push(
          `${at}: packed ${field} ${dependency} is ${packedSpecs[dependency] ?? 'missing'}`,
        );
  }
  // A shipped package runs nothing when it is installed; the exact file list keeps out a
  // `binding.gyp`, which npm would build on its own.
  for (const script of INSTALL_SCRIPTS)
    if (packed.scripts?.[script] !== undefined)
      problems.push(`${at}: packed manifest runs the ${script} script on install`);
  if (at === '@temrax/supervisor') problems.push(...linuxProblems(join(extracted, 'dist')));
  const pins = PLATFORM_PINS.get(at);
  if (pins !== undefined) {
    problems.push(...platformManifestProblems(packed));
    problems.push(...platformContentProblems(extracted, pins).map((line) => `${at}: ${line}`));
  }
  const sourceKeys = Object.keys(source.manifest.exports ?? {});
  if (JSON.stringify(Object.keys(packed.exports ?? {})) !== JSON.stringify(sourceKeys))
    problems.push(`${at}: packed exports differ from the source export keys`);
  for (const [key, target] of Object.entries(packed.exports ?? {})) {
    const files =
      typeof target === 'string'
        ? [target]
        : [
            (target as { types?: string }).types ?? '',
            (target as { default?: string }).default ?? '',
          ];
    if (typeof target !== 'string' && !(files[0]?.endsWith('.d.ts') && files[1]?.endsWith('.js')))
      problems.push(`${at}: export ${key} must name a .d.ts and a .js file`);
    // npm ships `package.json` with every package; a platform package exports only that file.
    for (const file of files)
      if (
        !file.startsWith('./dist/') &&
        file !== './package.json' &&
        !(source.manifest.files ?? []).includes(file.replace(/^\.\//, ''))
      )
        problems.push(`${at}: export ${key} points outside the shipped files: ${file}`);
      else if (!existsSync(join(extracted, file)))
        problems.push(`${at}: export ${key} names missing ${file}`);
  }
  if (source.manifest.name === CLI.package) {
    const bin = typeof packed.bin === 'object' ? packed.bin[CLI.bin] : undefined;
    if (
      bin === undefined ||
      !bin.startsWith('./dist/') ||
      !bin.endsWith('.js') ||
      !existsSync(join(extracted, bin))
    )
      problems.push(`${at}: bin ${CLI.bin} must name a shipped .js file`);
    else if (!readFileSync(join(extracted, bin), 'utf8').startsWith('#!/usr/bin/env node\n'))
      problems.push(`${at}: bin ${CLI.bin} lacks its node shebang`);
  }
  return problems;
}

const sha256 = (file: string): string =>
  createHash('sha256').update(readFileSync(file)).digest('hex');

/**
 * The script and runtime of an extracted or prepared platform package, compared byte for byte with
 * the pins: one line per missing, unexpected, changed or irregular file. Empty when they match.
 */
export function platformContentProblems(folder: string, pins: PlatformPins): string[] {
  const problems: string[] = [];
  const expected =
    'darwin' in pins ? { name: 'dist/keeper', sha256: darwinKeepers[pins.darwin] } : pins.script;
  const file = join(folder, expected.name);
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile())
    problems.push(`missing ${expected.name}`);
  else if (sha256(file) !== expected.sha256) problems.push(`changed ${expected.name}`);
  if ('darwin' in pins) return problems;
  const runtime = join(folder, RUNTIME_FOLDER);
  if (!existsSync(runtime) || !lstatSync(runtime).isDirectory())
    return [...problems, `missing ${RUNTIME_FOLDER}`];
  return [
    ...problems,
    ...runtimeProblems(runtime, pins.runtime.files).map((line) =>
      line.replace(' ', ` ${RUNTIME_FOLDER}/`),
    ),
  ];
}

export const tarballName = (name: string, version: string): string =>
  name.replace(/^@/, '').replace('/', '-') + '-' + version + '.tgz';
const TARBALL = /^[a-z0-9][a-z0-9.-]*\.tgz$/;

export function sha512(file: string): string {
  return 'sha512-' + createHash('sha512').update(readFileSync(file)).digest('base64');
}

function run(
  command: 'pnpm' | 'npm' | 'tar',
  args: readonly string[],
  cwd: string,
  capture = false,
): string {
  const viaShell = windows && command !== 'tar';
  const output = execFileSync(
    viaShell ? 'cmd.exe' : command,
    viaShell ? ['/d', '/c', command + '.cmd', ...args] : [...args],
    { cwd, encoding: 'utf8', stdio: capture ? ['ignore', 'pipe', 'inherit'] : 'inherit' },
  );
  return output ?? '';
}

/** Extracts a tarball into `<into>/node_modules/<name>`, where an installed consumer would find it. */
function extract(tarball: string, name: string, into: string): string {
  const target = join(into, 'node_modules', ...name.split('/'));
  mkdirSync(target, { recursive: true });
  // A relative tarball path keeps a drive letter away from tar's host:path syntax.
  const source = relative(target, resolve(tarball)).replaceAll('\\', '/');
  if (isAbsolute(source)) throw new Error(`${tarball} must be on the drive of ${into}`);
  run('tar', ['-xzf', source, '--strip-components', '1'], target);
  return target;
}

function releaseState(): { set: WorkspacePackage[]; engine: string } {
  const engine = readJson<{ engines: { node: string } }>(join(root, 'package.json')).engines.node;
  return { set: releaseSet(readWorkspace(root)), engine };
}

/** Use one clean cross build for both targets. Nothing from an earlier pack is reused. */
async function darwinBuild() {
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-darwin-'));
  try {
    const root = await zigCompiler(scratch);
    const binaries = buildDarwinKeepers(root, scratch, darwinKeeperSource, darwinKeepers);
    return {
      arm64: readFileSync(binaries.arm64),
      x64: readFileSync(binaries.x64),
      license: readFileSync(join(root, 'LICENSE'), 'utf8').replaceAll('\r\n', '\n'),
    };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export async function preparePlatform(
  entry: WorkspacePackage,
  pins: PlatformPins,
  build: () => ReturnType<typeof darwinBuild>,
): Promise<PlatformRecord> {
  if ('runtime' in pins)
    await installRuntime({ target: join(entry.directory, RUNTIME_FOLDER), pin: pins.runtime });
  const output = join(entry.directory, 'dist');
  rmSync(output, { recursive: true, force: true });
  mkdirSync(output);
  for (const file of ['LICENSE', 'NOTICE']) cpSync(join(root, file), join(output, file));
  if ('darwin' in pins) {
    const built = await build();
    writeFileSync(join(output, 'keeper'), built[pins.darwin], { flag: 'wx', mode: 0o755 });
    writeFileSync(join(output, 'NOTICE'), '\n' + built.license, { flag: 'a' });
  } else {
    const supplement = 'THIRD-PARTY-NOTICES.txt';
    cpSync(join(entry.directory, supplement), join(output, supplement));
    writeFileSync(
      join(output, 'NOTICE'),
      '\nThe Windows helper includes CPython ' +
        pins.runtime.version +
        ' and third-party components. See runtime/LICENSE.txt and dist/' +
        supplement +
        ' for the applicable terms.\n',
      { flag: 'a' },
    );
  }
  const problems = platformContentProblems(entry.directory, pins);
  if (problems.length > 0) throw new Error(`${entry.manifest.name}:\n${problems.join('\n')}`);
  if ('darwin' in pins)
    return { folder: entry.folder, darwin: pins.darwin, sha256: darwinKeepers[pins.darwin] };
  return {
    folder: entry.folder,
    runtime: pins.runtime.version,
    archive: { name: pins.runtime.archive.name, sha256: pins.runtime.archive.sha256 },
    files: pins.runtime.files.length,
    script: { name: pins.script.name, sha256: pins.script.sha256 },
  };
}

function buildLine(build: BuildRecord | PlatformRecord): string {
  if ('darwin' in build) return `signed macOS keeper ${build.darwin} (sha256 ${build.sha256})`;
  if ('runtime' in build)
    return (
      `runtime ${build.runtime} from ${build.archive.name} (sha256 ${build.archive.sha256}); ` +
      `${build.files} runtime files and ${build.script.name} equal their pins`
    );
  const how = build.declarationsMatch
    ? `declarations of ${build.checkedWith} equal ${build.referenceVersion}`
    : `declarations of ${build.checkedWith} differ from ${build.referenceVersion} in ${build.differing.join(', ')}`;
  return `built with TypeScript ${build.builtWith}; ${how}`;
}

export function packTarball(entry: WorkspacePackage, tarballs: string, staging: string) {
  // dist was just built and recorded; packing must not rebuild it behind the record.
  run(
    'pnpm',
    ['pack', '--config.ignore-scripts=true', '--pack-destination', tarballs],
    entry.directory,
  );
  const { name, version } = entry.manifest;
  const tarball = tarballName(name, version);
  if (!existsSync(join(tarballs, tarball))) throw new Error(`pnpm did not write ${tarball}`);
  const extracted = extract(join(tarballs, tarball), name, staging);
  return { tarball, extracted };
}

export async function pack(out: string): Promise<ReleaseManifest> {
  const { set, engine } = releaseState();
  const problems = checkManifests(set, engine);
  if (problems.length > 0) throw new Error('Release manifests:\n' + problems.join('\n'));
  rmSync(out, { recursive: true, force: true });
  const tarballs = join(out, 'tarballs');
  const staging = join(out, 'check');
  mkdirSync(tarballs, { recursive: true });
  let darwin: ReturnType<typeof darwinBuild> | undefined;
  const buildMac = () => (darwin ??= darwinBuild());
  const packed: PackedPackage[] = [];
  for (const entry of set) {
    const pins = PLATFORM_PINS.get(entry.manifest.name);
    const build =
      pins === undefined
        ? await buildPackage(entry.directory)
        : await preparePlatform(entry, pins, buildMac);
    const { name, version } = entry.manifest;
    const { tarball, extracted } = packTarball(entry, tarballs, staging);
    const failures = checkPacked(extracted, entry, version);
    if (failures.length > 0) throw new Error('Packed package:\n' + failures.join('\n'));
    packed.push({
      folder: entry.folder,
      name,
      version,
      private: entry.manifest.private === true,
      tarball,
      sha512: sha512(join(tarballs, tarball)),
      files: walk(extracted).sort(),
      entries: entryLines(readJson<Manifest>(join(extracted, 'package.json'))),
      build,
    });
  }
  const unexpected = readdirSync(tarballs).filter(
    (file) => !packed.some((entry) => entry.tarball === file),
  );
  if (unexpected.length > 0) throw new Error(`Unexpected tarballs: ${unexpected.join(', ')}`);
  rmSync(staging, { recursive: true, force: true });
  const manifest: ReleaseManifest = { format: 1, packages: packed };
  writeFileSync(join(out, 'release.json'), JSON.stringify(manifest, null, 2) + '\n');
  for (const entry of packed)
    process.stdout.write(
      `${entry.name}@${entry.version} ${entry.tarball} ${entry.sha512}\n` +
        `  ${buildLine(entry.build)}\n` +
        entry.entries.map((line) => `  ${line}\n`).join('') +
        entry.files.map((file) => `  ${file}\n`).join(''),
    );
  return manifest;
}

/** One line per tarball: its digest, name and version, the record a candidate run keeps. */
export function digestLines(manifest: ReleaseManifest): string[] {
  return manifest.packages.map(
    (entry) => `${entry.sha512}  ${entry.tarball}  ${entry.name}@${entry.version}`,
  );
}

/** Reads release.json and checks every tarball's digest and name before anything uses them. */
export function readRelease(from: string): ReleaseManifest {
  const manifest = readJson<ReleaseManifest>(join(from, 'release.json'));
  if (manifest.format !== 1 || !Array.isArray(manifest.packages) || manifest.packages.length === 0)
    throw new Error('release.json is not a release manifest of format 1');
  const listed = new Set<string>();
  for (const entry of manifest.packages) {
    if (!TARBALL.test(entry.tarball) || entry.tarball !== tarballName(entry.name, entry.version))
      throw new Error(`release.json names an unexpected tarball: ${entry.tarball}`);
    const file = join(from, 'tarballs', entry.tarball);
    if (!existsSync(file) || sha512(file) !== entry.sha512)
      throw new Error(`${entry.tarball} differs from release.json`);
    listed.add(entry.tarball);
  }
  const present = readdirSync(join(from, 'tarballs'));
  if (present.length !== listed.size || present.some((file) => !listed.has(file)))
    throw new Error('The tarball folder holds files that release.json does not list');
  return manifest;
}

export function npmQualifies(version: string): boolean {
  const parse = (text: string) =>
    text
      .trim()
      .split('.')
      .map((part) => Number.parseInt(part, 10));
  const [a = 0, b = 0, c = 0] = parse(version);
  const [x = 0, y = 0, z = 0] = parse(MINIMUM_NPM);
  return a !== x ? a > x : b !== y ? b > y : c >= z;
}

interface NpmDryRun {
  readonly name?: string;
  readonly version?: string;
  readonly files?: readonly { readonly path: string }[];
}

/**
 * npm's `publish --json` report: one package object (npm 11.9), or that object under the
 * package's name as the only key (npm 11.20). Anything else is refused.
 */
export function dryRunReport(output: string, name: string): NpmDryRun {
  const report = JSON.parse(output) as Record<string, unknown>;
  if (typeof report['name'] === 'string') return report as NpmDryRun;
  const keys = Object.keys(report);
  const inner = report[name];
  if (keys.length === 1 && keys[0] === name && typeof inner === 'object' && inner !== null)
    return inner as NpmDryRun;
  throw new Error(`npm's dry-run report for ${name} has an unknown shape`);
}

/** The packed manifest's entry points and binaries, one line each, for the dry-run report. */
export function entryLines(packed: Manifest): string[] {
  const lines = Object.entries(packed.exports ?? {}).map(([key, target]) =>
    typeof target === 'string'
      ? `export ${key} -> ${target}`
      : `export ${key} -> ${Object.entries(target as Record<string, string>)
          .map(([condition, file]) => `${condition} ${file}`)
          .join(', ')}`,
  );
  const bin = typeof packed.bin === 'object' ? packed.bin : {};
  for (const [name, file] of Object.entries(bin)) lines.push(`bin ${name} -> ${file}`);
  return lines;
}

/** What the registry holds for one version of a package. */
export type RegistryState =
  { readonly published: false } | { readonly published: true; readonly integrity: string };

/** The exit status and output of one command. */
export interface CommandAnswer {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const INTEGRITY = /^sha512-[A-Za-z0-9+/]+={0,2}$/;
/**
 * The codes npm names on standard error (`npm error code X`, `npm ERR! code X` in npm 7 to 11).
 * Every line that starts like one counts, whatever its spacing; what follows `code` is its code,
 * so a line that reads otherwise names a code that is not E404.
 */
function stderrCodes(stderr: string): string[] {
  return stderr
    .split('\n')
    .map((line) => /^\s*npm\s+(?:error|ERR!)\s+code\b([\s\S]*)$/u.exec(line)?.[1])
    .filter((rest): rest is string => rest !== undefined)
    .map((rest) => rest.trim() || 'an empty code');
}

function jsonOrUndefined(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * Reads npm's answer to `npm view <name>@<version> dist.integrity --json`. A JSON string is the
 * integrity of the published version; an empty answer (the name exists, the version does not) and
 * npm's E404 (the name does not exist) mean unpublished. Any other answer is refused: a registry
 * that could not be read never counts as one that holds nothing.
 */
export function registryState(answer: CommandAnswer): RegistryState {
  const text = answer.stdout.trim();
  const value = jsonOrUndefined(text);
  if (answer.status === 0 && text === '') return { published: false };
  if (answer.status === 0 && typeof value === 'string' && INTEGRITY.test(value))
    return { published: true, integrity: value };
  if (isNotFound(answer, text, value)) return { published: false };
  throw unreadable(answer, text);
}

function unreadable(answer: CommandAnswer, text: string): Error {
  return new Error(
    `npm view gave no readable answer (exit ${answer.status}): ${(text || answer.stderr.trim()).slice(0, 400)}`,
  );
}

/**
 * Whether npm answered with its E404 and nothing else. Only an exit status counts: npm killed or
 * never started (no status) answered nothing. A failure means "not found" only when every error
 * npm names, on either stream, is E404, and standard output holds nothing but that error.
 */
function isNotFound(answer: CommandAnswer, text: string, value: unknown): boolean {
  const failed = typeof answer.status === 'number' && answer.status !== 0;
  const stdoutCode = (value as { error?: { code?: unknown } } | undefined)?.error?.code;
  const stdoutHolds = text === '' ? 'nothing' : stdoutCode === undefined ? 'other' : 'error';
  const codes = new Set([
    ...(stdoutHolds === 'error' ? [String(stdoutCode)] : []),
    ...stderrCodes(answer.stderr),
  ]);
  return failed && stdoutHolds !== 'other' && codes.size === 1 && codes.has('E404');
}

/** Whether the registry holds a package name at all, whatever versions it has. */
export type NameState = 'known' | 'unknown';

/**
 * Reads npm's answer to `npm view <name> name --json`. The name itself as a JSON string means the
 * registry holds it; npm's E404 and nothing else means it does not. Any other answer is refused:
 * a registry that could not be read never counts as one that does not know the name, or the new
 * names would be published by hand twice.
 */
export function nameState(answer: CommandAnswer, name: string): NameState {
  const text = answer.stdout.trim();
  const value = jsonOrUndefined(text);
  if (answer.status === 0 && value === name) return 'known';
  if (isNotFound(answer, text, value)) return 'unknown';
  throw unreadable(answer, text);
}

/**
 * The packages whose name the registry does not know, in release order: the ones that cannot be
 * published through a trusted publisher yet, because npm only configures one for an existing
 * name.
 */
export function newNamePackages(
  manifest: ReleaseManifest,
  states: ReadonlyMap<string, NameState>,
): PackedPackage[] {
  const missing = manifest.packages.filter((entry) => !states.has(entry.name));
  if (missing.length > 0)
    throw new Error(
      `The registry was not asked for: ${missing.map((entry) => entry.name).join(', ')}`,
    );
  return manifest.packages.filter((entry) => states.get(entry.name) === 'unknown');
}

/**
 * The packages a publication still owes, in release order: those the registry does not hold. A
 * version the registry holds with the tarball's digest was published before (a half-finished
 * publication resumed); one it holds with another digest refuses the whole publication.
 */
export function pendingPackages(
  manifest: ReleaseManifest,
  states: ReadonlyMap<string, RegistryState>,
): PackedPackage[] {
  const problems: string[] = [];
  const pending: PackedPackage[] = [];
  for (const entry of manifest.packages) {
    const state = states.get(entry.name);
    if (state === undefined) problems.push(`${entry.name}: the registry was not asked`);
    else if (!state.published) pending.push(entry);
    else if (state.integrity !== entry.sha512)
      problems.push(
        `${entry.name}@${entry.version} is on npm with ${state.integrity}, not the checked ${entry.sha512}`,
      );
  }
  if (problems.length > 0) throw new Error('The registry differs:\n' + problems.join('\n'));
  return pending;
}

function npmView(entry: PackedPackage, cwd: string): CommandAnswer {
  return npmViewOf(['view', `${entry.name}@${entry.version}`, 'dist.integrity', '--json'], cwd);
}

function npmViewOf(args: string[], cwd: string): CommandAnswer {
  const result = spawnSync(
    windows ? 'cmd.exe' : 'npm',
    windows ? ['/d', '/c', 'npm.cmd', ...args] : args,
    { cwd, encoding: 'utf8', timeout: 120_000 },
  );
  if (result.error !== undefined) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** Asks the registry for every package of the release, before anything is published. */
function registryStates(manifest: ReleaseManifest, cwd: string): Map<string, RegistryState> {
  return new Map(
    manifest.packages.map((entry) => [entry.name, registryState(npmView(entry, cwd))]),
  );
}

/** Asks the registry whether it holds each name of the release at all. */
function nameStates(manifest: ReleaseManifest, cwd: string): Map<string, NameState> {
  return new Map(
    manifest.packages.map((entry) => [
      entry.name,
      nameState(npmViewOf(['view', entry.name, 'name', '--json'], cwd), entry.name),
    ]),
  );
}

export function publish(from: string, dryRun: boolean, newNamesOnly = false): void {
  const manifest = readRelease(from);
  if (!dryRun) {
    const unready = manifest.packages.filter((entry) => entry.private);
    if (unready.length > 0)
      throw new Error(
        `Private packages are never published: ${unready.map((e) => e.name).join(', ')}`,
      );
  }
  const npm = run('npm', ['--version'], from, true).trim();
  if (!npmQualifies(npm))
    throw new Error(`npm ${npm} is older than ${MINIMUM_NPM}, the trusted publishing minimum`);
  process.stdout.write(
    `npm ${npm}${dryRun ? ', dry run: nothing is published' : ''}` +
      `${newNamesOnly ? ', only names the registry does not know' : ''}\n`,
  );
  // New names only: a name that npm holds is left to trusted publishing, whatever versions it has.
  const pending = new Set(
    newNamesOnly
      ? newNamePackages(manifest, nameStates(manifest, from))
      : pendingPackages(manifest, registryStates(manifest, from)),
  );
  for (const entry of manifest.packages) {
    if (!pending.has(entry)) {
      process.stdout.write(
        newNamesOnly
          ? `${entry.name}: the registry holds this name; not published here\n`
          : `${entry.name}@${entry.version}: on npm with the checked digest; not published again\n`,
      );
      continue;
    }
    const args = ['publish', './tarballs/' + entry.tarball, '--json'];
    if (!dryRun) {
      run('npm', args, from);
      continue;
    }
    const report = dryRunReport(run('npm', [...args, '--dry-run'], from, true), entry.name);
    const files = (report.files ?? []).map((file) => file.path).sort();
    const differences = compareFiles(files, entry.files);
    if (report.name !== entry.name || report.version !== entry.version || differences.length > 0)
      throw new Error(
        `npm would publish something else for ${entry.name}:\n${differences.join('\n')}`,
      );
    process.stdout.write(
      `${entry.name}@${entry.version}: npm would publish the ${files.length} checked files\n` +
        entry.entries.map((line) => `  ${line}\n`).join(''),
    );
  }
}

/** A part of the suite: `<k>/<n>` with 1 <= k <= n <= 16. */
export function parsePart(text: string): { part: number; of: number } {
  const match = /^([1-9][0-9]?)\/([1-9][0-9]?)$/.exec(text);
  const part = Number(match?.[1]);
  const of = Number(match?.[2]);
  if (match === null || part > of || of > 16) throw new Error(`${text} is not a part <k>/<n>`);
  return { part, of };
}

/**
 * Deals the test files into `of` parts by their measured times: longest first, each to the part
 * that is lightest so far, ties to the lower part and the earlier name. Every job of a run reads
 * the same checkout and the same times, so all of them deal alike; each file is in exactly one
 * part. A file without a time counts as UNKNOWN_MS.
 */
export function suiteParts(
  files: readonly string[],
  of: number,
  times: Readonly<Record<string, number>>,
): string[][] {
  const unique = [...new Set(files)].sort();
  const weight = (file: string) => (Object.hasOwn(times, file) ? times[file]! : UNKNOWN_MS);
  const order = [...unique].sort((a, b) => weight(b) - weight(a) || (a < b ? -1 : 1));
  const parts: string[][] = Array.from({ length: of }, () => []);
  const sums = parts.map(() => 0);
  for (const file of order) {
    let lightest = 0;
    for (let at = 1; at < of; at++) if (sums[at]! < sums[lightest]!) lightest = at;
    parts[lightest]!.push(file);
    sums[lightest]! += weight(file);
  }
  return parts.map((part) => part.sort());
}

/** Why the parts are not the test files, each exactly once, or undefined when they are. */
export function suitePartsProblem(
  parts: readonly (readonly string[])[],
  files: readonly string[],
): string | undefined {
  const expected = new Set(files);
  const partOf = new Map<string, number>();
  for (const [at, part] of parts.entries())
    for (const file of part) {
      const earlier = partOf.get(file);
      if (earlier !== undefined) return `${file} is in parts ${earlier} and ${at + 1}`;
      if (!expected.has(file)) return `${file} in part ${at + 1} is not a test file of the suite`;
      partOf.set(file, at + 1);
    }
  for (const file of [...expected].sort()) if (!partOf.has(file)) return `${file} is in no part`;
  const empty = parts.findIndex((part) => part.length === 0);
  if (empty !== -1) return `part ${empty + 1} holds no test file`;
  return undefined;
}

/**
 * The files one part of the suite runs: the test files of the given package folders below
 * `workspaceRoot`, dealt into `of` parts by the measured times there, and the part asked for.
 * Throws when the parts do not hold every file exactly once.
 */
export function suitePartFiles(
  workspaceRoot: string,
  folders: readonly string[],
  part: number,
  of: number,
): { readonly own: string[]; readonly files: string[]; readonly parts: string[][] } {
  const patterns = folders.map((folder) => `packages/${folder}/test/**/*.test.ts`);
  const files = globSync(patterns, { cwd: workspaceRoot })
    .map((file) => file.replaceAll('\\', '/'))
    .sort();
  let times: string | undefined;
  try {
    times = readFileSync(join(workspaceRoot, TIMES_FILE.linux), 'utf8');
  } catch {
    times = undefined;
  }
  const parts = suiteParts(files, of, readTimes(times) ?? {});
  const problem = suitePartsProblem(parts, files);
  if (problem !== undefined)
    throw new Error(`The suite cannot be dealt into ${of} parts: ${problem}`);
  return { own: parts[part - 1]!, files, parts };
}

/**
 * The shipped packages a part must have loaded from their packed files and did not. A package is
 * held where its own tests run; every part must pass, so every package with tests is held once. A
 * package without tests of its own is held in the first part. `loaded` names the modules the test
 * processes resolved to packed files, each as `<folder>/<path>`.
 */
export function unloadedPackages(
  packages: readonly { readonly name: string; readonly folder: string }[],
  files: readonly string[],
  own: readonly string[],
  part: number,
  loaded: Iterable<string>,
): { readonly held: number; readonly missing: string[] } {
  const modules = [...loaded];
  const below = (list: readonly string[], folder: string) =>
    list.some((file) => file.startsWith(`packages/${folder}/test/`));
  const held = packages.filter((entry) =>
    below(files, entry.folder) ? below(own, entry.folder) : part === 1,
  );
  return {
    held: held.length,
    missing: held
      .filter((entry) => !modules.some((module) => module.startsWith(entry.folder + '/')))
      .map((entry) => entry.name),
  };
}

export function suite(from: string, partText: string): void {
  const { part, of } = parsePart(partText);
  const manifest = readRelease(from);
  const consumer = mkdtempSync(join(tmpdir(), 'temrax-built-'));
  try {
    const folders: Record<string, string> = {};
    for (const entry of manifest.packages)
      folders[entry.folder] = extract(join(from, 'tarballs', entry.tarball), entry.name, consumer);
    const built: BuiltPackages = {
      packagesRoot: join(root, 'packages'),
      folders,
      log: join(consumer, 'loads.log'),
    };
    writeFileSync(built.log, '');
    const env = { ...process.env, TEMRAX_BUILT_PACKAGES: JSON.stringify(built) };
    const hooks = pathToFileURL(join(root, 'scripts/built-package-hooks.ts')).href;
    // A platform package ships no module and has no tests of its own: the pack step checked its
    // files against the pins, and the Windows install proof starts its keeper.
    const modular = manifest.packages.filter((entry) => !PLATFORM_PINS.has(entry.name));
    const { own, files, parts } = suitePartFiles(
      root,
      modular.map((entry) => entry.folder),
      part,
      of,
    );
    process.stdout.write(
      `suite part ${part} of ${of}: ${own.length} of ${files.length} test files; the parts hold ` +
        `${parts.map((each) => each.length).join(' + ')} files, each file once\n`,
    );
    execFileSync(process.execPath, ['--import', hooks, '--test', ...own], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    const loads = readFileSync(built.log, 'utf8').split('\n').filter(Boolean);
    const processes = new Set(loads.map((line) => line.split(' ')[0]));
    const modules = new Set(loads.map((line) => line.slice(line.indexOf(' ') + 1)));
    const { held, missing } = unloadedPackages(modular, files, own, part, modules);
    if (missing.length > 0)
      throw new Error(`No module of the packed ${missing.join(', ')} was loaded by the suite`);
    process.stdout.write(
      `suite part ${part} of ${of} on Node ${process.versions.node}: ${modules.size} source modules ` +
        `of ${held} of ${modular.length} packages resolved to their packed files in ` +
        `${processes.size} test processes\n`,
    );
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}

/**
 * Sets every release package to `version`, pins the workspace's ordinary, optional and development
 * dependencies on them to it and drops `private`.
 */
export function setVersion(workspaceRoot: string, version: string): string[] {
  if (!EXACT_VERSION.test(version) || version === '0.0.0')
    throw new Error(`${version} is not a release version`);
  const workspace = readWorkspace(workspaceRoot);
  const names = new Set(releaseSet(workspace).map((entry) => entry.manifest.name));
  const changed: string[] = [];
  for (const entry of workspace) {
    const file = join(entry.directory, 'package.json');
    const manifest = readJson<Record<string, unknown> & Manifest>(file);
    const next: Record<string, unknown> = { ...manifest };
    if (names.has(manifest.name)) {
      next['version'] = version;
      delete next['private'];
    }
    for (const field of ['dependencies', 'optionalDependencies', 'devDependencies'] as const) {
      const specs = manifest[field];
      if (specs !== undefined)
        next[field] = Object.fromEntries(
          Object.entries(specs).map(([name, spec]) => [
            name,
            names.has(name) && isWorkspaceSpec(spec) ? `workspace:${version}` : spec,
          ]),
        );
    }
    const text = JSON.stringify(next, null, 2) + '\n';
    if (text !== readFileSync(file, 'utf8')) {
      writeFileSync(file, text);
      changed.push(`packages/${entry.folder}/package.json`);
    }
  }
  return changed;
}

interface Invocation {
  readonly verb: string;
  readonly directory: string;
  readonly argument: string;
  readonly dryRun: boolean;
  readonly newNamesOnly: boolean;
  readonly part: string;
}

const USAGE: Readonly<Record<string, string>> = {
  pack: '--out <dir>',
  publish: '--from <dir> [--dry-run] [--new-names-only]',
  suite: '--from <dir> --part <k>/<n>',
  digests: '--from <dir>',
  'check-tag': '<tag>',
  'check-candidate': '<tag>',
  'check-workflows': '',
  version: '<x.y.z>',
};

/** Accepts exactly the forms in USAGE; anything else is refused. */
export function parseArguments(args: readonly string[]): Invocation {
  const [verb = '', ...rest] = args;
  const usage = USAGE[verb];
  const refuse = (): never => {
    throw new Error(
      `Usage: release.ts ${Object.entries(USAGE)
        .map(([v, u]) => `${v} ${u}`.trim())
        .join(' | ')}`,
    );
  };
  if (usage === undefined) return refuse();
  const directoryFlag = usage.startsWith('--out')
    ? '--out'
    : usage.startsWith('--from')
      ? '--from'
      : undefined;
  let directory = '';
  let argument = '';
  let dryRun = false;
  let newNamesOnly = false;
  let part = '';
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index] as string;
    if (directoryFlag !== undefined && arg === directoryFlag && directory === '') {
      const value = rest[++index];
      if (value === undefined || value.startsWith('-') || value === '') return refuse();
      directory = value;
    } else if (verb === 'suite' && arg === '--part' && part === '') {
      const value = rest[++index];
      if (value === undefined) return refuse();
      // Only a part that exists: `0/4` and `5/4` are refused here, not when the tests would start.
      try {
        parsePart(value);
      } catch {
        return refuse();
      }
      part = value;
    } else if (verb === 'publish' && arg === '--dry-run' && !dryRun) dryRun = true;
    else if (verb === 'publish' && arg === '--new-names-only' && !newNamesOnly) newNamesOnly = true;
    else if (usage.startsWith('<') && !arg.startsWith('-') && argument === '') argument = arg;
    else return refuse();
  }
  if (
    (directoryFlag !== undefined && directory === '') ||
    (usage.startsWith('<') && argument === '') ||
    (verb === 'suite' && part === '')
  )
    return refuse();
  return { verb, directory, argument, dryRun, newNamesOnly, part };
}

async function main(args: readonly string[]): Promise<void> {
  const { verb, directory, argument, dryRun, newNamesOnly, part } = parseArguments(args);
  switch (verb) {
    case 'pack':
      await pack(resolve(directory));
      return;
    case 'publish':
      publish(resolve(directory), dryRun, newNamesOnly);
      return;
    case 'suite':
      suite(resolve(directory), part);
      return;
    case 'digests':
      for (const line of digestLines(readRelease(resolve(directory))))
        process.stdout.write(line + '\n');
      return;
    case 'check-tag': {
      const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
      const problems = checkTag(argument, releaseState().set, changelog);
      if (problems.length > 0)
        throw new Error('This tag must not publish:\n' + problems.join('\n'));
      process.stdout.write(`${argument} may publish\n`);
      return;
    }
    case 'check-candidate': {
      const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
      const problems = checkCandidateTag(argument, releaseState().set, changelog);
      if (problems.length > 0)
        throw new Error('This tag is no release candidate:\n' + problems.join('\n'));
      process.stdout.write(`${argument} is a release candidate; it publishes nothing\n`);
      return;
    }
    case 'check-workflows': {
      const problems = checkWorkflows((file) =>
        readFileSync(join(root, '.github/workflows', file), 'utf8'),
      );
      if (problems.length > 0) throw new Error('Workflows:\n' + problems.join('\n'));
      process.stdout.write(
        'release.yml, release-candidate.yml and ci.yml follow the release rules\n',
      );
      return;
    }
    case 'version':
      for (const file of setVersion(root, argument)) process.stdout.write(`set ${file}\n`);
      process.stdout.write(
        'Next: pnpm install --lockfile-only, then a CHANGELOG.md section for the version\n',
      );
      return;
  }
}

if (import.meta.main) {
  try {
    await main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`release: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
