// The failed steps of a run for its answer, and the steps that passed only on their second attempt:
// the first failed tests by name and the file with the whole report. Both come from the private
// evidence store; a report that cannot be read back leaves them out and changes no verdict. Project
// test commands have an answer of their own.
import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';
import {
  listingPathOf,
  maximumListingBytes,
  readPytestEvidence,
  stripMemoryAddress,
} from '@temrax/runner-pytest';
import { hasFixedSecret } from '@temrax/schema/json-text';
import { nativeOutcome, readJUnit, type JUnitCase } from '@temrax/schema/junit';
import { parseVerifyRecord, type GreenRecord, type StepBody } from '@temrax/schema/verify';
import {
  type Attempt,
  localEvidenceStore,
  readExecutionRecord,
  type Verification,
} from '@temrax/verify';
import { keep, shown } from './commands/answer.ts';
import { formatFailureReasons, shownText, type FailedReason } from './commands/failure-text.ts';
import { readReport, reportReader } from './commands/formats/index.ts';
import { readIndex } from './commands/judge.ts';

export interface VerifiedCases {
  readonly passed: number;
  readonly skipped: number;
  readonly checks?: number;
}

function isStoredCheckIndex(bytes: Uint8Array): boolean {
  if (bytes.find((byte) => byte > 32 && byte < 128) !== '{'.charCodeAt(0)) return false;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const command = (parsed as Record<string, unknown>)['command'];
    if (typeof command !== 'string') return false;
    const index = readIndex(bytes, command);
    return (
      index !== null &&
      index.expected === 'none' &&
      index.reports.length === 0 &&
      index.refusal === null &&
      index.exit === 0
    );
  } catch {
    return false;
  }
}

/** Sums passed and skipped test cases from a stored green record for reuse messages. */
export async function greenCaseCounts(
  evidence: string,
  green: GreenRecord,
): Promise<VerifiedCases | null> {
  try {
    const store = localEvidenceStore(evidence);
    let passed = 0;
    let skipped = 0;
    let checks = 0;
    let counted = false;
    for (const entry of green.steps) {
      let digest: string | null = entry.record;
      for (let hop = 0; hop < 8 && digest !== null; hop += 1) {
        const rawStep = await store.get(digest);
        if (rawStep === null) break;
        const step = parseVerifyRecord(
          new TextDecoder('utf-8', { fatal: true }).decode(rawStep),
          'step-record',
        );
        if (step.origin === 'fresh') {
          if (step.receipt.cases !== null) {
            const reportBytes =
              step.receipt.cases.passed === 1 &&
              step.receipt.cases.skipped === 0 &&
              step.receipt.cases.failed === 0 &&
              step.receipt.report !== null
                ? await store.get(step.receipt.report)
                : null;
            if (reportBytes !== null && isStoredCheckIndex(reportBytes)) {
              checks += step.receipt.cases.passed;
            } else {
              passed += step.receipt.cases.passed;
              skipped += step.receipt.cases.skipped;
            }
            counted = true;
          }
          break;
        }
        digest = step.original.record;
      }
    }
    return counted ? { passed, skipped, ...(checks > 0 ? { checks } : {}) } : null;
  } catch {
    return null;
  }
}

// Carry only the program name to the hint. A symbol keeps it out of the JSON step.
export const programNotFound = Symbol('a failed test did not find a program');

const startErrors = [
  /^(?:Error: )?spawn(?:Sync)? (\S+) ENOENT$/u,
  /^(?:\/(?:usr\/)?bin\/)?(?:sh|bash|dash|ash|zsh): (?:(?:line )?\d+: )?(\S+): (?:command )?not found$/u,
  /^zsh:(?:\d+:)? command not found: (\S+)$/u,
  /^'([^']+)' is not recognized as an internal or external command,?(?:\r?\noperable program or batch file\.)?$/u,
  /^The term '([^']+)' is not recognized as the name of a cmdlet(?:, function, script file, or operable program\.)?$/u,
];

function programName(name: string | undefined): string | undefined {
  // Only a short, bare executable name may leave the report, never a host path.
  return name && /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,79}$/u.test(name) && !hasFixedSecret([name])
    ? name
    : undefined;
}

export function missingProgram(message: string): string | undefined {
  // An assertion can start with a quoted diagnostic and continue with a comparison.
  for (const pattern of startErrors) {
    const match = pattern.exec(message);
    if (match) return programName(match[1]);
  }
  return undefined;
}

function junitProgram(runner: string | null, { failure }: JUnitCase): string | undefined {
  if (!failure?.message) return undefined;
  const { message, text } = failure;
  if (/\bAssertionError\b/u.test(text)) return undefined;
  if (runner !== 'pytest' || !message.startsWith('FileNotFoundError:'))
    return missingProgram(message);

  // Opening a data file raises the same exception. Check where the final error came from.
  const file = /^FileNotFoundError: \[Errno 2\] No such file or directory: '([^'\r\n]+)'$/u;
  const name = file.exec(message)?.[1];
  if (!name || !/(?:^|[/\\\n])subprocess\.py:\d+: FileNotFoundError$/u.test(text.trimEnd()))
    return undefined;
  return programName(name);
}

export interface RedStep {
  readonly step: string;
  readonly failed: readonly string[];
  readonly globalSetup?: true;
  readonly [programNotFound]?: string;
  /** The report with the messages of the failed tests. In a red answer its name says what it is. */
  readonly details?: string;
  /** The beginning of each shown test's own message, cleaned and bounded as for a test command. */
  readonly reasons?: readonly FailedReason[];
}

/** Node names a case by its enclosing suites; the other runners name its file in `classname`. */
const nameOf = (runner: string | null, { suites, classname, name }: JUnitCase) => {
  if (runner === 'node') return [...suites, name].join(' > ');
  const clean = runner === 'pytest' ? stripMemoryAddress(name) : name;
  return classname ? `${classname} ${clean}` : clean;
};

const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry))
    : [];

type ReportedFailures = Pick<RedStep, 'failed' | 'globalSetup' | typeof programNotFound>;

/** The same choice as for a test command: the body of the failure, after its short message. */
function junitMessage({ failure }: JUnitCase): string {
  const short = failure?.message?.trim() ?? '';
  const body = failure?.text.trim() ?? '';
  if (short && body) return body.includes(short) ? body : `${short}\n${body}`;
  return body || short;
}

function failureSummary<T>(
  cases: readonly T[],
  name: (entry: T) => string,
  program: (entry: T) => string | undefined,
  message: (entry: T) => string,
  messages: string[],
): ReportedFailures {
  const failed: string[] = [];
  let missing: string | undefined;
  for (const entry of cases) {
    failed.push(name(entry));
    messages.push(message(entry));
    missing ??= program(entry);
  }
  return { failed, ...(missing && { [programNotFound]: missing }) };
}

function playwrightFailures(report: Uint8Array, messages: string[]): ReportedFailures {
  const document: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(report));
  if (!document || typeof document !== 'object') return { failed: [] };
  const failed: string[] = [];
  let missing: string | undefined;
  function visit(suites: unknown, parents: readonly string[]) {
    for (const { title, specs, suites: children } of records(suites)) {
      const path = typeof title === 'string' && title ? [...parents, title] : parents;
      for (const spec of records(specs)) {
        if (typeof spec.title !== 'string' || !spec.title.trim()) continue;
        const file = typeof spec.file === 'string' ? spec.file : '';
        const names = file && path[0] !== file ? [file, ...path] : path;
        for (const { status, projectName, results } of records(spec.tests)) {
          // The last attempt can fail as expected, or pass unexpectedly.
          if (status !== 'unexpected') continue;
          const last = records(results).at(-1);
          let told = '';
          for (const { message, value } of records([last?.error, ...records(last?.errors)])) {
            if (typeof message === 'string') missing ??= missingProgram(message);
            // What a test threw that is no Error stands under `value`.
            const said = message ?? value;
            if (typeof said === 'string') told ||= said;
          }
          messages.push(told);
          const prefix =
            typeof projectName === 'string' && projectName ? '[' + projectName + '] ' : '';
          failed.push(prefix + [...names, spec.title].join(' › '));
        }
      }
      visit(children, path);
    }
  }
  if ('suites' in document) visit(document.suites, []);
  const setup =
    'errors' in document &&
    records(document.errors).some(({ message, stack }) =>
      [message, stack].some(
        (text) => typeof text === 'string' && /\bglobal[ ._-]?setup\b/iu.test(text),
      ),
    );
  return {
    failed,
    ...(setup && { globalSetup: true }),
    ...(missing && { [programNotFound]: missing }),
  };
}

/** `messages` gets the text of each failed test as the report has it, in the order of `failed`. */
export function reportedFailures(
  runner: string | null,
  report: Uint8Array,
  messages: string[] = [],
): ReportedFailures {
  try {
    if (runner === 'playwright') return playwrightFailures(report, messages);
    if (runner === 'jest') {
      const result = readReport(reportReader('jest-json')!, report);
      if (result.outcome !== 'read') return { failed: [] };
      return failureSummary(
        result.cases.filter((entry) => entry.outcome === 'failed'),
        (entry) => entry.id,
        ({ message }) => missingProgram(message ?? ''),
        ({ message }) => message ?? '',
        messages,
      );
    }
    const cases = readJUnit(report, {
      allowExtraSuiteTests: runner === 'pytest',
      includeFailureDetails: true,
    }).cases.filter((entry) => nativeOutcome(runner, entry) === 'failed');
    return failureSummary(
      cases,
      (entry) => nameOf(runner, entry),
      (entry) => junitProgram(runner, entry),
      junitMessage,
      messages,
    );
  } catch {
    return { failed: [] };
  }
}

/**
 * When a pytest step ended with `no_results` because its report named a test outside the listing
 * (`foreign_case`), returns the first such case name without memory addresses.
 */
export async function unmatchedPytestCase(
  { execution }: Verification,
  steps: readonly StepBody[],
  evidence: string,
  reportRoot: string | undefined,
): Promise<string | null> {
  if (execution?.outcome !== 'executed' || reportRoot === undefined) return null;
  let rootReal: string;
  try {
    rootReal = realpathSync.native(reportRoot);
  } catch {
    return null;
  }
  if (rootReal !== reportRoot) return null;
  const store = localEvidenceStore(evidence);
  for (const entry of execution.obligations) {
    if (entry.outcome !== 'blocked' || entry.reason !== 'no_results') continue;
    const step = steps.find(({ id }) => id === entry.step);
    if (step === undefined || step.runner !== 'pytest' || step.outputs.length !== 1) continue;
    const listingRel = listingPathOf(step.outputs[0]!);
    if (listingRel === null) continue;
    try {
      const listingFile = join(reportRoot, ...listingRel.split('/'));
      const stat = lstatSync(listingFile);
      if (!stat.isFile() || stat.size > maximumListingBytes) continue;
      if (!realpathSync.native(listingFile).startsWith(`${rootReal}${sep}`)) continue;
      const listing = readFileSync(listingFile);
      const record = await store.get(entry.attempts.at(-1)?.record ?? '');
      if (record === null) continue;
      const text = new TextDecoder('utf-8', { fatal: true }).decode(record);
      const receipt = parseVerifyRecord(text, 'step-record').receipt;
      const digest = receipt?.report ?? null;
      const report = digest === null ? null : await store.get(digest);
      if (report === null) continue;
      const parsed = readPytestEvidence({
        members: step.members,
        report,
        listing,
        exit: receipt?.exit ?? null,
      });
      if (parsed.outcome === 'refused' && parsed.reason === 'foreign_case' && parsed.firstForeign)
        return shownText(parsed.firstForeign, storedPath(evidence, digest!));
    } catch {
      // A hint never throws or changes a verdict.
    }
  }
  return null;
}

export function failedCases(runner: string | null, report: Uint8Array): readonly string[] {
  return reportedFailures(runner, report).failed;
}

/**
 * Node's JUnit report counts a test that fails after its subtests passed, but does not name it. Reporting a
 * measured value as a subtest leads there, so the answer says at least what failed and in which file.
 */
export function unnamedParent(
  runner: string | null,
  report: Uint8Array,
  members: readonly string[],
): readonly string[] {
  if (runner !== 'node') return [];
  const count = /<!-- fail (\d+) -->(?![\s\S]*<!-- fail )/u.exec(
    new TextDecoder().decode(report),
  )?.[1];
  if (!Number(count)) return [];
  return ['a test with subtests' + (members.length === 1 ? ` in ${members[0]}` : '')];
}

/** A copy of the report under a name that an editor opens, or `undefined` when none can be kept. */
function openable(folder: string, name: string, report: Uint8Array): string | undefined {
  const json = report.find((byte) => byte > 32 && byte < 128) === '{'.charCodeAt(0);
  const safe = name.replaceAll(/[^A-Za-z0-9._-]+/gu, '-');
  try {
    // The copy belongs into the run's own folder, never through a link that stands in its place.
    if (lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() === false) return undefined;
    return keep(folder, `report-${safe}.${json ? 'json' : 'xml'}`, report);
  } catch {
    return undefined;
  }
}

const storedPath = (evidence: string, digest: string) => join(evidence, digest.slice(0, 2), digest);

/**
 * What the stored report of one attempt says. A red answer names the `folder` of its run: it gets
 * the start of each message and a copy of the report there.
 */
async function redStep(
  { label, runner, members }: StepBody,
  attempt: Attempt | undefined,
  evidence: string,
  answer?: { readonly folder: string; readonly number: number },
): Promise<RedStep> {
  const none = { step: label, failed: [] };
  try {
    const store = localEvidenceStore(evidence);
    const record = await store.get(attempt?.record ?? '');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(record!);
    const digest = parseVerifyRecord(text, 'step-record').receipt?.report ?? null;
    const report = digest === null ? null : await store.get(digest);
    if (digest === null || report === null) return none;
    const messages: string[] = [];
    const result = reportedFailures(runner, report, messages);
    const failed = result.failed.length ? result.failed : unnamedParent(runner, report, members);
    const details =
      answer === undefined
        ? storedPath(evidence, digest)
        : openable(answer.folder, `${label}-${answer.number}`, report);
    // A text that is not shown names the report: the copy, or else the stored one.
    const where = details ?? storedPath(evidence, digest);
    const step = { step: label, ...result, failed: shown(failed, where) };
    if (answer === undefined) return { ...step, details: where };
    const reasons = formatFailureReasons(
      result.failed.map((name, index) => {
        return { index, name, message: messages[index] ?? '', report: where };
      }),
    );
    return {
      ...step,
      ...(reasons.length === 0 ? {} : { reasons }),
      ...(details === undefined ? {} : { details }),
    };
  } catch {
    return none;
  }
}

/** Whether a step was stopped because the run had used up its time. */
export async function timeWasUp({ execution }: Verification, evidence: string): Promise<boolean> {
  if (execution?.outcome !== 'executed') return false;
  for (const entry of execution.obligations) {
    if (entry.outcome !== 'blocked' || entry.reason !== 'interrupted') continue;
    try {
      const record = await localEvidenceStore(evidence).get(entry.attempts.at(-1)?.execution ?? '');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(record!);
      if (readExecutionRecord(text).cancel === 'runtime_limit') return true;
    } catch {
      // Without its record nobody knows why it was stopped.
    }
  }
  return false;
}

export async function redSteps(
  { execution }: Verification,
  steps: readonly StepBody[],
  evidence: string,
  folder: string,
): Promise<{ readonly failures?: readonly RedStep[] }> {
  if (execution?.outcome !== 'executed') return {};
  const failures: RedStep[] = [];
  for (const entry of execution.obligations) {
    if (entry.outcome !== 'failed') continue;
    const step = steps.find(({ id }) => id === entry.step)!;
    if (step.runner === 'command') continue;
    const answer = { folder, number: failures.length + 1 };
    failures.push(await redStep(step, entry.attempts.at(-1), evidence, answer));
  }
  return failures.length > 0 ? { failures } : {};
}

/**
 * The steps that failed on their first attempt and passed on the second (REQ-VERIFY-013), with what
 * the first one says. `ofCommands` has the failed tests of the project's own test commands.
 */
export async function retriedSteps(
  { execution }: Verification,
  steps: readonly StepBody[],
  evidence: string,
  ofCommands: ReadonlyMap<string, readonly string[]>,
): Promise<readonly RedStep[]> {
  if (execution?.outcome !== 'executed') return [];
  const retried: RedStep[] = [];
  for (const entry of execution.obligations) {
    if (entry.outcome !== 'passed' || entry.attempts.length < 2) continue;
    const step = steps.find(({ id }) => id === entry.step)!;
    retried.push(
      step.runner === 'command'
        ? { step: step.label, failed: ofCommands.get(step.label) ?? [] }
        : await redStep(step, entry.attempts[0], evidence),
    );
  }
  return retried;
}
