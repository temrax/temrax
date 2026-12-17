// The Windows install proof of a release (record 0017, amendment of 2026-12-06): a clean install
// of the packed tarballs starts the keeper for one supervised job.
//
//   node scripts/release-install.ts --from <dir>
//
// It installs the tarballs that release.json lists, after checking their digests, with npm into a
// fresh folder, as a user installs Temrax, but offline and against an unusable registry, so every
// package comes from its checked tarball and nothing is downloaded. Then it runs the installed
// `temrax doctor` through npm's command shim with a fresh helper store: its helper check provisions
// the keeper from the installed platform package and supervises one job through it to a confirmed
// end. The twin installs the same tarballs without the platform package; the same check must refuse
// with `helper-runtime-missing`, so the keeper that ran came from the platform package and from
// nowhere else. Windows x64 only.
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  compareFiles,
  PLATFORM_PINS,
  platformContentProblems,
  readRelease,
  type Manifest,
  type PackedPackage,
} from './release.ts';

/** The doctor's report as far as the proof reads it. */
interface DoctorCheck {
  readonly id: string;
  readonly status: string;
  readonly reason: string | null;
  readonly detail?: {
    readonly artifacts?: readonly {
      readonly executable?: string | null;
      readonly steps?: readonly string[];
      readonly failure?: {
        readonly cause?: { readonly call?: string; readonly detail?: string | null };
      } | null;
    }[];
  };
}
export interface DoctorReport {
  readonly checks?: readonly DoctorCheck[];
}

/** The helper verbs and the supervised job of a passed helper check, in order. */
const HELPER_STEPS = ['provision', 'birth', 'identity', 'cleanup', 'job'];
const KEEPER_EXECUTABLE = 'python.exe';
/** The folder of the helper store that holds the Windows keeper's versions. */
const KEEPER_VARIANT = 'win32-x64-python';
const KEEPER_PACKAGE = '@temrax/keeper-win32-x64';

const findCheck = (report: DoctorReport, id: string): DoctorCheck | undefined =>
  report.checks?.find((check) => check.id === id);

/**
 * What keeps a doctor report from proving that the installed keeper ran: the helper check passed
 * every verb and its job with a keeper version in the given fresh store, and the launcher check
 * supervised its process tree. Empty when it proves it.
 */
export function keeperStartProblems(report: DoctorReport, store: string): string[] {
  const problems: string[] = [];
  const helper = findCheck(report, 'native.helper');
  const artifact = helper?.detail?.artifacts?.[0];
  if (helper?.status !== 'passed') problems.push(`native.helper is ${helper?.status ?? 'missing'}`);
  if (JSON.stringify(artifact?.steps) !== JSON.stringify(HELPER_STEPS))
    problems.push(`native.helper ran ${JSON.stringify(artifact?.steps ?? [])}`);
  const executable = artifact?.executable ?? '';
  const version = dirname(executable);
  if (
    basename(executable) !== KEEPER_EXECUTABLE ||
    dirname(version) !== join(store, KEEPER_VARIANT) ||
    !/^[0-9a-f]{64}$/u.test(basename(version))
  )
    problems.push(
      `the keeper ran from ${executable || 'nowhere'}, not from the fresh helper store`,
    );
  const launcher = findCheck(report, 'native.launcher');
  if (launcher?.status !== 'passed')
    problems.push(`native.launcher is ${launcher?.status ?? 'missing'}`);
  return problems;
}

/**
 * What keeps a doctor report from proving the twin: without the platform package the helper check
 * refuses at provisioning with `helper-runtime-missing`, and nothing is supervised.
 */
export function missingKeeperProblems(report: DoctorReport): string[] {
  const problems: string[] = [];
  const helper = findCheck(report, 'native.helper');
  const cause = helper?.detail?.artifacts?.[0]?.failure?.cause;
  if (helper?.status !== 'blocked')
    problems.push(`native.helper is ${helper?.status ?? 'missing'}`);
  if (cause?.call !== 'provision' || cause.detail !== 'helper-runtime-missing')
    problems.push(
      `native.helper failed at ${cause?.call ?? 'nothing'} with ${cause?.detail ?? 'no detail'}`,
    );
  if (findCheck(report, 'native.launcher')?.status === 'passed')
    problems.push('native.launcher passed without a keeper');
  return problems;
}

/** The files below an installed package, without the packages npm may have nested into it. */
function installedFiles(folder: string, prefix = ''): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? prefix === '' && entry.name === 'node_modules'
        ? []
        : installedFiles(join(folder, entry.name), prefix + entry.name + '/')
      : [prefix + entry.name],
  );
}

/**
 * What keeps a project folder from holding exactly the expected release packages, each with the
 * name, version and file list of its checked tarball; a platform package's files are compared with
 * the pins.
 */
export function installedProblems(project: string, expected: readonly PackedPackage[]): string[] {
  const problems: string[] = [];
  const modules = join(project, 'node_modules');
  const scope = join(modules, '@temrax');
  const present = [
    ...(existsSync(join(modules, 'temrax')) ? ['temrax'] : []),
    ...(existsSync(scope) ? readdirSync(scope).map((name) => `@temrax/${name}`) : []),
  ].sort();
  const wanted = expected.map((entry) => entry.name).sort();
  if (JSON.stringify(present) !== JSON.stringify(wanted))
    problems.push(`installed [${present.join(', ')}], expected [${wanted.join(', ')}]`);
  for (const entry of expected) {
    // A package that is not there at all is named by the comparison of names above.
    const folder = join(modules, ...entry.name.split('/'));
    if (!existsSync(folder)) continue;
    problems.push(
      ...compareFiles(installedFiles(folder).sort(), entry.files).map(
        (line) => `${entry.name}: ${line}`,
      ),
    );
    const file = join(folder, 'package.json');
    if (existsSync(file)) {
      const installed = JSON.parse(readFileSync(file, 'utf8')) as Manifest;
      if (installed.name !== entry.name || installed.version !== entry.version)
        problems.push(`${entry.name}: installed ${installed.name}@${installed.version}`);
    }
    const pins = PLATFORM_PINS.get(entry.name);
    if (pins !== undefined)
      problems.push(
        ...platformContentProblems(folder, pins).map((line) => `${entry.name}: ${line}`),
      );
  }
  return problems;
}

/**
 * Installs the given tarballs into a fresh project folder with npm, offline and against a registry
 * that cannot answer: a package that is not one of the tarballs fails the install, and a left-out
 * optional platform package is skipped as on a platform it does not match. No lifecycle script
 * runs (the pack step refuses a shipped install script), so the installed files are the tarballs'.
 */
function installRelease(project: string, from: string, packages: readonly PackedPackage[]): void {
  mkdirSync(project, { recursive: true });
  writeFileSync(
    join(project, 'package.json'),
    JSON.stringify({ name: 'temrax-install-proof', private: true }),
  );
  for (const entry of packages)
    copyFileSync(join(from, 'tarballs', entry.tarball), join(project, entry.tarball));
  const args = [
    'install',
    '--offline',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--cache',
    join(project, '.npm-cache'),
    ...packages.map((entry) => './' + entry.tarball),
  ];
  const result = spawnSync('cmd.exe', ['/d', '/c', 'npm.cmd', ...args], {
    cwd: project,
    env: { ...process.env, npm_config_registry: 'https://registry.invalid', NODE_OPTIONS: '' },
    stdio: 'inherit',
    timeout: 600_000,
  });
  if (result.error !== undefined || result.status !== 0)
    throw new Error(`npm install failed in ${project} (exit ${result.status})`);
}

/** Runs the installed `temrax doctor` through npm's command shim with the given helper store. */
function runDoctor(project: string, store: string, temporary: string): DoctorReport {
  const shim = join(project, 'node_modules', '.bin', 'temrax.cmd');
  if (!existsSync(shim)) throw new Error(`npm installed no temrax command at ${shim}`);
  const result = spawnSync('cmd.exe', ['/d', '/c', shim, 'doctor'], {
    cwd: project,
    env: { ...process.env, TEMRAX_HELPER_STORE: store, TEMP: temporary, TMP: temporary },
    encoding: 'utf8',
    timeout: 300_000,
  });
  if (result.error !== undefined) throw result.error;
  try {
    return JSON.parse(result.stdout) as DoctorReport;
  } catch {
    throw new Error(
      `temrax doctor wrote no report (exit ${result.status}): ${result.stderr.slice(0, 2000)}`,
    );
  }
}

const checkLine = (report: DoctorReport): string =>
  (report.checks ?? []).map((check) => `${check.id} ${check.status}`).join(', ');

// Explicit tarball arguments bypass optional dependency selection. Never pass a foreign
// platform to npm as a mandatory root of the Windows installation.
export function windowsPackages(packages: readonly PackedPackage[]) {
  const without = packages.filter((entry) => !PLATFORM_PINS.has(entry.name));
  const withKeeper = packages.filter(
    (entry) => entry.name === KEEPER_PACKAGE || !PLATFORM_PINS.has(entry.name),
  );
  return { without, withKeeper };
}

export function proveInstall(from: string): void {
  if (process.platform !== 'win32' || process.arch !== 'x64')
    throw new Error('The install proof runs on Windows x64 only');
  const manifest = readRelease(from);
  if (!manifest.packages.some((entry) => entry.name === KEEPER_PACKAGE))
    throw new Error(`release.json lists no ${KEEPER_PACKAGE}`);
  // The supervisor accepts job and store folders only under their long path name.
  const temporary = realpathSync.native(tmpdir());
  const base = mkdtempSync(join(temporary, 'temrax-install-'));
  const problems: string[] = [];

  const { without, withKeeper } = windowsPackages(manifest.packages);
  const twinProject = join(base, 'without-keeper');
  installRelease(twinProject, from, without);
  problems.push(...installedProblems(twinProject, without).map((line) => `twin: ${line}`));
  const twin = runDoctor(twinProject, join(base, 'store-without-keeper'), temporary);
  problems.push(...missingKeeperProblems(twin).map((line) => `twin: ${line}`));
  process.stdout.write(`without the platform package: ${checkLine(twin)}\n`);

  const project = join(base, 'with-keeper');
  installRelease(project, from, withKeeper);
  problems.push(...installedProblems(project, withKeeper));
  const store = join(base, 'store');
  const report = runDoctor(project, store, temporary);
  problems.push(...keeperStartProblems(report, store));
  const artifact = findCheck(report, 'native.helper')?.detail?.artifacts?.[0];
  process.stdout.write(
    `with the platform package: ${checkLine(report)}\n` +
      `  keeper ${artifact?.executable ?? 'none'} ran ${JSON.stringify(artifact?.steps ?? [])}\n`,
  );
  if (problems.length > 0) throw new Error('The install proof failed:\n' + problems.join('\n'));
  process.stdout.write(
    `a clean install of ${manifest.packages.length} tarballs on Node ${process.versions.node} ` +
      'started the keeper for one supervised job; without the platform package it was refused\n',
  );
}

/** `--from <dir>`; anything else refuses. */
export function parseArguments(args: readonly string[]): string {
  const [flag, value, ...rest] = args;
  if (
    flag !== '--from' ||
    value === undefined ||
    value === '' ||
    value.startsWith('-') ||
    rest.length > 0
  )
    throw new Error('usage: release-install.ts --from <dir>');
  return resolve(value);
}

if (import.meta.main) {
  try {
    proveInstall(parseArguments(process.argv.slice(2)));
  } catch (error) {
    process.stderr.write(`release-install: ${(error as Error).message}\n`);
    process.exitCode = 1;
  }
}
