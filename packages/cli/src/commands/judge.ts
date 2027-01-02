// What the reports of one test command mean (`docs/design/test-commands.md`, "Green, red and
// blocked"). The runner writes an index of the reports it copied; the adapter and the answer of
// the CLI judge it here in the same way. A run is green only when every expected report is there,
// each one is readable, no case failed and at least one passed.
import { createHash } from 'node:crypto';
import type { ReportPlace } from '@temrax/schema/config';
import { commandReportFolder as reportFolder } from '@temrax/verify';
import { readReport } from './formats/index.ts';
import type { ReportReader } from './formats/types.ts';
import { isReported, type Reported } from './values.ts';
import { MODULE, moduleOf } from './patterns.ts';

/** Display-only callback receiving each failed occurrence's 0-based index in `failed`, name, bounded message and optional source. */
export type JudgedFailureSink = (
  failedIndex: number,
  id: string,
  message: string,
  file?: string,
) => void;

export interface ExpectedReports {
  readonly files: string;
  readonly optional: boolean;
  /** The folders that must have a report here. */
  readonly modules: readonly string[];
}

export interface CopiedReport {
  /** Relative to the command's folder, or below `{reports}/`. */
  readonly path: string;
  readonly size: number;
  readonly sha256: string;
}

/** The one report of a command's step. */
export interface ReportIndex {
  readonly schemaVersion: 1;
  readonly kind: 'command-reports';
  readonly command: string;
  /** Why the runner could not start the command or accept its reports. */
  readonly refusal: string | null;
  /** Files that lie at an expected place and could not be copied. */
  readonly problems: readonly string[];
  readonly exit: number | null;
  /** The runner, its parent and the command itself, with the time the command ran. */
  readonly process: {
    readonly runner: number;
    readonly parent: number;
    readonly command: number | null;
    readonly startedAt: number;
    readonly endedAt: number;
  };
  readonly expected: 'stdout' | 'none' | readonly ExpectedReports[];
  readonly reports: readonly CopiedReport[];
  readonly values?: Reported;
}

export interface Judgement {
  readonly passed: number;
  readonly failed: readonly string[];
  readonly skipped: number;
  readonly flaky: readonly string[];
  /** Why the reports prove nothing; empty when they are complete and readable. */
  readonly problems: readonly string[];
}

export const STDOUT_REPORT = '(standard output)';
export const CHECK_EXIT_PROBLEM = /^The check ended with exit code \d+\.$/u;

/** Whether a problem sentence reports missing or overwritten Gradle XML reports. */
export const isMissingGradleReportProblem = (problem: string) =>
  /^Gradle (?:task |ran )/u.test(problem);

export { commandIndex as indexPath, commandReportFolder as reportFolder } from '@temrax/verify';
export const copyPath = (name: string, index: number) => `${reportFolder(name)}/copies/${index}`;
/** What the command printed, without the standard output when that is the report itself. */
export const outputPath = (name: string) => `${reportFolder(name)}/output`;

const isText = (value: unknown): value is string => typeof value === 'string';
const isCount = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;
const isList = <T>(value: unknown, entry: (item: unknown) => item is T): value is T[] =>
  Array.isArray(value) && value.every(entry);
const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

/** Reads an index; `null` for anything the runner of `command` does not write. */
export function readIndex(bytes: Uint8Array, command: string): ReportIndex | null {
  let value: Record<string, unknown>;
  try {
    value = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  } catch {
    return null;
  }
  const ran = record(value.process);
  const valid =
    value.schemaVersion === 1 &&
    value.kind === 'command-reports' &&
    (!Object.hasOwn(value, 'values') ||
      (value.exit === 0 && value.refusal === null && isReported(value.values))) &&
    value.command === command &&
    (value.refusal === null || isText(value.refusal)) &&
    isList(value.problems, isText) &&
    (value.exit === null || isCount(value.exit)) &&
    [ran.runner, ran.parent, ran.startedAt, ran.endedAt].every(isCount) &&
    (ran.command === null || isCount(ran.command)) &&
    (value.expected === 'stdout' ||
      value.expected === 'none' ||
      isList(value.expected, (item): item is ExpectedReports => {
        const { files, optional, modules } = record(item);
        return isText(files) && typeof optional === 'boolean' && isList(modules, isText);
      })) &&
    isList(value.reports, (item): item is CopiedReport => {
      const { path, size, sha256 } = record(item);
      return isText(path) && isCount(size) && isText(sha256);
    });
  return valid ? (value as unknown as ReportIndex) : null;
}

/** What `place` expects; `modules` are the folders its patterns name in the tree. */
export function expectedReports(place: ReportPlace, modules: readonly string[]): ExpectedReports {
  return { files: place.files, optional: place.optional ?? false, modules };
}

/** Whether the command exited non-zero without writing any report bytes (e.g. compile failure). */
export function endedWithoutReport(index: ReportIndex): boolean {
  return (
    index.exit !== null &&
    index.exit !== 0 &&
    (index.reports.length === 0 ||
      (index.expected === 'stdout' && index.reports.every((entry) => entry.size === 0)))
  );
}

/** Judges the reports of one command; `read` gives the bytes of the copy with that number. */
export function judgeReports(
  index: ReportIndex,
  reader: ReportReader,
  read: (index: number) => Uint8Array | null,
  onFailure?: JudgedFailureSink,
  onFailedReport?: (reportIndex: number, bytes: Uint8Array) => void,
  onUnreadableReport?: (bytes: Uint8Array) => void,
): Judgement {
  if (index.refusal !== null)
    return { passed: 0, failed: [], skipped: 0, flaky: [], problems: [index.refusal] };
  if (index.expected === 'none')
    return {
      passed: 0,
      failed: [],
      skipped: 0,
      flaky: [],
      problems: ['The index declares no test reports.'],
    };
  const problems = [...index.problems];
  if (endedWithoutReport(index)) {
    // A copy error cannot tell us whether the command wrote a report.
    if (problems.every(isMissingGradleReportProblem))
      problems.unshift(
        `The command ended with exit code ${index.exit} before writing any test report.`,
      );
    return { passed: 0, failed: [], skipped: 0, flaky: [], problems };
  }
  const failed: string[] = [];
  const flaky: string[] = [];
  let passed = 0;
  let skipped = 0;
  const counts = index.reports.map(({ path, size, sha256 }, number) => {
    const bytes = read(number);
    if (
      bytes === null ||
      bytes.length !== size ||
      createHash('sha256').update(bytes).digest('hex') !== sha256
    ) {
      problems.push(`The copy of the report "${path}" changed after the command.`);
      return 0;
    }
    const reading = readReport(reader, bytes, onFailure !== undefined);
    if (reading.outcome === 'unreadable') {
      onUnreadableReport?.(bytes);
      problems.push(`The report "${path}" is unreadable: ${reading.problem}.`);
      return 0;
    }
    const before = failed.length;
    for (const entry of reading.cases) {
      if (entry.outcome === 'failed') {
        if (entry.message !== undefined)
          onFailure?.(failed.length, entry.id, entry.message, entry.file);
        failed.push(entry.id);
      } else if (entry.outcome === 'passed') {
        passed++;
        if (entry.flaky) flaky.push(entry.id);
      } else skipped++;
    }
    if (failed.length > before) onFailedReport?.(number, bytes);
    return reading.cases.length;
  });
  if (index.expected === 'stdout') {
    if (index.reports.length === 0) problems.push('The command wrote no report.');
  } else
    for (const { files, optional, modules } of index.expected) {
      const places = index.reports.map(({ path }) => moduleOf(files, path));
      const inModules = files.startsWith(MODULE);
      const where = inModules ? files.slice(MODULE.length) : files;
      if (!optional && places.every((place) => place === null))
        problems.push(`No report at "${where}"${inModules ? ' in any module' : ''}.`);
      for (const module of modules)
        if (!places.some((place, number) => place === module && counts[number]! > 0))
          problems.push(
            // A build that failed says nothing about a module it did not reach.
            index.exit === 0
              ? `The module "${module}" has no report with a test at "${where}". If its tests are switched off on purpose, add "!${module}" to "modules" in temrax.config.json.`
              : `The command ended with exit code ${index.exit} before the module "${module}" had a report with a test at "${where}".`,
          );
    }
  if (failed.length === 0 && passed === 0 && problems.length === 0)
    problems.push(
      skipped === 0 ? 'The reports name no test.' : `No test ran: ${skipped} skipped, 0 passed.`,
    );
  return {
    passed,
    failed,
    skipped,
    flaky,
    problems,
  };
}

/** Judges one configured `exit-code` check command as a single case named like the command. */
export function judgeCheck(index: ReportIndex): Judgement {
  if (index.refusal !== null)
    return { passed: 0, failed: [], skipped: 0, flaky: [], problems: [index.refusal] };
  const problems = [...index.problems];
  if (index.expected !== 'none')
    problems.push('The check index does not declare exit-code results.');
  if (index.reports.length > 0) problems.push('An exit-code check must not collect report files.');
  if (index.process.command === null) problems.push('The check did not start a process.');
  if (index.exit === null) problems.push('The check did not report an exit code.');
  if (problems.length > 0) return { passed: 0, failed: [], skipped: 0, flaky: [], problems };
  if (index.exit === 0) return { passed: 1, failed: [], skipped: 0, flaky: [], problems: [] };
  return {
    passed: 0,
    failed: [index.command],
    skipped: 0,
    flaky: [],
    problems: [`The check ended with exit code ${index.exit}.`],
  };
}
