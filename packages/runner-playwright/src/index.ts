// The `playwright` runner plugin (REQ-STACK-006, REQ-STACK-010): `playwright test` with its own
// JUnit reporter on stdout, its cases listed before the run with `--list --reporter=json`, and image
// evidence only for an image obligation with proven capture conditions (record 0004 decisions 6
// and 7). It runs inside a stack adapter's process; the entry layer composes it.
//
// Its command names the tool `playwright`, which the core resolves to the project's own Node
// running the project's Playwright: the launcher's path (below a scoped package) is not one the
// step argument grammar carries. Image cases carry Playwright's tag `@image`; an image obligation
// is a spec file with a baseline folder (`<spec>-snapshots/`), run with `--update-snapshots=none`.
import { createHash } from 'node:crypto';
import { existsSync, globSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, posix, relative, sep } from 'node:path';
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

export { captureConditions } from './capture.ts';
export type { CaptureConditions } from './capture.ts';

export const playwrightRunnerName = 'playwright';
export const playwrightRunnerVersion = 1;
export const playwrightTestKind = 'playwright';
/** Playwright's own default `testMatch` (read from the installed Playwright 1.61). */
export const playwrightTestMatch = '**/*.@(spec|test).?(c|m)[jt]s?(x)';
/** The grep form of the tag `@image` the argument grammar carries (no leading `@`). */
export const imageGrep = '.@image';
const configurationNames = ['ts', 'mts', 'cts', 'js', 'mjs', 'cjs'].map(
  (extension) => `playwright.config.${extension}`,
);
const carriedFolder =
  /^(?:(?![-+])(?!\.\.?(?:\/|$))[A-Za-z0-9._+-]+\/)*(?![-+])(?!\.\.?$)[A-Za-z0-9._+-]+$/u;

export type PlaywrightRefusalCode =
  | 'unreadable_report'
  | 'unreadable_listing'
  | 'missing_listing'
  | 'foreign_file'
  | 'foreign_step'
  | 'listing_mismatch'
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
  obligations(members: readonly string[]): readonly RunnerObligation[];
  command(obligation: RunnerObligation, report: string): StepCommand;
  readonly reportsOnStdout: boolean;
  listing(obligation: RunnerObligation, report: string): Listing | null;
  inventory(report: Uint8Array, step: StepBody): readonly InventoryFile[];
  read(input: {
    readonly report: Uint8Array;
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

type Configuration =
  | { readonly outcome: 'read'; readonly testDir: string; readonly text: string }
  | { readonly outcome: 'unknown' };

/**
 * The test folder of the project's Playwright configuration, read from its text, never run: no
 * configuration file means Playwright's default (the root); `testDir` once as a plain relative
 * string literal; anything that changes which files are tests (`testMatch`, `testIgnore`, a second
 * `testDir`, a computed one) is unknown.
 */
export function readConfiguration(root: string): Configuration {
  const present = configurationNames.filter((name) => existsSync(join(root, name)));
  if (present.length > 1) return { outcome: 'unknown' };
  if (present.length === 0) return { outcome: 'read', testDir: '.', text: '' };
  let text: string;
  try {
    text = readFileSync(join(root, present[0]!), 'utf8');
  } catch {
    return { outcome: 'unknown' };
  }
  if (/\b(?:testMatch|testIgnore)\b/u.test(text)) return { outcome: 'unknown' };
  const mentions = text.match(/\btestDir\b/gu)?.length ?? 0;
  if (mentions === 0) return { outcome: 'read', testDir: '.', text };
  if (mentions > 1) return { outcome: 'unknown' };
  const literal = /\btestDir\s*:\s*(['"])([^'"\n]{1,256})\1/u.exec(text);
  if (literal === null) return { outcome: 'unknown' };
  const folder = posix.normalize(literal[2]!).replace(/\/$/u, '');
  if (folder === '.') return { outcome: 'read', testDir: '.', text };
  if (!carriedFolder.test(folder)) return { outcome: 'unknown' };
  return { outcome: 'read', testDir: folder, text };
}

/** `playwright test --reporter=junit --retries=0 … -- <members…>`, the JUnit report on stdout. */
export function playwrightTestCommand(obligation: RunnerObligation): StepCommand {
  return {
    tool: 'playwright',
    args: [
      'test',
      '--reporter=junit',
      '--retries=0',
      '--pass-with-no-tests',
      '--update-snapshots=none',
      obligation.capture ? `--grep=${imageGrep}` : `--grep-invert=${imageGrep}`,
      '--',
      ...obligation.members,
    ],
    cwd: '.',
  };
}

/** `playwright test --list --reporter=json … -- <members…>`, the listing on stdout. */
export function playwrightListing(obligation: RunnerObligation, report: string): Listing {
  const command = playwrightTestCommand(obligation);
  return {
    tool: command.tool,
    args: [
      'test',
      '--list',
      '--reporter=json',
      obligation.capture ? `--grep=${imageGrep}` : `--grep-invert=${imageGrep}`,
      '--',
      ...obligation.members,
    ],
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

/** The listed cases per file of Playwright's JSON listing (`config.rootDir`, nested `suites`). */
function readListing(bytes: Uint8Array, root: string): ReadonlyMap<string, number> {
  let document: unknown;
  try {
    document = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new PlaywrightReportRefusal('unreadable_listing');
  }
  if (!isRecord(document) || !isRecord(document['config']) || !Array.isArray(document['suites']))
    throw new PlaywrightReportRefusal('unreadable_listing');
  const rootDir = document['config']['rootDir'];
  if (typeof rootDir !== 'string') throw new PlaywrightReportRefusal('unreadable_listing');
  const counts = new Map<string, number>();
  const visit = (suite: unknown): void => {
    if (!isRecord(suite) || typeof suite['file'] !== 'string')
      throw new PlaywrightReportRefusal('unreadable_listing');
    const file = relative(root, join(rootDir, suite['file'])).split(sep).join('/');
    const specs = suite['specs'] ?? [];
    const suites = suite['suites'] ?? [];
    if (!Array.isArray(specs) || !Array.isArray(suites))
      throw new PlaywrightReportRefusal('unreadable_listing');
    for (const spec of specs) {
      if (!isRecord(spec) || !Array.isArray(spec['tests']))
        throw new PlaywrightReportRefusal('unreadable_listing');
      counts.set(file, (counts.get(file) ?? 0) + spec['tests'].length);
    }
    for (const child of suites) visit(child);
  };
  for (const suite of document['suites']) visit(suite);
  return counts;
}

interface FileTally {
  cases: number;
  failed: number;
  skipped: number;
  passing: JUnitCase[];
}

export function playwrightRunner(options: PlaywrightRunnerOptions): PlaywrightRunner {
  const { root } = options;
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const architecture = options.architecture ?? process.arch;
  const installed = () =>
    findPackageBin(root, '@playwright/test', 'playwright', { carried: false });
  const configuration = () => readConfiguration(root);
  const memberOf = (testDir: string, name: string) =>
    testDir === '.' ? name : `${testDir}/${name}`;

  const ownStep = (step: StepDraft): boolean => {
    if (
      step.class !== 'test' ||
      step.runner !== playwrightRunnerName ||
      step.testKind !== playwrightTestKind ||
      step.members.length === 0 ||
      step.outputs.length !== 1 ||
      step.needs.window
    )
      return false;
    const obligation = { name: '', members: step.members, capture: step.needs.capture };
    return sameCommand(step.command, playwrightTestCommand(obligation));
  };
  const capture = () => {
    const found = installed();
    const read = configuration();
    if (found.outcome !== 'found' || read.outcome !== 'read')
      return { outcome: 'unproven' } as const;
    return captureConditions({
      manifest: join(root, found.launcher, '..', 'package.json'),
      version: found.version,
      configuration: read.text,
      environment,
      platform,
      architecture,
    });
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
    obligations(members) {
      const images = members.filter((member) => {
        const folder = join(root, `${member}-snapshots`);
        return existsSync(folder) && statSync(folder).isDirectory();
      });
      return [
        { name: '', members, capture: false },
        ...(images.length > 0 ? [{ name: 'image', members: images, capture: true }] : []),
      ];
    },
    command: (obligation) => playwrightTestCommand(obligation),
    reportsOnStdout: true,
    listing: (obligation, report) => playwrightListing(obligation, report),
    inventory(report, step) {
      const listed = readListing(report, root);
      const members = new Set(step.members);
      for (const file of listed.keys())
        if (!members.has(file)) throw new PlaywrightReportRefusal('foreign_file');
      return [...listed]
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
      const read = configuration();
      if (read.outcome !== 'read') throw new PlaywrightReportRefusal('foreign_step');
      const listed = readListing(input.listing, root);
      const members = new Set(step.members);
      let cases: readonly JUnitCase[];
      try {
        cases = readJUnit(input.report).cases;
      } catch (error) {
        if (error instanceof JUnitRefusal) throw new PlaywrightReportRefusal('unreadable_report');
        throw error;
      }
      const tallies = new Map<string, FileTally>();
      for (const testcase of cases) {
        if (testcase.suites.length !== 1 || testcase.classname !== testcase.suites[0])
          throw new PlaywrightReportRefusal('unreadable_report');
        if (testcase.outcome === 'skipped_failure')
          throw new PlaywrightReportRefusal('unreadable_report');
        const file = memberOf(read.testDir, testcase.suites[0]!);
        if (!members.has(file)) throw new PlaywrightReportRefusal('foreign_file');
        const tally = tallies.get(file) ?? { cases: 0, failed: 0, skipped: 0, passing: [] };
        tally.cases += 1;
        if (testcase.outcome === 'failed' || testcase.outcome === 'errored') tally.failed += 1;
        else if (testcase.outcome === 'skipped') tally.skipped += 1;
        else tally.passing.push(testcase);
        tallies.set(file, tally);
      }
      // The run must be the listing: the same files with the same number of cases.
      for (const file of new Set([...listed.keys(), ...tallies.keys()]))
        if ((listed.get(file) ?? 0) !== (tallies.get(file)?.cases ?? 0))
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
      // A case passes once per project: its occurrence keeps the image evidence unique per case.
      const seen = new Map<string, number>();
      for (const [file, tally] of tallies)
        for (const testcase of tally.passing) {
          const key = JSON.stringify([file, testcase.name]);
          const occurrence = (seen.get(key) ?? 0) + 1;
          seen.set(key, occurrence);
          const baselines = baselinesOf(root, file, conditions.platform);
          if (baselines.length === 0) throw new PlaywrightReportRefusal('missing_baseline');
          images.push({
            case: sha256(JSON.stringify([file, testcase.name, occurrence])),
            capture: sha256(JSON.stringify({ fingerprint: conditions.fingerprint, baselines })),
          });
        }
      return { ...evidence, fingerprint: conditions.fingerprint, images };
    },
    evidence(report, step, exit) {
      return runner.read({ report, listing: null, step, exit });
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
