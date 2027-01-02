// What a user has to know about the test commands of a run, beside its verdict
// (`docs/design/test-commands.md`, "Green, red and blocked" and "The output of a command").
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { extname, join } from 'node:path';
import type { StackAdapter } from '@temrax/core/evidence';
import { formatFailureReasons, lastLinesBounded, type FailedReason } from './failure-text.ts';
import { readReport, reportReader } from './formats/index.ts';
import { junitAnswer, junitXml } from './formats/junit-xml.ts';
import type { ReportReader } from './formats/types.ts';
import { type AdapterCommand, readPrivateFile } from './adapter.ts';
import {
  copyPath,
  endedWithoutReport,
  indexPath,
  isMissingGradleReportProblem,
  judgeCheck,
  judgeReports,
  outputPath,
  readIndex,
  type ReportIndex,
} from './judge.ts';
import { leftoversOf, listProcesses, type ListedProcess, type RunningStep } from './leftovers.ts';
import { isCheckFormat } from './settings.ts';

export type { FailedReason } from './failure-text.ts';

const SHOWN = 20;
const WAIT_MS = 10_000;
/** The end of a longer output is kept: a build names the cause of its failure there. */
const KEPT_BYTES = 1024 * 1024;

// A workflow consumes the same judgement and bounded output before its private state goes away.
export const teamDiagnostics = new AsyncLocalStorage<{
  counts: Map<string, { passed: number; skipped: number }>;
  log(name: string, bytes: Buffer): void;
}>();

export interface CommandAnswer {
  readonly name: string;
  readonly exit: number | null;
  readonly failed: readonly string[];
  /** Sanitized first lines of each failed test's own message from its report; absent without one. */
  readonly reasons?: readonly FailedReason[];
  readonly flaky: readonly string[];
  readonly problems: readonly string[];
  readonly stillRunning: readonly { readonly name: string; readonly pid: number }[];
  /** The file with the output of a command that did not pass; absent when it printed nothing. */
  readonly output?: string;
  /** The stored reports that name a failed test, with the message of each; absent without one. */
  readonly reports?: readonly string[];
}

/** Where the output and the red reports of the commands go that did not pass. */
export interface KeptOutput {
  /** The run's own folder in the private state, outside every checkout. */
  readonly folder: string;
  /** The commands whose step passed; their output is not kept. */
  readonly passed: ReadonlySet<string>;
  /** Setup counts failures from the answer itself. Rejected reports may add reasons only. */
  readonly setupCheck?: boolean;
}

function indexOf(root: string, name: string): ReportIndex | null {
  const bytes = readPrivateFile(root, indexPath(name));
  return bytes === null ? null : readIndex(bytes, name);
}

/** The end of a file in the private report folder, reached without a link, and the whole size. */
function endOf(
  root: string,
  path: string,
  limit: number,
): { readonly end: Buffer; readonly size: number } | null {
  const file = join(root, ...path.split('/'));
  let descriptor: number;
  try {
    if (!lstatSync(file).isFile() || realpathSync.native(file) !== file) return null;
    descriptor = openSync(file, 'r');
  } catch {
    return null;
  }
  try {
    const { size } = fstatSync(descriptor);
    const start = Math.max(0, size - limit);
    const bytes = Buffer.alloc(size - start);
    return { end: bytes.subarray(0, readSync(descriptor, bytes, 0, bytes.length, start)), size };
  } finally {
    closeSync(descriptor);
  }
}

export function keep(folder: string, name: string, bytes: Uint8Array): string {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, name);
  writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  return file;
}

function readOutputStreams(
  root: string,
  name: string,
  index: ReportIndex | null,
  limit = KEPT_BYTES,
) {
  // When stdout is the report it lies beside the rest. An interrupted run has no index.
  const streams = [
    ...(index === null || index.expected === 'stdout'
      ? [endOf(root, copyPath(name, 0), limit)]
      : []),
    endOf(root, outputPath(name), limit),
  ].filter((stream) => stream !== null);
  const printed = Buffer.concat(streams.map(({ end }) => end)).subarray(-limit);
  const left = streams.reduce((sum, { size }) => sum + size, 0) - printed.length;
  return { printed, left, captured: streams.length > 0 };
}

/** Undefined means no capture. The team log consumes the bytes without creating a file. */
function keepOutput(
  root: string,
  name: string,
  index: ReportIndex | null,
  folder: string,
): { output?: string } | undefined {
  try {
    const team = teamDiagnostics.getStore();
    // Keep one preceding byte so the workflow can recognise a whole line at the cut.
    const limit = team ? KEPT_BYTES + 1 : KEPT_BYTES;
    const { printed, left, captured } = readOutputStreams(root, name, index, limit);
    // The runner opens its log before launch. A silent timeout still has a capture.
    if (printed.length === 0) return team && captured ? {} : undefined;
    if (team) {
      team.log(name, printed);
      return {};
    }
    const notice = left > 0 ? `[${left} earlier bytes are left out]\n` : '';
    return {
      output: keep(folder, `output-${name}.log`, Buffer.concat([Buffer.from(notice), printed])),
    };
  } catch {
    return undefined;
  }
}

/** Keeps the first reports that name a failed test, since the run removes its copies. */
function keepReports(
  name: string,
  { reports }: ReportIndex,
  failedReports: readonly { readonly number: number; readonly bytes: Uint8Array }[],
  folder: string,
): readonly string[] {
  const kept: string[] = [];
  for (const { number, bytes } of failedReports) {
    if (kept.length === SHOWN) break;
    const entry = reports[number];
    if (!entry) continue;
    try {
      kept.push(keep(folder, `report-${name}-${number + 1}${extname(entry.path)}`, bytes));
    } catch {
      // One that cannot be kept is not named.
    }
  }
  return kept;
}

export const shown = (values: readonly string[]) =>
  values.slice(0, SHOWN).map((value) => (value.length > 500 ? `${value.slice(0, 500)}…` : value));

/** Keeps at most `SHOWN` problems while preserving a Gradle missing-report diagnosis beyond the cap. */
function shownProblemsOf(problems: readonly string[]): string[] {
  const capped = shown(problems);
  if (problems.length <= SHOWN || capped.some(isMissingGradleReportProblem)) return capped;
  const gradle = problems.slice(SHOWN).find(isMissingGradleReportProblem);
  if (gradle === undefined) return capped;
  const [formatted] = shown([gradle]);
  return [...capped.slice(0, SHOWN - 1), formatted!];
}

export interface CommandWatch extends Disposable {
  /** The same adapter. It also keeps what `firstFailed` holds, before a second attempt replaces it. */
  readonly keeping: (adapter: StackAdapter) => StackAdapter;
  /** The failed tests of the first attempt of each command that wrote its reports. */
  readonly firstFailed: ReadonlyMap<string, readonly string[]>;
  /** Nothing for a project without test commands. */
  readonly answer: (kept: KeptOutput) => { readonly commands?: readonly CommandAnswer[] };
}

/** Watches the commands of one run; `answer` reads their reports while the report folder exists. */
export function watchCommands(
  root: string,
  commands: readonly AdapterCommand[],
  show: (line: string) => void,
  /** The step that runs now. A command whose step has ended left nothing that anybody waits for. */
  step: () => RunningStep | null,
  processes: () => Promise<readonly ListedProcess[]> = listProcesses,
  waitMs: number = WAIT_MS,
  readerOf: (format: string) => ReportReader | null = reportReader,
): CommandWatch {
  const firstFailed = new Map<string, readonly string[]>();
  // Every other project: no timer and nothing in the answer.
  if (commands.length === 0)
    return {
      ...{ [Symbol.dispose]: () => undefined, answer: () => ({}) },
      ...{ keeping: (adapter) => adapter, firstFailed },
    };
  const keepFirst = (name: string) => {
    const format = commands.find((command) => command.name === name)?.format ?? '';
    const check = isCheckFormat(format);
    const reader = check ? null : readerOf(format);
    const index = indexOf(root, name);
    if ((!check && reader === null) || index === null || firstFailed.has(name)) return;
    const read = (number: number) => readPrivateFile(root, copyPath(name, number));
    firstFailed.set(
      name,
      shown((check ? judgeCheck(index) : judgeReports(index, reader!, read)).failed),
    );
  };
  const waitedFor = new Map<string, readonly ListedProcess[]>();
  const asked = new Set<string>();
  let busy = false;
  const look = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const { name } of commands) {
        const index = indexOf(root, name);
        const key = `${name}:${index?.process.runner}`;
        if (index?.process.command == null || asked.has(key)) continue;
        if (Date.now() < index.process.endedAt + waitMs) continue;
        const running = step();
        // Its record can change at this moment. Then the next look asks again.
        if (running === null) continue;
        asked.add(key);
        if (running.root !== index.process.runner) continue;
        const left = leftoversOf(index.process, running, await processes()).slice(0, SHOWN);
        waitedFor.set(name, left);
        if (left.length > 0)
          show(
            `The command "${name}" has ended, but ${left
              .map((entry) => `${entry.name} (process ${entry.pid})`)
              .join(', ')} is still running. The step waits for it until the runtime limit.`,
          );
      }
    } catch {
      // Only a hint is lost; the run and its verdict do not depend on it.
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void look(), Math.min(1000, waitMs));
  timer.unref();
  return {
    [Symbol.dispose]: () => clearInterval(timer),
    firstFailed,
    keeping: (adapter) => ({
      ...adapter,
      evidence(step, ...rest) {
        try {
          keepFirst(step.label);
        } catch {
          // Only a name is lost; the run and its verdict do not depend on it.
        }
        return adapter.evidence(step, ...rest);
      },
    }),
    answer: ({ folder, passed, setupCheck }) => ({
      commands: commands.flatMap(({ name, format }) => {
        const index = indexOf(root, name);
        const check = isCheckFormat(format);
        const reader = check ? null : readerOf(format);
        const output = passed.has(name) ? undefined : keepOutput(root, name, index, folder);
        // A command that did not run has nothing to say.
        if ((!check && reader === null) || (index === null && output === undefined)) return [];
        const read = (number: number) => readPrivateFile(root, copyPath(name, number));
        const team = teamDiagnostics.getStore();
        const hookDetails = !team && reader === junitXml && index?.exit != null && index.exit !== 0;
        const failures: {
          readonly index: number;
          readonly name: string;
          readonly message: string;
        }[] = [];
        // Rejected cases have no index in failed. Keep the accepted failures first.
        const hooks: { name: string; message: string }[] = [];
        const hookReasons = (bytes: Uint8Array) => {
          if (hooks.length >= SHOWN) return;
          const report = readReport(junitAnswer, bytes);
          if (report.outcome === 'unreadable') return;
          for (const entry of report.cases) {
            if (hooks.length >= SHOWN) break;
            if (entry.message) hooks.push({ name: entry.id, message: entry.message });
          }
        };
        const failedReports: { readonly number: number; readonly bytes: Uint8Array }[] = [];
        const judged =
          index === null
            ? {
                passed: 0,
                skipped: 0,
                failed: [] as readonly string[],
                flaky: [] as readonly string[],
                problems: ['The command did not finish.'],
              }
            : check
              ? judgeCheck(index)
              : judgeReports(
                  index,
                  hookDetails && !setupCheck ? junitAnswer : reader!,
                  read,
                  team
                    ? undefined
                    : (failedIndex, id, message) => {
                        if (failedIndex < SHOWN)
                          failures.push({ index: failedIndex, name: id, message });
                      },
                  team
                    ? undefined
                    : (reportIndex, bytes) => {
                        if (failedReports.length < SHOWN)
                          failedReports.push({ number: reportIndex, bytes });
                      },
                  hookDetails && setupCheck ? hookReasons : undefined,
                );
        const { failed, flaky, problems } = judged;
        if (index !== null)
          team?.counts.set(name, { passed: judged.passed, skipped: judged.skipped });
        const reasons = formatFailureReasons([...failures, ...hooks], { maxEntries: SHOWN });
        const shownProblems = shownProblemsOf(problems);
        if (!team && index !== null && endedWithoutReport(index)) {
          const tail = lastLinesBounded(readOutputStreams(root, name, index).printed);
          if (tail.length > 0) shownProblems.push(tail);
        }
        const reports =
          team || index === null || failedReports.length === 0
            ? []
            : keepReports(name, index, failedReports, folder);
        return [
          {
            name,
            exit: index?.exit ?? null,
            failed: shown(failed),
            ...(reasons.length === 0 ? {} : { reasons }),
            flaky: shown(flaky),
            problems: shownProblems,
            stillRunning: (waitedFor.get(name) ?? []).map((entry) => ({
              name: entry.name,
              pid: entry.pid,
            })),
            ...output,
            ...(reports.length === 0 ? {} : { reports }),
          },
        ];
      }),
    }),
  };
}
