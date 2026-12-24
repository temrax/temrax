// What a user has to know about the test commands of a run, beside its verdict
// (`docs/design/test-commands.md`, "Green, red and blocked").
import { AsyncLocalStorage } from 'node:async_hooks';
import { reportReader } from './formats/index.ts';
import { type AdapterCommand, readPrivateFile } from './adapter.ts';
import { copyPath, indexPath, judgeReports, readIndex, type ReportIndex } from './judge.ts';
import { leftoversOf, listProcesses, type ListedProcess } from './leftovers.ts';

const SHOWN = 20;
const WAIT_MS = 10_000;

// Only a team run asks for the counts. Use the same judgement, without rereading reports
// or changing the answer of a local delivery.
export const teamCounts = new AsyncLocalStorage<Map<string, { passed: number; skipped: number }>>();

export interface CommandAnswer {
  readonly name: string;
  readonly exit: number | null;
  readonly failed: readonly string[];
  readonly flaky: readonly string[];
  readonly problems: readonly string[];
  readonly stillRunning: readonly { readonly name: string; readonly pid: number }[];
}

function indexOf(root: string, name: string): ReportIndex | null {
  const bytes = readPrivateFile(root, indexPath(name));
  return bytes === null ? null : readIndex(bytes, name);
}

const shown = (values: readonly string[]) =>
  values.slice(0, SHOWN).map((value) => (value.length > 500 ? `${value.slice(0, 500)}…` : value));

export interface CommandWatch extends Disposable {
  /** Nothing for a project without test commands. */
  readonly answer: () => { readonly commands?: readonly CommandAnswer[] };
}

/** Watches the commands of one run; `answer` reads their reports while the report folder exists. */
export function watchCommands(
  root: string,
  commands: readonly AdapterCommand[],
  show: (line: string) => void,
  processes: () => Promise<readonly ListedProcess[]> = listProcesses,
  waitMs: number = WAIT_MS,
): CommandWatch {
  // Every other project: no timer and nothing in the answer.
  if (commands.length === 0) return { [Symbol.dispose]: () => undefined, answer: () => ({}) };
  const running = new Map<string, readonly ListedProcess[]>();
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
        asked.add(key);
        const left = leftoversOf(index, await processes()).slice(0, SHOWN);
        running.set(name, left);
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
    answer: () => ({
      commands: commands.flatMap(({ name, format }) => {
        const index = indexOf(root, name);
        const reader = reportReader(format);
        // A command that did not run has nothing to say.
        if (index === null || reader === null) return [];
        const { failed, flaky, problems, passed, skipped } = judgeReports(index, reader, (number) =>
          readPrivateFile(root, copyPath(name, number)),
        );
        teamCounts.getStore()?.set(name, { passed, skipped });
        return [
          {
            name,
            exit: index.exit,
            failed: shown(failed),
            flaky: shown(flaky),
            problems: shown(problems),
            stillRunning: (running.get(name) ?? []).map((entry) => ({
              name: entry.name,
              pid: entry.pid,
            })),
          },
        ];
      }),
    }),
  };
}
