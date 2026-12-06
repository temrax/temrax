// A minimal supervisor over the keeper's file channel: start, inspect, cancel and admission. Each
// CLI call is a fresh supervisor lifetime that keeps no handle to the keeper or the job.
//   start <generation> <ticket> <command json>  |  restart <generation> <ticket>  |  cancel …
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Request } from './keeper.ts';
import { cancellationMarker, readRecord } from './records.ts';

export interface Job {
  generation: string;
  ticket: string;
}
export interface Command {
  executable: string;
  args: readonly string[];
  cwd: string;
}
export type JobState =
  | { state: 'running' }
  | { state: 'confirmed-end'; exitCode: number; output: string }
  | { state: 'crash-cleanup' }
  | {
      state: 'unconfirmed';
      reason:
        'no-keeper' | 'keeper-unknown' | 'writer-outstanding' | 'cleanup-pending' | 'root-alive';
    };

const keeper = fileURLToPath(new URL('./keeper.ts', import.meta.url));
const defaultTimeoutMs = 120000;

export function startKeeper(job: Job, command: Command, notifications = true): void {
  mkdirSync(job.generation, { recursive: true });
  const request: Request = { ...command, args: [...command.args], timeoutMs: defaultTimeoutMs };
  writeFileSync(join(job.generation, 'request.json'), JSON.stringify(request), { flag: 'wx' });
  const mode = notifications ? 'keeper' : 'proof-keeper-without-notification';
  const child = spawn(
    process.execPath,
    ['--no-warnings', keeper, mode, job.generation, job.ticket],
    { detached: true, windowsHide: true, stdio: 'ignore' },
  );
  child.unref();
}

/** Runs one keeper probe (birth, identity or cleanup) in its own process and returns its code. */
export function keeperProbe(args: readonly string[]): number {
  const result = spawnSync(process.execPath, ['--no-warnings', keeper, ...args], {
    windowsHide: true,
    encoding: 'utf8',
    timeout: 30000,
  });
  return result.status ?? -1;
}
export function identityOf(fields: readonly string[] | undefined, birthOffset = 0n): number {
  if (!fields) return -1;
  return keeperProbe(['identity', fields[0]!, String(BigInt(fields[1]!) + birthOffset)]);
}

export function inspect(job: Job): JobState {
  const receipt = readRecord(job.generation, 'receipt', job.ticket);
  if (receipt?.[0] === 'confirmed-end')
    return {
      state: 'confirmed-end',
      exitCode: Number(receipt[3]),
      output: readFileSync(job.generation + '\\output', 'utf8'),
    };
  const helper = readRecord(job.generation, 'keeper', job.ticket);
  if (!helper) return { state: 'unconfirmed', reason: 'no-keeper' };
  const helperIdentity = identityOf(helper);
  if (helperIdentity === 0)
    return readRecord(job.generation, 'empty', job.ticket)
      ? { state: 'unconfirmed', reason: 'writer-outstanding' }
      : { state: 'running' };
  if (helperIdentity !== 3) return { state: 'unconfirmed', reason: 'keeper-unknown' };
  if (keeperProbe(['cleanup', job.ticket]) !== 0)
    return { state: 'unconfirmed', reason: 'cleanup-pending' };
  const root = readRecord(job.generation, 'root', job.ticket);
  if (root && identityOf(root) !== 3) return { state: 'unconfirmed', reason: 'root-alive' };
  return { state: 'crash-cleanup' };
}

/** A replacement may start only after a confirmed end or a confirmed crash cleanup. */
export function mayReplace(job: Job): boolean {
  const { state } = inspect(job);
  return state === 'confirmed-end' || state === 'crash-cleanup';
}

export function requestCancellation(job: Job): void {
  writeFileSync(cancellationMarker(job.generation, job.ticket), '');
}

if (import.meta.main) {
  const [verb, generation, ticket, command] = process.argv.slice(2) as [
    string,
    string,
    string,
    string | undefined,
  ];
  const job = { generation, ticket };
  if (verb === 'start') startKeeper(job, JSON.parse(command!) as Command);
  else if (verb === 'restart') {
    const helper = readRecord(generation, 'keeper', ticket);
    const root = readRecord(generation, 'root', ticket);
    const seen = {
      state: inspect(job).state,
      keeper: identityOf(helper),
      root: identityOf(root),
      rootWithOtherBirth: identityOf(root, 1n),
    };
    process.stdout.write(JSON.stringify(seen));
  } else if (verb === 'cancel') requestCancellation(job);
  else process.exitCode = 2;
}
