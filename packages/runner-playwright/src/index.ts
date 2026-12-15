// The `playwright` runner plugin (REQ-STACK-006, REQ-STACK-010): `playwright test` with its own
// JSON reporter on stdout, its cases listed before the run with `--list --reporter=json`, and image
// evidence only for an image obligation with proven capture conditions (record 0004 decisions 6
// and 7). It runs inside a stack adapter's process; the entry layer composes it.
//
// Its command names the tool `playwright`, which the core resolves to the project's own Node
// running the project's Playwright: the launcher's path (below a scoped package) is not one the
// step argument grammar carries. Every step runs the whole suite as Playwright's configuration
// selects it, naming no file; the listing says which cases run, and the report must be exactly
// those cases, each passed on its first attempt. The report and the listing are one shape, read by
// one reader. Image cases carry Playwright's tag `@image`: a project with a baseline folder
// (`<spec>-snapshots/`) gets a functional step without them and an image step with only them; a
// project without one runs all its cases in one step; never with snapshots written.
import { createHash } from 'node:crypto';
import { globSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { caseIdentity, type CaseDetail } from '@temrax/core/evidence';
import type {
  InventoryFile,
  Qualification,
  RunnerEvidence,
  RunnerPlugin,
  StepDraft,
} from '@temrax/core/evidence';
import { findPackageBin, readProjectManifest, scriptsName } from '@temrax/core/project-files';
import { readDeclarations } from '@temrax/core/workspaces';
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
/** The package whose declaration makes a project Playwright's. */
const playwrightPackage = '@playwright/test';
/** Playwright's configuration files, its component-testing variant included. */
const configurationFile = /^playwright(?:-ct)?\.config\.[cm]?[jt]s$/u;

/**
 * Whether the folder (a member, or the root) may run Playwright without declaring it: a Playwright
 * configuration file, or a script of its manifest that names `playwright`; `null` when the folder
 * or its scripts are unreadable. A member finds the root's Playwright by Node's resolver and the
 * package manager's `.bin`, so a declaration at the root does not make it the root's suite.
 */
function mayRunPlaywright(root: string, folder: string | undefined): boolean | null {
  const path = folder === undefined ? root : join(root, ...folder.split('/'));
  let configured: boolean;
  try {
    configured = readdirSync(path).some((name) => configurationFile.test(name));
  } catch {
    return null;
  }
  const manifest = readProjectManifest(path);
  const scripted = manifest === null ? null : scriptsName(manifest, 'playwright');
  return scripted === null ? null : configured || scripted;
}

export type PlaywrightRefusalCode =
  | 'unreadable_report'
  | 'unreadable_listing'
  | 'listing_errors'
  | 'report_errors'
  | 'settings_mismatch'
  | 'empty_listing'
  | 'missing_listing'
  | 'foreign_file'
  | 'foreign_step'
  | 'listing_mismatch'
  | 'retried_case'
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

/** Why the runner cannot say which Playwright tests the project has. */
export type PlaywrightUnknownReason =
  /** The root's or a member's `package.json` is broken, or names Playwright as a peer or optional dependency. */
  | 'manifest_unread'
  /** The workspace declaration lies outside its fixed form (`@temrax/core/workspaces`). */
  | 'workspace_unread'
  /** A workspace member declares Playwright: the runner reads the root's Playwright only. */
  | 'member_declaration'
  /** The root and a member declare Playwright. */
  | 'two_declarations'
  /** A Playwright configuration file, or a script that runs Playwright, in a folder that does not declare it. */
  | 'configuration_without_declaration'
  /** Playwright is declared but not installed inside the checkout. */
  | 'launcher_missing'
  /** The configuration is code outside the static subset the runner reads; it is never evaluated. */
  | 'configuration_code';
export type RunnerTests =
  | { readonly outcome: 'found'; readonly files: readonly string[]; readonly definite: boolean }
  | { readonly outcome: 'unknown'; readonly reason: PlaywrightUnknownReason };
export interface RunnerObligation {
  readonly name: string;
  readonly members: readonly string[];
  readonly capture: boolean;
}
export interface PlaywrightRunner extends RunnerPlugin {
  readonly testKind: string;
  tests(): RunnerTests;
  readonly wholeSuite: boolean;
  readonly reportExtension: string;
  obligations(members: readonly string[]): readonly RunnerObligation[];
  command(obligation: RunnerObligation, report: string): StepCommand;
  outputs(report: string): readonly string[];
  readonly reportsOnStdout: boolean;
  listing(obligation: RunnerObligation, report: string): Listing | null;
  inventory(report: Uint8Array, step: StepBody, exact?: boolean): readonly InventoryFile[];
  read(input: {
    readonly exact?: boolean;
    readonly report: Uint8Array;
    readonly outputs: readonly Uint8Array[];
    readonly listing: Uint8Array | null;
    readonly step: StepBody;
    readonly exit: number | null;
  }): RunnerEvidence;
}
export interface PlaywrightRunnerOptions {
  /** Resolve the project tool from the lockfile before an install. */
  readonly tool?: (() => string | null) | undefined;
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
 * `playwright test --reporter=json --retries=0 --forbid-only --update-snapshots=none [selection]`:
 * the whole suite, the JSON report on stdout with every attempt of every case, so a case that
 * passes only on a retry it sets itself shows; a focused case refuses the run.
 */
export function playwrightTestCommand(
  obligation: RunnerObligation,
  tool = 'playwright',
): StepCommand {
  return {
    tool,
    args: [
      'test',
      '--reporter=json',
      '--retries=0',
      '--forbid-only',
      '--update-snapshots=none',
      ...selection(obligation),
    ],
    cwd: '.',
  };
}

/** `playwright test --list --reporter=json --forbid-only [selection]`, the listing on stdout. */
export function playwrightListing(
  obligation: RunnerObligation,
  report: string,
  tool = 'playwright',
): Listing {
  return {
    tool,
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
const isCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const sha256 = (bytes: Uint8Array | string) => createHash('sha256').update(bytes).digest('hex');
/** A case's identity: its file, its titles below the file joined as Playwright joins them, its project. */
const identity = (file: string, name: string, project: string) =>
  JSON.stringify([file, name, project]);

type Outcome = 'passed' | 'failed' | 'skipped' | 'retried';
/** The outcomes Playwright 1.61 writes for an attempt and expects of a test. */
const attemptStatuses: ReadonlySet<string> = new Set([
  'passed',
  'failed',
  'timedOut',
  'skipped',
  'interrupted',
]);
interface Case {
  readonly titles: readonly string[];
  readonly file: string;
  readonly name: string;
  readonly project: string;
  /** In a report, how the case ended; in a listing, `null`. */
  readonly outcome: Outcome | null;
}
interface Tree {
  /** Each case identity with how often it occurs (a project may repeat a case). */
  readonly cases: ReadonlyMap<string, number>;
  /** Each file with its number of cases. */
  readonly files: ReadonlyMap<string, number>;
  readonly entries: readonly Case[];
}

/**
 * A case's outcome in a report: `expected` with exactly one attempt (retry 0) that ended as the test
 * expected is passed; `unexpected` (its last attempt not as expected) failed; `skipped` (every attempt
 * skipped) skipped; `flaky`, or `expected` after more than one attempt, is a retried case, never a
 * pass. An unknown status or a summary its attempts contradict is no outcome.
 */
function outcomeOf(test: Record<string, unknown>): Outcome | null {
  const results = test['results'];
  const expected = test['expectedStatus'];
  if (
    typeof expected !== 'string' ||
    !attemptStatuses.has(expected) ||
    !Array.isArray(results) ||
    !results.every(
      (result, index) =>
        isRecord(result) &&
        result['retry'] === index &&
        typeof result['status'] === 'string' &&
        attemptStatuses.has(result['status']),
    )
  )
    return null;
  const statuses = (results as Record<string, unknown>[]).map((result) => result['status']);
  const last = statuses.at(-1);
  // Each summary status must be what its attempts show, else the report contradicts itself.
  switch (test['status']) {
    case 'skipped':
      return statuses.every((status) => status === 'skipped') ? 'skipped' : null;
    case 'unexpected':
      return last !== undefined && last !== expected ? 'failed' : null;
    case 'flaky':
      return statuses.length > 1 && last === expected ? 'retried' : null;
    case 'expected':
      if (last !== expected) return null;
      return statuses.length === 1 ? 'passed' : 'retried';
    default:
      return null;
  }
}

/**
 * Playwright's JSON listing or report, read exactly: no error outside the cases; every project with
 * the test folder the configuration text gave and Playwright's default patterns (so its files are
 * the ones this runner owns); one suite per file, the describe blocks below it naming the same file,
 * each spec of that file with its tests, each test with its project and, in a report, its status and
 * attempts, counted again by the report's own `stats`. An empty listing is no listing.
 */
function readTree(
  bytes: Uint8Array,
  root: string,
  testDir: string,
  kind: 'listing' | 'report',
): Tree {
  const listing = kind === 'listing';
  const unreadable = () =>
    new PlaywrightReportRefusal(listing ? 'unreadable_listing' : 'unreadable_report');
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw unreadable();
  }
  if (!isRecord(document) || !isRecord(document['config'])) throw unreadable();
  const { config, suites, errors } = document;
  if (!Array.isArray(suites) || !Array.isArray(errors)) throw unreadable();
  if (errors.length > 0)
    throw new PlaywrightReportRefusal(listing ? 'listing_errors' : 'report_errors');
  const rootDir = config['rootDir'];
  const projects = config['projects'];
  if (typeof rootDir !== 'string' || !Array.isArray(projects) || projects.length === 0)
    throw unreadable();
  const folder = resolve(root, testDir);
  const same = (path: string) => relative(folder, resolve(path)) === '';
  /** The projects whose settings are proven: every case must belong to one of them. */
  const proven = new Set<string>();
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
    if (proven.has(project['name'])) throw unreadable();
    proven.add(project['name']);
  }
  if (!same(rootDir)) throw new PlaywrightReportRefusal('settings_mismatch');
  const cases = new Map<string, number>();
  const files = new Map<string, number>();
  const entries: Case[] = [];
  const statuses = new Map<unknown, number>();
  /** Only an absent list is empty; any other value that is no list refuses. */
  const list = (value: unknown): unknown[] => {
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw unreadable();
    return value;
  };
  const visit = (
    suite: unknown,
    file: { readonly declared: string; readonly path: string } | null,
    titles: readonly string[],
  ): void => {
    if (!isRecord(suite) || typeof suite['title'] !== 'string' || typeof suite['file'] !== 'string')
      throw unreadable();
    // A file's suite names the file; the describe blocks below it name the same file.
    if (file !== null && suite['file'] !== file.declared) throw unreadable();
    const own = file ?? {
      declared: suite['file'],
      path: relative(root, join(rootDir, suite['file'])).split(sep).join('/'),
    };
    const names = file === null ? titles : [...titles, suite['title']];
    for (const spec of list(suite['specs'])) {
      if (
        !isRecord(spec) ||
        typeof spec['title'] !== 'string' ||
        spec['file'] !== own.declared ||
        !Array.isArray(spec['tests'])
      )
        throw unreadable();
      for (const test of spec['tests']) {
        if (
          !isRecord(test) ||
          typeof test['projectName'] !== 'string' ||
          !proven.has(test['projectName'])
        )
          throw unreadable();
        const outcome = listing ? null : outcomeOf(test);
        if (!listing && outcome === null) throw unreadable();
        statuses.set(test['status'], (statuses.get(test['status']) ?? 0) + 1);
        const name = [...names, spec['title']].join(' › ');
        const key = identity(own.path, name, test['projectName']);
        cases.set(key, (cases.get(key) ?? 0) + 1);
        files.set(own.path, (files.get(own.path) ?? 0) + 1);
        entries.push({
          titles: [...names, spec['title']],
          file: own.path,
          name,
          project: test['projectName'],
          outcome,
        });
      }
    }
    for (const child of list(suite['suites'])) visit(child, own, names);
  };
  for (const suite of suites) visit(suite, null, []);
  if (listing) {
    if (cases.size === 0) throw new PlaywrightReportRefusal('empty_listing');
    return { cases, files, entries };
  }
  // The report counts its cases itself: its counts must be the cases it holds.
  const stats = document['stats'];
  if (
    !isRecord(stats) ||
    !(['expected', 'unexpected', 'flaky', 'skipped'] as const).every(
      (status) => isCount(stats[status]) && stats[status] === (statuses.get(status) ?? 0),
    )
  )
    throw unreadable();
  return { cases, files, entries };
}

function caseDetails(tree: Tree) {
  const byFile = new Map<string, CaseDetail[]>();
  const ids = new Set<string>();
  for (const entry of tree.entries) {
    if (!entry.titles.at(-1)?.trim() || entry.outcome === 'retried') return null;
    const id = caseIdentity('playwright', [entry.file, entry.project, ...entry.titles]);
    if (ids.has(id)) return null;
    ids.add(id);
    const rows = byFile.get(entry.file) ?? [];
    rows.push({ id, outcome: entry.outcome });
    byFile.set(entry.file, rows);
  }
  return byFile;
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
  const tool = () => {
    const name = options.tool ? options.tool() : 'playwright';
    if (!name) throw new PlaywrightReportRefusal('foreign_step');
    return name;
  };
  const installed = () => findPackageBin(root, playwrightPackage, 'playwright', { carried: false });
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
          sameCommand(step.command, playwrightTestCommand(obligation, tool())),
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
      const declarations = readDeclarations(root, playwrightPackage);
      if (declarations.outcome === 'unknown') return declarations;
      const { atRoot, members, declaring } = declarations;
      // Only the root's Playwright is read: a member's would run specs of its own configuration.
      if (declaring.length > 0)
        return { outcome: 'unknown', reason: atRoot ? 'two_declarations' : 'member_declaration' };
      // A configuration file or script where no manifest declares Playwright may still be run, in
      // a member even when the root declares it.
      for (const folder of atRoot ? members : [undefined, ...members])
        if (mayRunPlaywright(root, folder) !== false)
          return { outcome: 'unknown', reason: 'configuration_without_declaration' };
      if (!atRoot) return { outcome: 'found', files: [], definite: true };
      if (options.tool ? !options.tool() : installed().outcome !== 'found')
        return { outcome: 'unknown', reason: 'launcher_missing' };
      // Intended: a configuration that is code is never evaluated, so its tests stay unknown.
      const read = configuration();
      if (read.outcome !== 'read') return { outcome: 'unknown', reason: 'configuration_code' };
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
    reportExtension: 'json',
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
    command: (obligation) => playwrightTestCommand(obligation, tool()),
    outputs: (report) => [report],
    reportsOnStdout: true,
    listing: (obligation, report) => playwrightListing(obligation, report, tool()),
    inventory(report, step, exact) {
      const listed = readTree(report, root, testDirOf(), 'listing');
      ownFiles(listed.files.keys(), step);
      const details = exact ? caseDetails(listed) : null;
      return [...listed.files]
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([path, cases]) => ({
          path,
          testKind: playwrightTestKind,
          cases,
          ...(exact ? { detail: details?.get(path) ?? null } : {}),
        }));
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
      const listed = readTree(input.listing, root, testDir, 'listing');
      ownFiles(listed.files.keys(), step);
      const run = readTree(input.report, root, testDir, 'report');
      ownFiles(run.files.keys(), step);
      // The run must be the listing: the same cases, each as often, in the same projects.
      for (const key of new Set([...listed.cases.keys(), ...run.cases.keys()]))
        if ((listed.cases.get(key) ?? 0) !== (run.cases.get(key) ?? 0))
          throw new PlaywrightReportRefusal('listing_mismatch');
      // A case that passed only on a later attempt is no first-attempt pass.
      if (run.entries.some((entry) => entry.outcome === 'retried'))
        throw new PlaywrightReportRefusal('retried_case');
      const details = input.exact ? caseDetails(run) : null;
      const expected = input.exact ? caseDetails(listed) : null;
      if (!!expected !== !!details) throw new PlaywrightReportRefusal('listing_mismatch');
      if (details && expected) {
        for (const [path, rows] of expected) {
          const ids = new Set(details.get(path)?.map((row) => row.id));
          if (rows.some((row) => !ids.has(row.id)))
            throw new PlaywrightReportRefusal('listing_mismatch');
        }
      }
      const tallies = new Map<string, FileTally>();
      for (const entry of run.entries) {
        const tally = tallies.get(entry.file) ?? { cases: 0, failed: 0, skipped: 0 };
        tally.cases += 1;
        if (entry.outcome === 'failed') tally.failed += 1;
        if (entry.outcome === 'skipped') tally.skipped += 1;
        tallies.set(entry.file, tally);
      }
      const files = [...tallies]
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([path, tally]) => ({
          path,
          testKind: playwrightTestKind,
          cases: tally.cases,
          failed: tally.failed,
          ...(input.exact ? { detail: details?.get(path) ?? null } : {}),
        }));
      const total = files.reduce((sum, file) => sum + file.cases, 0);
      const failed = files.reduce((sum, file) => sum + file.failed, 0);
      const skipped = [...tallies.values()].reduce((sum, tally) => sum + tally.skipped, 0);
      if (total === 0) throw new PlaywrightReportRefusal('empty_run');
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
      for (const entry of run.entries) {
        if (entry.outcome !== 'passed') continue;
        const key = identity(entry.file, entry.name, entry.project);
        const occurrence = (seen.get(key) ?? 0) + 1;
        seen.set(key, occurrence);
        const baselines = baselinesOf(root, entry.file, conditions.platform);
        if (baselines.length === 0) throw new PlaywrightReportRefusal('missing_baseline');
        images.push({
          case: sha256(JSON.stringify([entry.file, entry.name, entry.project, occurrence])),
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
