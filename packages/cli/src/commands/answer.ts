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
import { stripVTControlCharacters } from 'node:util';
import type { StackAdapter } from '@temrax/core/evidence';
import { hasFixedSecret } from '@temrax/schema/json-text';
import { reportReader } from './formats/index.ts';
import type { ReportReader } from './formats/types.ts';
import { type AdapterCommand, readPrivateFile } from './adapter.ts';
import {
  copyPath,
  indexPath,
  judgeReports,
  outputPath,
  readIndex,
  stoppedBeforeTests,
  type ReportIndex,
} from './judge.ts';
import { leftoversOf, listProcesses, type ListedProcess, type RunningStep } from './leftovers.ts';

const SHOWN = 20;
const WAIT_MS = 10_000;
/** The end of a longer output is kept: a build names the cause of its failure there. */
const KEPT_BYTES = 1024 * 1024;
const TAIL_LINES = 20;
const TAIL_LINE_CHARS = 400;
const TAIL_MAX_CHARS = 2048;
const TAIL_READ_BYTES = 8192;

// A workflow consumes the same judgement and bounded output before its private state goes away.
export const teamDiagnostics = new AsyncLocalStorage<{
  counts: Map<string, { passed: number; skipped: number }>;
  log(name: string, bytes: Buffer): void;
}>();

export interface CommandAnswer {
  readonly name: string;
  readonly exit: number | null;
  readonly failed: readonly string[];
  readonly flaky: readonly string[];
  readonly problems: readonly string[];
  readonly stillRunning: readonly { readonly name: string; readonly pid: number }[];
  /** The file with the output of a command that did not pass; absent when it printed nothing. */
  readonly output?: string;
  /** Sanitized last lines of output when a build stopped before any test ran. */
  readonly outputTail?: readonly string[];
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

function keep(folder: string, name: string, bytes: Uint8Array): string {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, name);
  writeFileSync(file, bytes, { flag: 'wx', mode: 0o600 });
  return file;
}

/** Last non-empty output lines, bounded and cleaned for terminal and JSON display. */
export function tailLines(printed: Buffer): readonly string[] {
  const slice = printed.length > TAIL_READ_BYTES ? printed.subarray(-TAIL_READ_BYTES) : printed;
  let start = 0;
  if (printed.length > TAIL_READ_BYTES) {
    const prev = printed[printed.length - TAIL_READ_BYTES - 1];
    if (prev !== 10 && prev !== 13) {
      const nl = slice.indexOf(10);
      const cr = slice.indexOf(13);
      const split = nl < 0 ? cr : cr < 0 ? nl : Math.min(nl, cr);
      if (split < 0) return [];
      start = split + 1;
    }
  }
  const cleaned = stripVTControlCharacters(slice.toString('utf8', start))
    .replaceAll('\r\n', '\n')
    .replaceAll('\r', '\n')
    .split('\n')
    .map((line) => {
      const safe = line.replaceAll(/[^\P{Cc}\t]/gu, '?').trimEnd();
      if (safe.trim().length === 0) return '';
      if (hasFixedSecret([line, safe])) return '[withheld]';
      return safe.length > TAIL_LINE_CHARS ? `${safe.slice(0, TAIL_LINE_CHARS - 1)}…` : safe;
    })
    .filter((line) => line.length > 0);
  const last = cleaned.slice(-TAIL_LINES);
  const kept: string[] = [];
  let total = 0;
  for (let i = last.length - 1; i >= 0; i -= 1) {
    const line = last[i]!;
    const added = line.length + (kept.length > 0 ? 1 : 0);
    if (kept.length > 0 && total + added > TAIL_MAX_CHARS) break;
    kept.push(line);
    total += added;
  }
  return kept.reverse();
}

/** Undefined means no capture. The team log consumes the bytes without creating a file. */
function keepOutput(
  root: string,
  name: string,
  index: ReportIndex | null,
  folder: string,
): { output?: string; outputTail?: readonly string[] } | undefined {
  try {
    // Standard output that is the report itself lies beside the rest. An interrupted run has no
    // index that says so.
    const team = teamDiagnostics.getStore();
    // Keep one preceding byte so the workflow can recognise a whole line at the cut.
    const limit = team ? KEPT_BYTES + 1 : KEPT_BYTES;
    const streams = [
      ...(index === null || index.expected === 'stdout'
        ? [endOf(root, copyPath(name, 0), limit)]
        : []),
      endOf(root, outputPath(name), limit),
    ].filter((stream) => stream !== null);
    const printed = Buffer.concat(streams.map(({ end }) => end)).subarray(-limit);
    // The runner opens its log before launch. A silent timeout still has a capture.
    if (printed.length === 0) return team && streams.length ? {} : undefined;
    if (team) {
      team.log(name, printed);
      return {};
    }
    const left = streams.reduce((sum, { size }) => sum + size, 0) - printed.length;
    const notice = left > 0 ? `[${left} earlier bytes are left out]\n` : '';
    const output = keep(
      folder,
      `output-${name}.log`,
      Buffer.concat([Buffer.from(notice), printed]),
    );
    const tail = index !== null && stoppedBeforeTests(index) ? tailLines(printed) : [];
    return tail.length > 0 ? { output, outputTail: tail } : { output };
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
        const judged =
          index === null
            ? {
                passed: 0,
                skipped: 0,
                failed: [] as readonly string[],
                flaky: [] as readonly string[],
                problems: ['The command did not finish.'],
              }
            : judgeReports(index, reader, read);
        const { failed, flaky, problems } = judged;
        if (index !== null)
          teamDiagnostics
            .getStore()
            ?.counts.set(name, { passed: judged.passed, skipped: judged.skipped });
        const reports =
          teamDiagnostics.getStore() || index === null || failed.length === 0
            ? []
            : keepReports(name, index, reader, read, folder);
        return [
          {
            name,
            exit: index?.exit ?? null,
            failed: shown(failed),
            flaky: shown(flaky),
            problems: shown(problems),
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
