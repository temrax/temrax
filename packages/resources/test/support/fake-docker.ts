// An invented Docker for the adapter tests: it answers the adapter's calls from the recorded
// samples in `../fixtures` (Docker 29 with the client pinned to API 1.44, PostgreSQL 18; ids,
// names, port and password replaced by visibly invented values) and records every call.
import { readFileSync } from 'node:fs';
import type { ToolCommand, ToolExecution, ToolResult } from '../../src/tool.ts';

export const fixture = (name: string): string =>
  readFileSync(new URL('../fixtures/' + name, import.meta.url), 'utf8');
export const recorded = {
  version: fixture('docker-version-1.44.txt'),
  list: fixture('docker-ls-1.44.txt'),
  inspect: fixture('docker-inspect-1.44.txt'),
  probe: fixture('psql-probe.txt'),
  probeLeased: fixture('psql-probe-leased.txt'),
  lease: fixture('psql-lease.txt'),
  reap: fixture('psql-reap.txt'),
  status: fixture('psql-status.txt'),
  statusEmpty: fixture('psql-status-empty.txt'),
  cancel: fixture('psql-cancel.txt'),
  release: fixture('psql-release.txt'),
};
export const containerId = '0123456789abcdef'.repeat(4);
export const password = '0f'.repeat(32);
export const resource = {
  name: 'toy-db',
  provider: 'postgres-docker',
  container: 'toy-postgres',
  port: 25432,
  image: 'postgres:18.4',
} as const;
export const holder = (digit: string) =>
  ({ acquisition: digit.repeat(32), entry: 'load' }) as const;

export interface Answer {
  readonly code: number | null;
  readonly stdout?: string;
  readonly started?: boolean;
  readonly aborted?: boolean;
  readonly expired?: boolean;
  readonly confirmedEnd?: boolean;
  readonly throws?: boolean;
}
export interface Recorded extends ToolCommand {
  readonly lane: string;
}

/** Changes one field of the recorded `inspect` answer. */
export function inspectWith(change: (value: Record<string, any>) => void): string {
  const value = JSON.parse(recorded.inspect);
  change(value);
  return JSON.stringify(value) + '\n';
}

export class FakeDocker {
  calls: Recorded[] = [];
  /** Container present: the answers of `container ls` and `container inspect`. */
  listed: string | null = recorded.list;
  inspected = recorded.inspect;
  /** Answers of `container inspect` for other ids (default: a container named `toy-other`). */
  inspectById = new Map<string, string>();
  /** Answers of the next container inspect calls before inspected. */
  inspections: string[] = [];
  /** What container start does: its exit code and whether the container then runs. */
  startCode = 0;
  startRuns = true;
  version: Answer = { code: 0, stdout: recorded.version };
  ready: Answer[] = [];
  /** By default the recorded answer of the operation the script names. */
  psql: (input: string, args: readonly string[]) => Answer = (input) => {
    const operation = /'operation', '([a-z]+)'/u.exec(input)?.[1];
    if (operation === 'status') return { code: 0, stdout: recorded.status };
    if (operation === 'cancel') return { code: 0, stdout: recorded.cancel };
    if (operation === 'release') return { code: 0, stdout: recorded.release };
    if (operation === 'reap') return { code: 0, stdout: recorded.reap };
    if (operation === 'probe') return { code: 0, stdout: recorded.probe };
    return { code: 0, stdout: recorded.lease };
  };
  created = 0;
  started = 0;
  /** Calls in progress per lane and the most seen at once. */
  #running = new Map<string, number>();
  most = new Map<string, number>();
  pause = 0;

  execution =
    (lane: string): ToolExecution =>
    async (command) => {
      this.calls.push({ ...command, lane });
      const now = (this.#running.get(lane) ?? 0) + 1;
      this.#running.set(lane, now);
      this.most.set(lane, Math.max(this.most.get(lane) ?? 0, now));
      try {
        if (this.pause > 0) await new Promise((resolve) => setTimeout(resolve, this.pause));
        const answer = this.#answer(command);
        if (answer.throws === true) throw new Error('end-unconfirmed');
        const result: ToolResult = {
          started: answer.started ?? true,
          code: answer.code,
          stdout: answer.stdout ?? '',
          stderr: 'toy diagnostics',
          aborted: answer.aborted ?? false,
          expired: answer.expired ?? false,
          confirmedEnd: answer.confirmedEnd ?? true,
        };
        return result;
      } finally {
        this.#running.set(lane, (this.#running.get(lane) ?? 1) - 1);
      }
    };

  #answer(command: ToolCommand): Answer {
    const [first, second] = command.args;
    if (first === 'version') return this.version;
    if (first !== 'container') return { code: 125 };
    if (second === 'ls') return { code: 0, stdout: this.listed ?? '' };
    if (second === 'inspect') {
      const id = command.args[4]!;
      const answer =
        this.inspectById.get(id) ??
        (id === containerId
          ? (this.inspections.shift() ?? this.inspected)
          : inspectWith((value) => {
              value.Id = id;
              value.Name = '/toy-other';
            }));
      return { code: 0, stdout: answer };
    }
    if (second === 'run') {
      this.created += 1;
      this.listed = recorded.list;
      return { code: 0, stdout: containerId + '\n' };
    }
    if (second === 'start') {
      this.started += 1;
      if (this.startRuns)
        this.inspected = inspectWith((value) => {
          value.State.Status = 'running';
        });
      return { code: this.startCode, stdout: containerId + '\n' };
    }
    if (second === 'exec' && command.args.includes('pg_isready'))
      return this.ready.shift() ?? { code: 0 };
    if (second === 'exec' && command.args.includes('psql'))
      return this.psql(command.input, command.args);
    return { code: 125 };
  }
}
