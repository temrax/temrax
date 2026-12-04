// The `playwright` runner plugin (REQ-STACK-006, REQ-STACK-010): `playwright test` with its own
// JUnit reporter on stdout, its cases listed before the run with `--list --reporter=json`, and image
// evidence only for an image obligation with proven capture conditions (record 0004 decisions 6
// and 7). It runs inside a stack adapter's process; the entry layer composes it.
//
// Its command names the tool `playwright`, which the core resolves to the project's own Node
// running the project's Playwright: the launcher's path (below a scoped package) is not one the
// step argument grammar carries. Every step runs the whole suite as Playwright's configuration
// selects it, naming no file; the listing says which cases run, and the report must be exactly
// those cases. Image cases carry Playwright's tag `@image`: a project with a baseline folder
// (`<spec>-snapshots/`) gets a functional step without them and an image step with only them; a
// project without one runs all its cases in one step; never with snapshots written.
import { createHash } from 'node:crypto';
import { globSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type {
  InventoryFile,
  Qualification,
  RunnerEvidence,
  RunnerPlugin,
  StepDraft,
} from '@temrax/core/evidence';
import { dependsOn, findPackageBin, readProjectManifest } from '@temrax/core/project-files';
import { JUnitRefusal, readJUnit, type JUnitCase } from '@temrax/schema/junit';
import type { Listing } from '@temrax/schema/stack-protocol';
import type { StepBody, StepCommand } from '@temrax/schema/verify';
import { captureConditions } from './capture.ts';
import { readConfiguration } from './configuration.ts';

export { captureConditions } from './capture.ts';
export type { CaptureConditions } from './capture.ts';
export { configurationNames, keepsCapture, readConfiguration, tokenize } from './configuration.ts';
export type { Configuration, Token } from './configuration.ts';

export const playwrightRunnerName = 'playwright';
export const playwrightRunnerVersion = 1;
export const playwrightTestKind = 'playwright';
/** Playwright's own default `testMatch` (read from the installed Playwright 1.61). */
export const playwrightTestMatch = '**/*.@(spec|test).?(c|m)[jt]s?(x)';
/** The grep form of the tag `@image` the argument grammar carries (no leading `@`). */
export const imageGrep = '.@image';

export type PlaywrightRefusalCode =
  | 'unreadable_report'
  | 'unreadable_listing'
  | 'listing_errors'
  | 'settings_mismatch'
  | 'empty_listing'
  | 'missing_listing'
  | 'foreign_file'
  | 'foreign_step'
  | 'listing_mismatch'
  | 'empty_run'
  | 'inconsistent_exit'
  | 'capture_unproven'
  | 'missing_baseline';
export class PlaywrightReportRefusal extends Error {
  readonly code: PlaywrightRefusalCode;
  constructor(code: PlaywrightRefusalCode) {
    super(code);
    this.name = 'PlaywrightReportRefusal';
    this.code = code;
  }
}

export type RunnerTests =
  | { readonly outcome: 'found'; readonly files: readonly string[]; readonly definite: boolean }
  | { readonly outcome: 'unknown' };
export interface RunnerObligation {
  readonly name: string;
  readonly members: readonly string[];
  readonly capture: boolean;
}
export interface PlaywrightRunner extends RunnerPlugin {
  readonly testKind: string;
  tests(): RunnerTests;
  readonly wholeSuite: boolean;
  obligations(members: readonly string[]): readonly RunnerObligation[];
  command(obligation: RunnerObligation, report: string): StepCommand;
  outputs(report: string): readonly string[];
  readonly reportsOnStdout: boolean;
  listing(obligation: RunnerObligation, report: string): Listing | null;
  inventory(report: Uint8Array, step: StepBody): readonly InventoryFile[];
  read(input: {
    readonly report: Uint8Array;
    readonly outputs: readonly Uint8Array[];
    readonly listing: Uint8Array | null;
    readonly step: StepBody;
    readonly exit: number | null;
  }): RunnerEvidence;
}
export interface PlaywrightRunnerOptions {
  /** Absolute path of the checkout the adapter answers for (its working folder). */
  readonly root: string;
  /** The adapter process's environment, where Playwright's browser store is named. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly platform?: NodeJS.Platform;
  readonly architecture?: string;
}

/**
 * Which cases an obligation runs: the image obligation only the cases tagged `@image`, the
 * functional one the others, the plain one (a project without baselines) all of them, so an image
 * comparison without a baseline fails instead of being skipped.
 */
function selection(obligation: RunnerObligation): readonly string[] {
  if (obligation.name === 'image') return [`--grep=${imageGrep}`];
  return obligation.name === 'functional' ? [`--grep-invert=${imageGrep}`] : [];
}

/**
 * `playwright test --reporter=junit --retries=0 --fail-on-flaky-tests --forbid-only
 * --update-snapshots=none [selection]`: the whole suite, the JUnit report on stdout; a case that
 * passes only on a retry (a retry a test sets itself) fails the run, a focused case refuses it.
 */
export function playwrightTestCommand(obligation: RunnerObligation): StepCommand {
  return {
    tool: 'playwright',
    args: [
      'test',
      '--reporter=junit',
      '--retries=0',
      '--fail-on-flaky-tests',
      '--forbid-only',
      '--update-snapshots=none',
      ...selection(obligation),
    ],
    cwd: '.',
  };
}

/** `playwright test --list --reporter=json --forbid-only [selection]`, the listing on stdout. */
export function playwrightListing(obligation: RunnerObligation, report: string): Listing {
  return {
    tool: 'playwright',
    args: ['test', '--list', '--reporter=json', '--forbid-only', ...selection(obligation)],
    cwd: '.',
    report,
    stdout: true,
  };
}

function sameCommand(actual: StepCommand, expected: StepCommand): boolean {
  return (
    actual.tool === expected.tool &&
    actual.cwd === expected.cwd &&
    actual.args.length === expected.args.length &&
    actual.args.every((argument, index) => argument === expected.args[index])
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
/** A case's identity: its file, its titles below the file joined as Playwright joins them, its project. */
const identity = (file: string, name: string, project: string) =>
  JSON.stringify([file, name, project]);

interface Listed {
  /** Each case identity with how often it is listed (a project may repeat a case). */
  readonly cases: ReadonlyMap<string, number>;
  /** Each file with its number of listed cases. */
  readonly files: ReadonlyMap<string, number>;
}

/**
 * Playwright's JSON listing, read exactly: no listing error; every project with the test folder the
 * configuration text gave and Playwright's default patterns (so its files are the ones this runner
 * owns); nested suites of describe blocks below one suite per file, each spec with its tests, each
 * test with its project. An empty listing is no listing.
 */
function readListing(bytes: Uint8Array, root: string, testDir: string): Listed {
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new PlaywrightReportRefusal('unreadable_listing');
  }
  const unreadable = () => new PlaywrightReportRefusal('unreadable_listing');
  if (!isRecord(document) || !isRecord(document['config'])) throw unreadable();
  const { config, suites, errors } = document;
  if (!Array.isArray(suites) || !Array.isArray(errors)) throw unreadable();
  if (errors.length > 0) throw new PlaywrightReportRefusal('listing_errors');
  const rootDir = config['rootDir'];
  const projects = config['projects'];
  if (typeof rootDir !== 'string' || !Array.isArray(projects) || projects.length === 0)
    throw unreadable();
  const folder = resolve(root, testDir);
  const same = (path: string) => relative(folder, resolve(path)) === '';
  for (const project of projects) {
    if (
      !isRecord(project) ||
      typeof project['name'] !== 'string' ||
      typeof project['testDir'] !== 'string' ||
      !Array.isArray(project['testMatch']) ||
      !Array.isArray(project['testIgnore'])
    )
      throw unreadable();
    const match = project['testMatch'];
    if (
      !same(project['testDir']) ||
      match.length !== 1 ||
      match[0] !== playwrightTestMatch ||
      project['testIgnore'].length !== 0
    )
      throw new PlaywrightReportRefusal('settings_mismatch');
  }
  if (!same(rootDir)) throw new PlaywrightReportRefusal('settings_mismatch');
  const cases = new Map<string, number>();
  const files = new Map<string, number>();
  const visit = (suite: unknown, file: string | null, titles: readonly string[]): void => {
    if (!isRecord(suite) || typeof suite['title'] !== 'string' || typeof suite['file'] !== 'string')
      throw unreadable();
    // Only an absent list is empty; any other value that is no list refuses.
    const specs = suite['specs'] === undefined ? [] : suite['specs'];
    const inner = suite['suites'] === undefined ? [] : suite['suites'];
    if (!Array.isArray(specs) || !Array.isArray(inner)) throw unreadable();
    // A file's suite names the file; the suites below it are describe blocks.
    const path = file ?? relative(root, join(rootDir, suite['file'])).split(sep).join('/');
    const names = file === null ? titles : [...titles, suite['title']];
    for (const spec of specs) {
      if (
        !isRecord(spec) ||
        typeof spec['title'] !== 'string' ||
        spec['file'] !== suite['file'] ||
        !Array.isArray(spec['tests'])
      )
        throw unreadable();
      for (const entry of spec['tests']) {
        if (!isRecord(entry) || typeof entry['projectName'] !== 'string') throw unreadable();
        const key = identity(path, [...names, spec['title']].join(' › '), entry['projectName']);
        cases.set(key, (cases.get(key) ?? 0) + 1);
        files.set(path, (files.get(path) ?? 0) + 1);
      }
    }
    for (const child of inner) visit(child, path, names);
  };
  for (const suite of suites) visit(suite, null, []);
  if (cases.size === 0) throw new PlaywrightReportRefusal('empty_listing');
  return { cases, files };
}

interface FileTally {
  cases: number;
  failed: number;
  skipped: number;
}

export function playwrightRunner(options: PlaywrightRunnerOptions): PlaywrightRunner {
  const { root } = options;
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const architecture = options.architecture ?? process.arch;
  const installed = () =>
    findPackageBin(root, '@playwright/test', 'playwright', { carried: false });
  const configuration = () => readConfiguration(root);
  const testDirOf = (): string => {
    const read = configuration();
    if (read.outcome !== 'read') throw new PlaywrightReportRefusal('foreign_step');
    return read.testDir;
  };

  const ownStep = (step: StepDraft): boolean =>
    step.class === 'test' &&
    step.runner === playwrightRunnerName &&
    step.testKind === playwrightTestKind &&
    step.members.length > 0 &&
    step.outputs.length === 1 &&
    !step.needs.window &&
    runner
      .obligations(step.members)
      .some(
        (obligation) =>
          obligation.capture === step.needs.capture &&
          sameCommand(step.command, playwrightTestCommand(obligation)),
      );
  const capture = () => {
    const found = installed();
    if (found.outcome !== 'found') return { outcome: 'unproven' } as const;
    return captureConditions({
      manifest: join(root, found.launcher, '..', 'package.json'),
      version: found.version,
      configuration: configuration(),
      environment,
      platform,
      architecture,
    });
  };
  const ownFiles = (files: Iterable<string>, step: StepBody) => {
    const members = new Set(step.members);
    for (const file of files)
      if (!members.has(file)) throw new PlaywrightReportRefusal('foreign_file');
  };

  const runner: PlaywrightRunner = {
    runner: playwrightRunnerName,
    runnerVersion: playwrightRunnerVersion,
    testKind: playwrightTestKind,
    tests(): RunnerTests {
      const manifest = readProjectManifest(root);
      if (manifest === null) return { outcome: 'unknown' };
      const uses = dependsOn(manifest, '@playwright/test');
      if (uses === null) return { outcome: 'unknown' };
      if (!uses) return { outcome: 'found', files: [], definite: true };
      const read = configuration();
      if (installed().outcome !== 'found' || read.outcome !== 'read') return { outcome: 'unknown' };
      const pattern =
        read.testDir === '.' ? playwrightTestMatch : `${read.testDir}/${playwrightTestMatch}`;
      const files = [
        ...new Set(
          globSync(pattern, { cwd: root, exclude: ['**/node_modules/**'] }).map((file) =>
            file.split(sep).join('/'),
          ),
        ),
      ].sort();
      return { outcome: 'found', files, definite: true };
    },
    wholeSuite: true,
    obligations(members) {
      const baselines = members.some((member) => {
        try {
          return statSync(join(root, `${member}-snapshots`)).isDirectory();
        } catch {
          return false;
        }
      });
      if (!baselines) return [{ name: '', members, capture: false }];
      return [
        { name: 'functional', members, capture: false },
        { name: 'image', members, capture: true },
      ];
    },
    command: (obligation) => playwrightTestCommand(obligation),
    outputs: (report) => [report],
    reportsOnStdout: true,
    listing: (obligation, report) => playwrightListing(obligation, report),
    inventory(report, step) {
      const listed = readListing(report, root, testDirOf());
      ownFiles(listed.files.keys(), step);
      return [...listed.files]
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([path, cases]) => ({ path, testKind: playwrightTestKind, cases }));
    },
    qualify(step): Qualification {
      if (!ownStep(step)) return { outcome: 'blocked', reason: 'runner_unqualified' };
      if (step.needs.capture && capture().outcome !== 'proven')
        return { outcome: 'blocked', reason: 'capture_unproven' };
      return { outcome: 'qualified', reason: null };
    },
    read(input) {
      const { step } = input;
      if (!ownStep(step)) throw new PlaywrightReportRefusal('foreign_step');
      if (input.listing === null) throw new PlaywrightReportRefusal('missing_listing');
      const testDir = testDirOf();
      const listed = readListing(input.listing, root, testDir);
      ownFiles(listed.files.keys(), step);
      let cases: readonly JUnitCase[];
      try {
        cases = readJUnit(input.report).cases;
      } catch (error) {
        if (error instanceof JUnitRefusal) throw new PlaywrightReportRefusal('unreadable_report');
        throw error;
      }
      const reported = new Map<string, number>();
      const tallies = new Map<string, FileTally>();
      const passing: (readonly [file: string, name: string, project: string])[] = [];
      for (const testcase of cases) {
        const [suite] = testcase.suites;
        if (
          testcase.suites.length !== 1 ||
          testcase.classname !== suite ||
          testcase.host === null ||
          testcase.outcome === 'skipped_failure'
        )
          throw new PlaywrightReportRefusal('unreadable_report');
        // Playwright names the file relative to the test folder, with the platform's separator.
        const relativeName = suite!.split(sep).join('/');
        const file = testDir === '.' ? relativeName : `${testDir}/${relativeName}`;
        const key = identity(file, testcase.name, testcase.host);
        reported.set(key, (reported.get(key) ?? 0) + 1);
        const tally = tallies.get(file) ?? { cases: 0, failed: 0, skipped: 0 };
        tally.cases += 1;
        if (testcase.outcome === 'failed' || testcase.outcome === 'errored') tally.failed += 1;
        else if (testcase.outcome === 'skipped') tally.skipped += 1;
        else passing.push([file, testcase.name, testcase.host]);
        tallies.set(file, tally);
      }
      ownFiles(tallies.keys(), step);
      // The run must be the listing: the same cases, each as often, in the same projects.
      for (const key of new Set([...listed.cases.keys(), ...reported.keys()]))
        if ((listed.cases.get(key) ?? 0) !== (reported.get(key) ?? 0))
          throw new PlaywrightReportRefusal('listing_mismatch');
      const files = [...tallies]
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([path, tally]) => ({
          path,
          testKind: playwrightTestKind,
          cases: tally.cases,
          failed: tally.failed,
        }));
      const total = files.reduce((sum, file) => sum + file.cases, 0);
      const failed = files.reduce((sum, file) => sum + file.failed, 0);
      const skipped = [...tallies.values()].reduce((sum, tally) => sum + tally.skipped, 0);
      if (total === 0) throw new PlaywrightReportRefusal('empty_run');
      // Exit 1 without a failed case is a flaky case (or another run failure): never a result.
      if (input.exit !== (failed > 0 ? 1 : 0))
        throw new PlaywrightReportRefusal('inconsistent_exit');
      const evidence = {
        cases: { total, passed: total - failed - skipped, failed, skipped },
        files,
      };
      // A functional obligation carries no image evidence (claim 18).
      if (!step.needs.capture) return { ...evidence, fingerprint: null, images: [] };
      const conditions = capture();
      if (conditions.outcome !== 'proven') throw new PlaywrightReportRefusal('capture_unproven');
      const images: { case: string; capture: string }[] = [];
      // A repeated case keeps its image evidence unique through its occurrence.
      const seen = new Map<string, number>();
      for (const [file, name, project] of passing) {
        const key = identity(file, name, project);
        const occurrence = (seen.get(key) ?? 0) + 1;
        seen.set(key, occurrence);
        const baselines = baselinesOf(root, file, conditions.platform);
        if (baselines.length === 0) throw new PlaywrightReportRefusal('missing_baseline');
        images.push({
          case: sha256(JSON.stringify([file, name, project, occurrence])),
          capture: sha256(JSON.stringify({ fingerprint: conditions.fingerprint, baselines })),
        });
      }
      return { ...evidence, fingerprint: conditions.fingerprint, images };
    },
    evidence(report, step, exit) {
      return runner.read({ report, outputs: [], listing: null, step, exit });
    },
  };
  return Object.freeze(runner);
}

/** The baseline images of a spec for `platform`: name and SHA-256 of each, sorted by name. */
function baselinesOf(
  root: string,
  member: string,
  platform: string,
): readonly (readonly [string, string])[] {
  const folder = join(root, `${member}-snapshots`);
  let names: string[];
  try {
    names = readdirSync(folder).filter((name) => name.endsWith(`-${platform}.png`));
  } catch {
    return [];
  }
  return names.sort().map((name) => [name, sha256(readFileSync(join(folder, name)))] as const);
}
