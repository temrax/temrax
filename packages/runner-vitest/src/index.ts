// The `vitest` runner plugin (REQ-STACK-006, REQ-STACK-010): `vitest run` with Vitest's own JUnit
// reporter, its executable cases listed before the run by `vitest list --json`. It runs inside a
// stack adapter's process; the entry layer composes it, and its answers reach the core only
// through the stack protocol.
//
// Vitest's configuration is code, which the adapter never runs. The runner reads where Vitest is
// declared (the root manifest, the workspace declaration and every member's manifest) and offers
// the files Vitest's default pattern finds below each declaring folder as candidates; every step
// runs the whole suite of one folder as Vitest's own configuration selects it, naming no file, so
// the listing the core runs before the step says which files and cases run (each file must be one
// of the candidates the runner owns), and the step's report must agree with that listing case by
// case. A declaration the runner did not read completely is unknown, never a project without
// Vitest tests.
import { globSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, sep } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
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
import { JUnitRefusal, nativeOutcome, readJUnit } from '@temrax/schema/junit';
import type { Listing } from '@temrax/schema/stack-protocol';
import type { StepBody, StepCommand } from '@temrax/schema/verify';

export const vitestRunnerName = 'vitest';
export const vitestRunnerVersion = 1;
export const vitestTestKind = 'vitest';
/** Vitest's own default include and exclude (read from the installed Vitest 4). */
export const vitestInclude = '**/*.{test,spec}.?(c|m)[jt]s?(x)';
export const vitestExclude: readonly string[] = ['**/node_modules/**', '**/.git/**'];

export type VitestRefusalCode =
  | 'unreadable_report'
  | 'unreadable_results'
  | 'unreadable_listing'
  | 'empty_listing'
  | 'missing_listing'
  | 'foreign_file'
  | 'foreign_step'
  | 'listing_mismatch'
  | 'results_mismatch'
  | 'retried_case'
  | 'empty_run'
  | 'inconsistent_exit';
export class VitestReportRefusal extends Error {
  readonly code: VitestRefusalCode;
  constructor(code: VitestRefusalCode) {
    super(code);
    this.name = 'VitestReportRefusal';
    this.code = code;
  }
}

/** Why the runner cannot say which Vitest tests the project has. */
export type VitestUnknownReason =
  /** The root's or a member's `package.json` is broken, or names Vitest as a peer or optional dependency. */
  | 'manifest_unread'
  /** The workspace declaration lies outside its fixed form (`@temrax/core/workspaces`). */
  | 'workspace_unread'
  /** Vitest is declared at the root and in a member: which suite runs the member's tests is configuration. */
  | 'two_declarations'
  /** A Vitest configuration or workspace file, or a script that runs Vitest, in a folder that does not declare it. */
  | 'configuration_without_declaration'
  /** A member inside another member, so their suites' files overlap. */
  | 'nested_members'
  /** A declaring folder without its own Vitest inside the checkout. */
  | 'launcher_missing'
  /** The installed Vitest names no version, so its listing command is not known. */
  | 'version_unread'
  /** A declaring folder whose default pattern finds no file: its configuration may select others. */
  | 'no_candidate';
export type RunnerTests =
  | { readonly outcome: 'found'; readonly files: readonly string[]; readonly definite: boolean }
  | { readonly outcome: 'unknown'; readonly reason: VitestUnknownReason };
export interface RunnerObligation {
  readonly name: string;
  readonly members: readonly string[];
  readonly capture: boolean;
  /** The workspace member the obligation's commands run in; absent for the root. */
  readonly folder?: string;
}
export interface VitestRunner extends RunnerPlugin {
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
export interface VitestRunnerOptions {
  /** Resolve the project tool from the lockfile before an install. */
  readonly tool?: ((folder?: string) => string | null) | undefined;
  /** Absolute path of the checkout the adapter answers for (its working folder). */
  readonly root: string;
}

/** Where Vitest's JSON results go next to the JUnit report: the same name, `.results.json`. */
export function resultsPath(report: string): string {
  return `${report.replace(/\.xml$/u, '')}.results.json`;
}

/**
 * A path relative to the root as the command running in `folder` names it, `null` when it does not
 * lie below that folder. Vitest resolves its output paths against its own root, which the test
 * command binds to the folder (`--root=.`).
 */
export function pathInFolder(folder: string | undefined, path: string): string | null {
  if (folder === undefined) return path;
  return path.startsWith(`${folder}/`) ? path.slice(folder.length + 1) : null;
}

/**
 * The test command binds Vitest's root to the working folder: a configuration that names another
 * `root` would otherwise move the report and the results out of the folder (Vitest resolves them
 * against its root), where the step does not bind them. The listing keeps the configuration's own
 * root, so it shows every file the configuration selects (a file outside the members refuses the
 * inventory), writes no file, and the report, run under the bound root, must equal it case by case:
 * a run the bound root narrows or moves is no result.
 */
const boundRoot = '--root=.';

/**
 * `vitest run --root=. --reporter=junit --reporter=json --outputFile.junit=<report>
 * --outputFile.json=<results> --retry=0 --allowOnly=false` in `cwd`: the whole suite, the JUnit
 * report and the JSON results, which show a case that passed only on a retry it set itself. The
 * launcher and the report are relative to `cwd`.
 */
type Launcher = string | { readonly tool: string };
export function vitestTestCommand(launcher: Launcher, report: string, cwd = '.'): StepCommand {
  return {
    tool: typeof launcher === 'string' ? 'node' : launcher.tool,
    args: [
      ...(typeof launcher === 'string' ? [launcher] : []),
      'run',
      boundRoot,
      '--reporter=junit',
      '--reporter=json',
      `--outputFile.junit=${report}`,
      `--outputFile.json=${resultsPath(report)}`,
      '--retry=0',
      '--allowOnly=false',
    ],
    cwd,
  };
}

/**
 * Whether the Vitest of this version knows `--staticParse`: from 4.1.0 on (its release notes, and the
 * published packages from 4.1.0-beta.4). `null` for text that is no version.
 */
export function knowsStaticParse(version: string): boolean | null {
  const read = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.exec(version);
  if (read === null) return null;
  const [major, minor, patch] = [Number(read[1]), Number(read[2]), Number(read[3])];
  if (major !== 4) return major > 4;
  if (minor !== 1) return minor > 1;
  return patch > 0 || read[4] === undefined;
}

/**
 * `vitest list --json --allowOnly=false` in `cwd`, under the configuration's own root: the
 * executable cases as JSON on stdout, without running them; the core saves stdout at `report`,
 * relative to the root and below the folder. Vitest 5 reads the files instead of loading them and
 * names a case of `test.each` by its template, which the report never does. `--staticParse=false`
 * loads them again, as every version before does; one that does not know the option refuses it.
 */
export function vitestListing(
  { launcher, staticParse }: Pick<VitestSuite, 'launcher' | 'staticParse'>,
  report: string,
  cwd = '.',
): Listing {
  if (pathInFolder(cwd === '.' ? undefined : cwd, report) === null)
    throw new VitestReportRefusal('foreign_step');
  return {
    tool: typeof launcher === 'string' ? 'node' : launcher.tool,
    args: [
      ...(typeof launcher === 'string' ? [launcher] : []),
      'list',
      '--json',
      '--allowOnly=false',
      ...(staticParse ? ['--staticParse=false'] : []),
    ],
    cwd,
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
function parse(bytes: Uint8Array, code: VitestRefusalCode): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    throw new VitestReportRefusal(code);
  }
}
/** A path Vitest wrote (absolute, with `/`), relative to the root with `/`. */
const fileOf = (root: string, path: string) =>
  relative(root, path.split('/').join(sep)).split(sep).join('/');
/** A case's identity: its file and its titles as Vitest joins them (`describe > test`). */
const identity = (file: string, name: string) => JSON.stringify([file, name]);
const add = (counts: Map<string, number>, key: string) =>
  counts.set(key, (counts.get(key) ?? 0) + 1);

interface Listed {
  readonly identities: ReadonlyMap<string, string> | null;
  readonly byFile: ReadonlyMap<string, CaseDetail[]>;
  readonly cases: ReadonlyMap<string, number>;
  readonly files: ReadonlyMap<string, number>;
}

function sourceLocation(value: unknown): boolean {
  const coordinate = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  return (
    isRecord(value) &&
    Object.keys(value).length === 2 &&
    coordinate(value['line']) &&
    coordinate(value['column'])
  );
}

// Vitest 5 adds a location to each listed case. It is metadata, outside the case identity.
function readListing(bytes: Uint8Array, root: string, exact = false): Listed {
  const document = parse(bytes, 'unreadable_listing');
  if (!Array.isArray(document)) throw new VitestReportRefusal('unreadable_listing');
  const cases = new Map<string, number>();
  const files = new Map<string, number>();
  let available = exact;
  const identities = new Map<string, string>();
  const byFile = new Map<string, CaseDetail[]>();
  for (const entry of document) {
    if (
      !isRecord(entry) ||
      Object.keys(entry).some(
        (key) => key !== 'name' && key !== 'file' && key !== 'projectName' && key !== 'location',
      ) ||
      (entry['location'] !== undefined && !sourceLocation(entry['location'])) ||
      typeof entry['name'] !== 'string' ||
      typeof entry['file'] !== 'string' ||
      (entry['projectName'] !== undefined && typeof entry['projectName'] !== 'string')
    )
      throw new VitestReportRefusal('unreadable_listing');
    const file = fileOf(root, entry['file']);
    const key = identity(file, entry['name']);
    if (exact) {
      // JUnit has no project discriminator. A repeated title cannot be assigned to either project.
      if (!entry['name'].trim() || identities.has(key)) available = false;
      const id = caseIdentity('vitest', [entry['projectName'] ?? '', entry['name']]);
      identities.set(key, id);
      const rows = byFile.get(file) ?? [];
      rows.push({ id, outcome: null });
      byFile.set(file, rows);
    }
    add(cases, key);
    add(files, file);
  }
  if (cases.size === 0) throw new VitestReportRefusal('empty_listing');
  return { cases, files, identities: available ? identities : null, byFile };
}

const withoutControls = (name: string) => name.replaceAll(/[\x00-\x08\x0b\x0c\x0e-\x1f]/gu, '');

/**
 * Vitest writes a name into its JUnit report without the colour codes that its listing and its JSON
 * results keep: Vitest 3 drops the control characters alone, Vitest 5 the whole sequences. This maps
 * each such written form of a case identity back to that identity. A form that is an identity
 * itself, or that two of them would take, maps to none, so two tests never become one.
 */
function writtenForms(identities: ReadonlySet<string>): ReadonlyMap<string, string | null> {
  const forms = new Map<string, string | null>();
  for (const key of identities) {
    const [file, name] = JSON.parse(key) as [string, string];
    if (withoutControls(name) === name) continue;
    const written = [name, stripVTControlCharacters(name)].map(withoutControls);
    for (const form of new Set(written.map((title) => identity(file, title))))
      forms.set(form, identities.has(form) || forms.has(form) ? null : key);
  }
  return forms;
}

/** How a case ended, in the classes the JUnit report and the JSON results share. */
type Ending = 'passed' | 'failed' | 'skipped';
/** A case's identity with how it ended. */
const ended = (key: string, ending: Ending) => JSON.stringify([key, ending]);
const endings: Readonly<Record<string, Ending>> = {
  passed: 'passed',
  failed: 'failed',
  skipped: 'skipped',
  pending: 'skipped',
  todo: 'skipped',
  disabled: 'skipped',
};

/**
 * Vitest's JSON results, read for what the JUnit report does not show: a case that passed after a
 * failed attempt (its `failureMessages` keep the failure) refuses. Each case is read with its
 * identity (file, `ancestorTitles` and `title` joined by ` > `, as the JUnit report names it) and how
 * it ended.
 */
function readResults(bytes: Uint8Array, root: string): ReadonlyMap<string, number> {
  const document = parse(bytes, 'unreadable_results');
  if (!isRecord(document) || !Array.isArray(document['testResults']))
    throw new VitestReportRefusal('unreadable_results');
  const cases = new Map<string, number>();
  for (const result of document['testResults']) {
    if (
      !isRecord(result) ||
      typeof result['name'] !== 'string' ||
      !Array.isArray(result['assertionResults'])
    )
      throw new VitestReportRefusal('unreadable_results');
    const file = fileOf(root, result['name']);
    for (const assertion of result['assertionResults']) {
      if (
        !isRecord(assertion) ||
        typeof assertion['status'] !== 'string' ||
        !Object.hasOwn(endings, assertion['status']) ||
        typeof assertion['title'] !== 'string' ||
        !Array.isArray(assertion['ancestorTitles']) ||
        !assertion['ancestorTitles'].every((title) => typeof title === 'string') ||
        !Array.isArray(assertion['failureMessages'])
      )
        throw new VitestReportRefusal('unreadable_results');
      const ending = endings[assertion['status']]!;
      if (ending === 'passed' && assertion['failureMessages'].length > 0)
        throw new VitestReportRefusal('retried_case');
      const name = [...(assertion['ancestorTitles'] as string[]), assertion['title']].join(' > ');
      add(cases, ended(identity(file, name), ending));
    }
  }
  return cases;
}

interface FileTally {
  cases: number;
  failed: number;
  skipped: number;
}

/**
 * Vitest's JUnit report: one `<testsuite>` per file named by its path relative to Vitest's root (the
 * step's folder), each case's `classname` that path. Every case must come from a member; the report must agree with the
 * listing case by case (each listed case reported; each passed case listed; a case outside the
 * listing may only fail or be skipped, as a file that fails to load or a case skipped when listed);
 * the JSON results show no case passed on a retry and end every case as the report does; the exit code
 * must be 1 exactly when a case failed; a run without a case is no result.
 */
export function readVitestEvidence(input: {
  readonly exact?: boolean;
  readonly report: Uint8Array;
  readonly results: Uint8Array;
  readonly listing: Uint8Array | null;
  readonly step: StepBody;
  readonly exit: number | null;
  readonly root: string;
  /** The workspace member the step ran in, absent for the root. */
  readonly folder?: string;
}): RunnerEvidence {
  if (input.listing === null) throw new VitestReportRefusal('missing_listing');
  const inRoot = (path: string) => (input.folder === undefined ? path : `${input.folder}/${path}`);
  const listed = readListing(input.listing, input.root, input.exact);
  const details = new Map<string, CaseDetail[]>();
  let complete = listed.identities !== null;
  const members = new Set(input.step.members);
  for (const file of listed.files.keys())
    if (!members.has(file)) throw new VitestReportRefusal('foreign_file');
  let cases;
  try {
    cases = readJUnit(input.report).cases;
  } catch (error) {
    if (error instanceof JUnitRefusal) throw new VitestReportRefusal('unreadable_report');
    throw error;
  }
  const results = readResults(input.results, input.root);
  // A skipped case is in no listing; the JSON results have it under its own name.
  const named = [...results.keys()].map((entry) => (JSON.parse(entry) as [string, Ending])[0]);
  const forms = writtenForms(new Set([...listed.cases.keys(), ...named]));
  const reported = new Map<string, number>();
  const passed = new Map<string, number>();
  const outcomes = new Map<string, number>();
  const tallies = new Map<string, FileTally>();
  for (const testcase of cases) {
    const named = testcase.classname;
    if (named === null || testcase.suites.length !== 1 || testcase.suites[0] !== named)
      throw new VitestReportRefusal('unreadable_report');
    const file = inRoot(named);
    if (!members.has(file)) throw new VitestReportRefusal('foreign_file');
    const ending = nativeOutcome('vitest', testcase);
    if (ending === null) throw new VitestReportRefusal('unreadable_report');
    const written = identity(file, testcase.name);
    const key = forms.get(written) ?? written;
    add(reported, key);
    const tally = tallies.get(file) ?? { cases: 0, failed: 0, skipped: 0 };
    tally.cases += 1;

    if (ending === 'failed') tally.failed += 1;
    if (ending === 'skipped') tally.skipped += 1;
    if (ending === 'passed') add(passed, key);
    if (complete) {
      const id = listed.identities?.get(key);
      if (!id || reported.get(key) !== 1) complete = false;
      else {
        const rows = details.get(file) ?? [];
        rows.push({ id, outcome: ending });
        details.set(file, rows);
      }
    }
    add(outcomes, ended(key, ending));
    tallies.set(file, tally);
  }
  for (const [key, count] of listed.cases)
    if ((reported.get(key) ?? 0) < count) throw new VitestReportRefusal('listing_mismatch');
  for (const [key, count] of passed)
    if (count > (listed.cases.get(key) ?? 0)) throw new VitestReportRefusal('listing_mismatch');
  // The JSON results must be the JUnit report case by case and ending by ending; only a failing
  // case of the report may be missing from them (Vitest writes a file that fails to load as a
  // failing case of the report and as no case of the results).
  for (const key of new Set([...results.keys(), ...outcomes.keys()])) {
    const inResults = results.get(key) ?? 0;
    const inReport = outcomes.get(key) ?? 0;
    const [title, ending] = JSON.parse(key) as [string, Ending];
    const mayBeFileFailure = ending === 'failed' && (!input.exact || !listed.cases.has(title));
    if (mayBeFileFailure ? inResults > inReport : inResults !== inReport)
      throw new VitestReportRefusal('results_mismatch');
  }
  const files = [...tallies]
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(([path, tally]) => {
      // Every listed occurrence was reported and every pass was listed. Only failures
      // or skips can account for this difference, even when titles repeat.
      const extra = tally.cases - (listed.files.get(path) ?? 0);
      return {
        path,
        testKind: vitestTestKind,
        cases: tally.cases,
        failed: tally.failed,
        ...(input.exact ? { detail: complete ? details.get(path)! : null } : {}),
        ...(input.exact && extra > 0 ? { unlistedNonPassing: extra } : {}),
      };
    });
  const total = files.reduce((sum, file) => sum + file.cases, 0);
  const failed = files.reduce((sum, file) => sum + file.failed, 0);
  const skipped = [...tallies.values()].reduce((sum, tally) => sum + tally.skipped, 0);
  if (total === 0) throw new VitestReportRefusal('empty_run');
  if (input.exit !== (failed > 0 ? 1 : 0)) throw new VitestReportRefusal('inconsistent_exit');
  return {
    cases: { total, passed: total - failed - skipped, failed, skipped },
    files,
    fingerprint: null,
    images: [],
  };
}

/** One Vitest suite: the folder it runs in, its launcher relative to that folder, its candidates. */
export interface VitestSuite {
  /** The declaring workspace member, absent for the root. */
  readonly folder?: string;
  readonly launcher: Launcher;
  /** Whether the installed Vitest knows `--staticParse`. */
  readonly staticParse: boolean;
  /** Vitest's default pattern below the folder, relative to the root with `/`, sorted. */
  readonly files: readonly string[];
}
/** What the runner read of where Vitest is declared. */
export type VitestReading =
  /** Vitest is declared nowhere the runner read completely: the project has no Vitest tests. */
  | { readonly outcome: 'none' }
  /** The root's suite, or one suite per declaring member, sorted by folder. */
  | { readonly outcome: 'suites'; readonly suites: readonly VitestSuite[] }
  | { readonly outcome: 'unknown'; readonly reason: VitestUnknownReason };

/** The files Vitest itself loads as its configuration or workspace, whether or not it is declared. */
const configurationFile = /^vitest\.(?:config|workspace)\.(?:[cm]?[jt]s|json)$/u;

const absolute = (root: string, folder: string | undefined) =>
  folder === undefined ? root : join(root, ...folder.split('/'));

/**
 * Whether the folder may run Vitest without declaring it: a Vitest configuration or workspace file,
 * or a script of its manifest that names `vitest`; `null` when the folder or its scripts are
 * unreadable.
 */
function mayRunVitest(root: string, folder: string | undefined): boolean | null {
  let configured: boolean;
  try {
    configured = readdirSync(absolute(root, folder)).some((name) => configurationFile.test(name));
  } catch {
    return null;
  }
  const manifest = readProjectManifest(absolute(root, folder));
  const scripted = manifest === null ? null : scriptsName(manifest, 'vitest');
  return scripted === null ? null : configured || scripted;
}

/** Vitest's default pattern below the folder, relative to the root with `/`, sorted. */
function candidatesBelow(root: string, folder: string | undefined): readonly string[] {
  const found = globSync(vitestInclude, {
    cwd: absolute(root, folder),
    exclude: [...vitestExclude],
  }).map((file) => {
    const path = file.split(sep).join('/');
    return folder === undefined ? path : `${folder}/${path}`;
  });
  return [...new Set(found)].sort();
}

/** The version of the Vitest that Node's resolver finds from the folder, or `null`. */
function installedVersion(root: string, folder: string | undefined): string | null {
  try {
    const from = createRequire(join(absolute(root, folder), 'package.json'));
    const manifest: unknown = JSON.parse(readFileSync(from.resolve('vitest/package.json'), 'utf8'));
    return isRecord(manifest) && typeof manifest['version'] === 'string'
      ? manifest['version']
      : null;
  } catch {
    return null;
  }
}

function suiteIn(
  root: string,
  folder: string | undefined,
  resolveTool: VitestRunnerOptions['tool'],
): VitestSuite | VitestUnknownReason {
  let launcher: Launcher;
  let staticParse: boolean;
  if (resolveTool) {
    const tool = resolveTool(folder);
    if (!tool) return 'launcher_missing';
    launcher = { tool };
    // A plan needs no installed Vitest. Without a readable version nothing starts either: the CLI
    // binds the tool only to an installed package of exactly the lockfile's version.
    staticParse = knowsStaticParse(installedVersion(root, folder) ?? '') ?? false;
  } else {
    const found = findPackageBin(root, 'vitest', 'vitest', folder === undefined ? {} : { folder });
    if (found.outcome !== 'found') return 'launcher_missing';
    launcher = found.launcher;
    const known = knowsStaticParse(found.version);
    if (known === null) return 'version_unread';
    staticParse = known;
  }
  // Vitest's own configuration may select files of another pattern: without a single candidate
  // there is no step whose listing could show them, so the suite is unknown.
  const files = candidatesBelow(root, folder);
  if (files.length === 0) return 'no_candidate';
  return { ...(folder === undefined ? {} : { folder }), launcher, staticParse, files };
}

const encloses = (outer: string, inner: string) => inner.startsWith(`${outer}/`);

/**
 * Where Vitest is declared in the project at `root`, read completely or not at all: the root's
 * manifest, the workspace declaration in its fixed form, every member's manifest, and the folders
 * that hold a Vitest configuration file. "None" only when every one of them was read and none
 * declares Vitest; the root's suite when only the root declares it; one suite per declaring member
 * when only members do; anything else unknown.
 */
export function readVitestSuites(
  root: string,
  resolveTool?: VitestRunnerOptions['tool'],
): VitestReading {
  const unknown = (reason: VitestUnknownReason) => ({ outcome: 'unknown', reason }) as const;
  const declarations = readDeclarations(root, 'vitest');
  if (declarations.outcome === 'unknown') return unknown(declarations.reason);
  const { atRoot, members, declaring } = declarations;
  const undeclared: (string | undefined)[] = [
    ...(atRoot ? [] : [undefined]),
    ...members.filter((member) => !declaring.includes(member)),
  ];
  // Which suite runs a member's tests when both declare Vitest is in configuration code.
  if (atRoot && declaring.length > 0) return unknown('two_declarations');
  // A configuration or script where no manifest declares Vitest may still be run (a root
  // `projects` list, a hoisted Vitest): no reading says by which suite.
  for (const folder of undeclared)
    if (mayRunVitest(root, folder) !== false) return unknown('configuration_without_declaration');
  if (!atRoot && declaring.length === 0) return { outcome: 'none' };
  const folders: readonly (string | undefined)[] = atRoot ? [undefined] : declaring;
  if (!atRoot && members.some((outer) => members.some((inner) => encloses(outer, inner))))
    return unknown('nested_members');
  const suites: VitestSuite[] = [];
  for (const folder of folders) {
    const suite = suiteIn(root, folder, resolveTool);
    if (typeof suite === 'string') return unknown(suite);
    suites.push(suite);
  }
  return { outcome: 'suites', suites };
}

/** The label suffix of the obligation of the `index`-th declaring member (from 1). */
const memberObligation = (index: number) => `w${index}`;

export function vitestRunner(options: VitestRunnerOptions): VitestRunner {
  const { root } = options;
  const suites = (): readonly VitestSuite[] => {
    const reading = readVitestSuites(root, options.tool);
    return reading.outcome === 'suites' ? reading.suites : [];
  };
  const suiteFor = (folder: string | undefined): VitestSuite | null =>
    suites().find((suite) => suite.folder === folder) ?? null;
  // Steps are proposed only for a project whose suites were read, so the suite is there.
  const requiredSuite = (folder: string | undefined): VitestSuite => {
    const suite = suiteFor(folder);
    if (suite === null) throw new VitestReportRefusal('foreign_step');
    return suite;
  };
  const folderOf = (step: StepDraft) => (step.command.cwd === '.' ? undefined : step.command.cwd);
  const ownStep = (step: StepDraft): boolean => {
    if (
      step.class !== 'test' ||
      step.runner !== vitestRunnerName ||
      step.testKind !== vitestTestKind ||
      step.members.length === 0 ||
      step.needs.window ||
      step.outputs.length !== 2
    )
      return false;
    const folder = folderOf(step);
    const suite = suiteFor(folder);
    const [results, report] = step.outputs as readonly [string, string];
    const reportInFolder = pathInFolder(folder, report);
    return (
      suite !== null &&
      reportInFolder !== null &&
      results === resultsPath(report) &&
      (folder === undefined || step.members.every((member) => encloses(folder, member))) &&
      sameCommand(step.command, vitestTestCommand(suite.launcher, reportInFolder, step.command.cwd))
    );
  };
  const runner: VitestRunner = {
    runner: vitestRunnerName,
    runnerVersion: vitestRunnerVersion,
    testKind: vitestTestKind,
    tests(): RunnerTests {
      const reading = readVitestSuites(root, options.tool);
      if (reading.outcome === 'unknown') return reading;
      if (reading.outcome === 'none') return { outcome: 'found', files: [], definite: true };
      const files = [...new Set(reading.suites.flatMap((suite) => suite.files))].sort();
      return { outcome: 'found', files, definite: false };
    },
    wholeSuite: true,
    reportExtension: 'xml',
    obligations(members) {
      const read = suites();
      if (read.length === 1 && read[0]!.folder === undefined)
        return [{ name: '', members, capture: false }];
      // One obligation per declaring member, each with the group's members below it.
      return read.map((suite, index) => ({
        name: memberObligation(index + 1),
        members: members.filter((member) => encloses(suite.folder!, member)),
        capture: false,
        folder: suite.folder!,
      }));
    },
    command(obligation, report) {
      const suite = requiredSuite(obligation.folder);
      const reportInFolder = pathInFolder(obligation.folder, report);
      if (reportInFolder === null) throw new VitestReportRefusal('foreign_step');
      return vitestTestCommand(suite.launcher, reportInFolder, obligation.folder ?? '.');
    },
    outputs: (report) => [resultsPath(report), report].sort(),
    reportsOnStdout: false,
    listing(obligation, report) {
      const suite = requiredSuite(obligation.folder);
      return vitestListing(suite, report, obligation.folder ?? '.');
    },
    inventory(report, step, exact) {
      const listed = readListing(report, root, exact);
      const members = new Set(step.members);
      for (const file of listed.files.keys())
        if (!members.has(file)) throw new VitestReportRefusal('foreign_file');
      return [...listed.files]
        .sort(([left], [right]) => (left < right ? -1 : 1))
        .map(([path, cases]) => ({
          path,
          testKind: vitestTestKind,
          cases,
          ...(exact ? { detail: listed.identities ? listed.byFile.get(path)! : null } : {}),
        }));
    },
    qualify(step): Qualification {
      // Vitest captures no image: an image obligation is never this runner's.
      if (step.needs.capture) return { outcome: 'blocked', reason: 'capture_unproven' };
      return ownStep(step)
        ? { outcome: 'qualified', reason: null }
        : { outcome: 'blocked', reason: 'runner_unqualified' };
    },
    read(input) {
      if (!ownStep(input.step)) throw new VitestReportRefusal('foreign_step');
      const [results] = input.outputs;
      if (results === undefined || input.outputs.length !== 1)
        throw new VitestReportRefusal('foreign_step');
      const folder = folderOf(input.step);
      return readVitestEvidence({
        ...input,
        results,
        root,
        ...(folder === undefined ? {} : { folder }),
      });
    },
    evidence(report, step, exit) {
      return runner.read({ report, outputs: [], listing: null, step, exit });
    },
  };
  return Object.freeze(runner);
}
