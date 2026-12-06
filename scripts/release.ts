import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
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
import { buildPackage, type BuildRecord } from './build-package.ts';
import type { BuiltPackages } from './built-package-hooks.ts';

// Release tooling. Verbs (each builds its own argument vectors; nothing is passed through):
//   pack --out <dir>              build, pack and check the release set; write <dir>/release.json
//   publish --from <dir> [--dry-run]
//                                 check every tarball against release.json, then npm publish each
//   suite --from <dir>            run the shipped packages' tests against the packed tarballs
//   check-tag <tag>               refuse a tag that must not publish the workspace as it stands
//   check-workflows               check the release and CI workflows against the release rules
//   version <x.y.z>               set the release set to one version for a release pull request

const root = fileURLToPath(new URL('../', import.meta.url));
export const REPOSITORY_URL = 'git+https://github.com/temrax/temrax.git';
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

type Dependencies = Record<string, string>;
export interface Manifest {
  readonly name: string;
  readonly version: string;
  readonly private?: boolean;
  readonly license?: string;
  readonly repository?: {
    readonly type?: string;
    readonly url?: string;
    readonly directory?: string;
  };
  readonly engines?: { readonly node?: string };
  readonly dependencies?: Dependencies;
  readonly peerDependencies?: Dependencies;
  readonly optionalDependencies?: Dependencies;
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
  readonly build: BuildRecord;
}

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

/** The release roots and their workspace dependencies, every package after its dependencies. */
export function releaseSet(workspace: readonly WorkspacePackage[]): WorkspacePackage[] {
  const byName = new Map(workspace.map((entry) => [entry.manifest.name, entry]));
  const wanted = new Set<string>();
  const visit = (name: string): void => {
    if (wanted.has(name)) return;
    const entry = byName.get(name);
    if (entry === undefined)
      throw new Error(`The release set needs ${name}, which is not in the workspace`);
    wanted.add(name);
    for (const [dependency, spec] of Object.entries(entry.manifest.dependencies ?? {}))
      if (isWorkspaceSpec(spec)) visit(dependency);
  };
  for (const name of RELEASE_ROOTS) visit(name);
  const ordered: WorkspacePackage[] = [];
  const placed = new Set<string>();
  while (ordered.length < wanted.size) {
    const ready = [...wanted]
      .filter((name) => !placed.has(name))
      .filter((name) =>
        Object.entries(byName.get(name)?.manifest.dependencies ?? {}).every(
          ([dependency, spec]) => !isWorkspaceSpec(spec) || placed.has(dependency),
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

/** Publish fields every shipped manifest must carry; returns one line per problem. */
export function checkManifests(set: readonly WorkspacePackage[], engine: string): string[] {
  const problems: string[] = [];
  const names = new Set(set.map((entry) => entry.manifest.name));
  const versions = new Set(set.map((entry) => entry.manifest.version));
  if (versions.size !== 1)
    problems.push(`release set has more than one version: ${[...versions].join(', ')}`);
  for (const { folder, manifest } of set) {
    const at = manifest.name;
    if (manifest.license !== 'Apache-2.0') problems.push(`${at}: license must be Apache-2.0`);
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
    // The one optional dependency a release knows: a platform package of record 0017 decision 13
    // (`@temrax/keeper-<platform>`), pinned to the release's version. Packing those packages is a
    // step of its own; until it exists, npm skips an optional package it cannot find.
    for (const [dependency, spec] of Object.entries(manifest.optionalDependencies ?? {}))
      if (!PLATFORM_PACKAGE.test(dependency) || spec !== `workspace:${manifest.version}`)
        problems.push(
          `${at}: an optional dependency must be a platform package pinned as workspace:${manifest.version}`,
        );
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

function walk(directory: string, prefix = ''): string[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walk(join(directory, entry.name), prefix + entry.name + '/')
      : [prefix + entry.name],
  );
}

/** The files a package's tarball must hold, derived from its sources and manifest alone. */
export function expectedFiles(directory: string, manifest: Manifest): string[] {
  const files = new Set<string>(['package.json', 'dist/LICENSE', 'dist/NOTICE']);
  for (const name of readdirSync(directory))
    if (/^readme(\.|$)/i.test(name) && statSync(join(directory, name)).isFile()) files.add(name);
  for (const file of walk(join(directory, 'src')))
    if (file.endsWith('.ts') && !file.endsWith('.d.ts')) {
      const stem = 'dist/src/' + file.slice(0, -'.ts'.length);
      files.add(stem + '.js');
      files.add(stem + '.d.ts');
    }
  for (const entry of manifest.files ?? []) if (entry !== 'dist') files.add(entry);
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
  for (const [dependency, spec] of Object.entries(packed.dependencies ?? {}))
    if (spec !== source.manifest.dependencies?.[dependency]?.replace(/^workspace:/, ''))
      problems.push(`${at}: packed dependency ${dependency} is ${spec}`);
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
    for (const file of files)
      if (
        !file.startsWith('./dist/') &&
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

export function pack(out: string): ReleaseManifest {
  const { set, engine } = releaseState();
  const problems = checkManifests(set, engine);
  if (problems.length > 0) throw new Error('Release manifests:\n' + problems.join('\n'));
  rmSync(out, { recursive: true, force: true });
  const tarballs = join(out, 'tarballs');
  const staging = join(out, 'check');
  mkdirSync(tarballs, { recursive: true });
  const packed: PackedPackage[] = [];
  for (const entry of set) {
    const build = buildPackage(entry.directory);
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
  for (const entry of packed) {
    const how = entry.build.declarationsMatch
      ? `declarations of ${entry.build.checkedWith} equal ${entry.build.referenceVersion}`
      : `declarations of ${entry.build.checkedWith} differ from ${entry.build.referenceVersion} in ${entry.build.differing.join(', ')}`;
    process.stdout.write(
      `${entry.name}@${entry.version} ${entry.tarball} ${entry.sha512}\n` +
        `  built with TypeScript ${entry.build.builtWith}; ${how}\n` +
        entry.entries.map((line) => `  ${line}\n`).join('') +
        entry.files.map((file) => `  ${file}\n`).join(''),
    );
  }
  return manifest;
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

export function publish(from: string, dryRun: boolean): void {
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
  process.stdout.write(`npm ${npm}${dryRun ? ', dry run: nothing is published' : ''}\n`);
  for (const entry of manifest.packages) {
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

export function suite(from: string): void {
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
    const patterns = manifest.packages.map((entry) => `packages/${entry.folder}/test/**/*.test.ts`);
    execFileSync(process.execPath, ['--import', hooks, '--test', ...patterns], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    const loads = readFileSync(built.log, 'utf8').split('\n').filter(Boolean);
    const processes = new Set(loads.map((line) => line.split(' ')[0]));
    const modules = new Set(loads.map((line) => line.slice(line.indexOf(' ') + 1)));
    for (const entry of manifest.packages)
      if (![...modules].some((module) => module.startsWith(entry.folder + '/')))
        throw new Error(`No module of the packed ${entry.name} was loaded by the suite`);
    process.stdout.write(
      `suite on Node ${process.versions.node}: ${modules.size} source modules of ${manifest.packages.length} ` +
        `packages resolved to their packed files in ${processes.size} test processes\n`,
    );
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}

/** Sets every release package to `version`, pins the workspace to it and drops `private`. */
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
    if (manifest.dependencies !== undefined)
      next['dependencies'] = Object.fromEntries(
        Object.entries(manifest.dependencies).map(([name, spec]) => [
          name,
          names.has(name) && isWorkspaceSpec(spec) ? `workspace:${version}` : spec,
        ]),
      );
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
}

const USAGE: Readonly<Record<string, string>> = {
  pack: '--out <dir>',
  publish: '--from <dir> [--dry-run]',
  suite: '--from <dir>',
  'check-tag': '<tag>',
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
  for (let index = 0; index < rest.length; index++) {
    const arg = rest[index] as string;
    if (directoryFlag !== undefined && arg === directoryFlag && directory === '') {
      const value = rest[++index];
      if (value === undefined || value.startsWith('-') || value === '') return refuse();
      directory = value;
    } else if (verb === 'publish' && arg === '--dry-run' && !dryRun) dryRun = true;
    else if (usage.startsWith('<') && !arg.startsWith('-') && argument === '') argument = arg;
    else return refuse();
  }
  if (
    (directoryFlag !== undefined && directory === '') ||
    (usage.startsWith('<') && argument === '')
  )
    return refuse();
  return { verb, directory, argument, dryRun };
}

function main(args: readonly string[]): void {
  const { verb, directory, argument, dryRun } = parseArguments(args);
  switch (verb) {
    case 'pack':
      pack(resolve(directory));
      return;
    case 'publish':
      publish(resolve(directory), dryRun);
      return;
    case 'suite':
      suite(resolve(directory));
      return;
    case 'check-tag': {
      const changelog = readFileSync(join(root, 'CHANGELOG.md'), 'utf8');
      const problems = checkTag(argument, releaseState().set, changelog);
      if (problems.length > 0)
        throw new Error('This tag must not publish:\n' + problems.join('\n'));
      process.stdout.write(`${argument} may publish\n`);
      return;
    }
    case 'check-workflows': {
      const problems = [
        ...checkReleaseWorkflow(readFileSync(join(root, '.github/workflows/release.yml'), 'utf8')),
        ...checkCiWorkflow(readFileSync(join(root, '.github/workflows/ci.yml'), 'utf8')),
      ];
      if (problems.length > 0) throw new Error('Workflows:\n' + problems.join('\n'));
      process.stdout.write('release.yml and ci.yml follow the release rules\n');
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

// ---- Workflow rules -------------------------------------------------------------------------
// The release workflow is checked in one canonical layout: anything the checker does not
// recognise is refused, so a reformatted file needs this checker changed with it.

const PINNED_ACTION = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._/-]+)?@[0-9a-f]{40}$/;
const FORBIDDEN: readonly [RegExp, string][] = [
  [/\bsecrets\./, 'reads a secret'],
  [/NODE_AUTH_TOKEN|NPM_TOKEN|_authToken|registry-url/, 'uses an npm token'],
  [
    /pull_request_target|workflow_run|workflow_dispatch|workflow_call|issue_comment|repository_dispatch/,
    'has an untrusted or manual trigger',
  ],
  [/self-hosted|ubicloud/, 'runs on a runner other than ubuntu-latest'],
  [/\$\{\{\s*github\.(event|head_ref)/, 'expands event data into the workflow'],
  [/provenance-file|--no-provenance|NPM_CONFIG_PROVENANCE/i, 'changes npm provenance'],
];

function pinProblems(lines: readonly string[]): string[] {
  return lines.flatMap((line) => {
    const match = /^\s*(?:-\s+)?uses:\s*(\S+)/.exec(line);
    return match !== null && !PINNED_ACTION.test(match[1] as string)
      ? [`action not pinned to a commit: ${match[1]}`]
      : [];
  });
}

interface Job {
  readonly name: string;
  readonly lines: readonly string[];
}

function jobs(lines: readonly string[]): Job[] {
  const start = lines.indexOf('jobs:');
  const found: { name: string; lines: string[] }[] = [];
  for (const line of lines.slice(start + 1)) {
    const header = /^ {2}([a-z][a-z0-9-]*):\s*$/.exec(line);
    if (header !== null) found.push({ name: header[1] as string, lines: [] });
    else if (/^\S/.test(line)) break;
    else found.at(-1)?.lines.push(line);
  }
  return found;
}

function permissions(job: Job): Map<string, string> | string {
  const index = job.lines.indexOf('    permissions:');
  if (index === -1) return 'has no permissions block';
  const granted = new Map<string, string>();
  for (const line of job.lines.slice(index + 1)) {
    const entry = /^ {6}([a-z-]+):\s*(\S+)\s*$/.exec(line);
    if (entry === null) break;
    granted.set(entry[1] as string, entry[2] as string);
  }
  return granted;
}

const meaningful = (text: string): string[] =>
  text.split(/\r?\n/).filter((line) => line.trim() !== '' && !/^\s*#/.test(line));

export function checkReleaseWorkflow(text: string): string[] {
  const lines = meaningful(text);
  const problems: string[] = [];
  for (const [pattern, reason] of FORBIDDEN)
    if (pattern.test(text)) problems.push(`release.yml ${reason}`);
  problems.push(...pinProblems(lines).map((line) => `release.yml: ${line}`));
  const topLevel = lines.filter((line) => /^\S/.test(line)).map((line) => line.split(':')[0]);
  if (
    JSON.stringify(topLevel) !==
    JSON.stringify(['name', 'on', 'permissions', 'concurrency', 'jobs'])
  )
    problems.push(`release.yml top-level keys must be name, on, permissions, concurrency, jobs`);
  const on = lines.slice(lines.indexOf('on:'), lines.indexOf('on:') + 5);
  if (
    JSON.stringify(on) !==
    JSON.stringify(['on:', '  push:', '    tags:', "      - 'v*'", 'permissions: {}'])
  )
    problems.push(
      'release.yml must trigger only on pushed v* tags and grant nothing at the top level',
    );
  const found = jobs(lines);
  if (
    JSON.stringify(found.map((job) => job.name)) !== JSON.stringify(['build', 'suite', 'publish'])
  )
    problems.push('release.yml jobs must be build, suite and publish');
  const tokenLines = lines.filter((line) => line.includes('id-token'));
  const publishLines = found.find((job) => job.name === 'publish')?.lines ?? [];
  if (tokenLines.length !== 1 || !publishLines.includes(tokenLines[0] as string))
    problems.push('release.yml must name id-token exactly once, in job publish');
  for (const job of found) {
    if (job.lines.filter((line) => /^\s*permissions:/.test(line)).length !== 1)
      problems.push(`job ${job.name} must have exactly one permissions block`);
    if (!job.lines.includes('    runs-on: ubuntu-latest'))
      problems.push(`job ${job.name} must run on ubuntu-latest`);
    if (job.lines.some((line) => /^ {4}(container|services):/.test(line)))
      problems.push(`job ${job.name} must not use containers or services`);
    const granted = permissions(job);
    if (typeof granted === 'string') {
      problems.push(`job ${job.name} ${granted}`);
      continue;
    }
    for (const [scope, level] of granted) {
      const allowed = scope === 'id-token' && job.name === 'publish' ? 'write' : 'read';
      if (level !== allowed) problems.push(`job ${job.name} grants ${scope}: ${level}`);
    }
    if (job.name === 'publish') {
      if (granted.get('id-token') !== 'write')
        problems.push('job publish must request id-token: write');
      if (!job.lines.includes('    environment: npm-release'))
        problems.push('job publish must run in environment npm-release');
      if (!job.lines.includes('    needs: [build, suite]'))
        problems.push('job publish must need build and suite');
      if (job.lines.some((line) => /\bpnpm\b|npm install|npx /.test(line)))
        problems.push('job publish must not install or run package tools');
      if (!job.lines.some((line) => line.includes('node scripts/release.ts publish --from ')))
        problems.push('job publish must publish through scripts/release.ts');
    } else if (job.lines.some((line) => /release\.ts publish(?!.*--dry-run)/.test(line)))
      problems.push(`job ${job.name} publishes`);
  }
  return problems;
}

export function checkCiWorkflow(text: string): string[] {
  const lines = meaningful(text);
  const problems: string[] = [];
  if (/id-token/.test(text)) problems.push('ci.yml requests an OIDC token');
  if (/\bsecrets\.|NODE_AUTH_TOKEN|NPM_TOKEN|_authToken/.test(text))
    problems.push('ci.yml uses a secret or token');
  if (/pull_request_target/.test(text)) problems.push('ci.yml runs on pull_request_target');
  problems.push(...pinProblems(lines).map((line) => `ci.yml: ${line}`));
  const dryRun = jobs(lines).find((job) => job.name === 'release-dry-run');
  if (dryRun === undefined) problems.push('ci.yml lacks the release-dry-run job');
  for (const line of lines)
    if (line.includes('release.ts publish') && !line.includes('--dry-run'))
      problems.push('ci.yml publishes');
  return problems;
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`release: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
