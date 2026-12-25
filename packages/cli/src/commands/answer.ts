// What a user has to know about the test commands of a run, beside its verdict
// (`docs/design/test-commands.md`, "Green, red and blocked" and "The output of a command").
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
import { reportReader } from './formats/index.ts';
import type { ReportReader } from './formats/types.ts';
import { type AdapterCommand, readPrivateFile } from './adapter.ts';
import {
  copyPath,
  endedWithoutReport,
  indexPath,
  judgeReports,
  outputPath,
  readIndex,
  type ReportIndex,
} from './judge.ts';
import { leftoversOf, listProcesses, type ListedProcess, type RunningStep } from './leftovers.ts';

export type { FailedReason } from './failure-text.ts';

const SHOWN = 20;
const WAIT_MS = 10_000;
/** The end of a longer output is kept: a build names the cause of its failure there. */
const KEPT_BYTES = 1024 * 1024;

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
}

function indexOf(root: string, name: string): ReportIndex | null {
  const bytes = readPrivateFile(root, indexPath(name));
  return bytes === null ? null : readIndex(bytes, name);
}

/** The end of a file in the private report folder, reached without a link, and the whole size. */
function endOf(root: string, path: string): { readonly end: Buffer; readonly size: number } {
  const none = { end: Buffer.alloc(0), size: 0 };
  const file = join(root, ...path.split('/'));
  let descriptor: number;
  try {
    if (!lstatSync(file).isFile() || realpathSync.native(file) !== file) return none;
    descriptor = openSync(file, 'r');
  } catch {
    return none;
  }
  try {
    const { size } = fstatSync(descriptor);
    const start = Math.max(0, size - KEPT_BYTES);
    const bytes = Buffer.alloc(size - start);
    return { end: bytes.subarray(0, readSync(descriptor, bytes, 0, bytes.length, start)), size };
  } finally {
    closeSync(descriptor);
  }
}

function keep(folder: string, name: string, bytes: Uint8Array): string {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, name);
  writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  return file;
}

function readOutputStreams(root: string, name: string, index: ReportIndex | null) {
  // Standard output that is the report itself lies beside the rest. An interrupted run has no
  // index that says so.
  const streams = [
    ...(index === null || index.expected === 'stdout' ? [endOf(root, copyPath(name, 0))] : []),
    endOf(root, outputPath(name)),
  ];
  const printed = Buffer.concat(streams.map(({ end }) => end)).subarray(-KEPT_BYTES);
  const left = streams.reduce((sum, { size }) => sum + size, 0) - printed.length;
  return { printed, left };
}

/** Keeps what the command printed and names the file. The verdict never depends on it. */
function keepOutput(
  root: string,
  name: string,
  index: ReportIndex | null,
  folder: string,
): string | undefined {
  try {
    const { printed, left } = readOutputStreams(root, name, index);
    if (printed.length === 0) return undefined;
    const notice = left > 0 ? `[${left} earlier bytes are left out]\n` : '';
    return keep(folder, `output-${name}.log`, Buffer.concat([Buffer.from(notice), printed]));
  } catch {
    return undefined;
  }
}

/** Keeps the first reports that name a failed test, since the run removes its copies. */
function keepReports(
  name: string,
  { reports }: ReportIndex,
  reader: ReportReader,
  read: (number: number) => Uint8Array | null,
  folder: string,
): readonly string[] {
  const kept: string[] = [];
  for (const [number, { path }] of reports.entries()) {
    if (kept.length === SHOWN) break;
    try {
      const bytes = read(number);
      if (bytes === null || !reader(bytes).some(({ outcome }) => outcome === 'failed')) continue;
      kept.push(keep(folder, `report-${name}-${number + 1}${extname(path)}`, bytes));
    } catch {
      // One that cannot be read stands under `problems`. One that cannot be kept is not named.
    }
  }
  return kept;
}

export const shown = (values: readonly string[]) =>
  values.slice(0, SHOWN).map((value) => (value.length > 500 ? `${value.slice(0, 500)}…` : value));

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
): CommandWatch {
  const firstFailed = new Map<string, readonly string[]>();
  // Every other project: no timer and nothing in the answer.
  if (commands.length === 0)
    return {
      ...{ [Symbol.dispose]: () => undefined, answer: () => ({}) },
      ...{ keeping: (adapter) => adapter, firstFailed },
    };
  const keepFirst = (name: string) => {
    const reader = reportReader(commands.find((command) => command.name === name)?.format ?? '');
    const index = indexOf(root, name);
    if (reader === null || index === null || firstFailed.has(name)) return;
    const read = (number: number) => readPrivateFile(root, copyPath(name, number));
    firstFailed.set(name, shown(judgeReports(index, reader, read).failed));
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
    answer: ({ folder, passed }) => ({
      commands: commands.flatMap(({ name, format }) => {
        const index = indexOf(root, name);
        const reader = reportReader(format);
        const output = passed.has(name) ? undefined : keepOutput(root, name, index, folder);
        // A command that did not run has nothing to say.
        if (reader === null || (index === null && output === undefined)) return [];
        const read = (number: number) => readPrivateFile(root, copyPath(name, number));
        const rawFailures: {
          readonly index: number;
          readonly name: string;
          readonly message: string;
        }[] = [];
        const { failed, flaky, problems } =
          index === null
            ? { failed: [], flaky: [], problems: ['The command did not finish.'] }
            : judgeReports(index, reader, read, (failedIndex, id, message) => {
                if (failedIndex < SHOWN)
                  rawFailures.push({ index: failedIndex, name: id, message });
              });
        const reasons = formatFailureReasons(rawFailures, { maxEntries: SHOWN });
        const shownProblems = [...shown(problems)];
        if (index !== null && endedWithoutReport(index)) {
          const tail = lastLinesBounded(readOutputStreams(root, name, index).printed);
          if (tail.length > 0) shownProblems.push(tail);
        }
        const reports =
          index === null || failed.length === 0
            ? []
            : keepReports(name, index, reader, read, folder);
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
            ...(output === undefined ? {} : { output }),
            ...(reports.length === 0 ? {} : { reports }),
          },
        ];
      }),
    }),
  };
}
