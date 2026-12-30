import { cpSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as posixSupervisor from '@temrax/supervisor/posix';
import type { State } from '@temrax/supervisor/posix';
import * as windowsSupervisor from '@temrax/supervisor/windows';

// What `doctor` learns about the last job of one persistent job directory of the supervisor (no
// slot of the slots package). It never releases, cancels or replaces a job, and it never writes
// into the job directory: on POSIX the supervisor inspects a disposable copy of its records; on
// Windows `diagnose` reads the records non-mutatingly without calling `seal` or `cleanup`.
export interface JobDirectoryReport {
  readonly jobDirectory: string;
  readonly generation: number | null;
  // `unused` when the job directory holds no job yet.
  readonly state: State['state'] | 'unused' | 'not_inspected';
  readonly reason: string | null;
  readonly root: { readonly pid: number; readonly created: string } | null;
  readonly since?: string | null;
}

export type JobDirectoryVerdict =
  | { readonly status: 'passed'; readonly reason: null }
  | { readonly status: 'not_run'; readonly reason: 'windows_recovers_on_start' }
  | {
      readonly status: 'blocked';
      readonly reason: 'job_active' | 'unconfirmed_after_keeper_loss' | 'end_unconfirmed';
    };

// A job directory passes when its last job has a confirmed end (or none ran). A live job and an
// unknown end both block: a new job there would be refused, and only the operator may resolve an
// unconfirmed end. On Windows `diagnose` inspects without running `cleanup` or `seal`, so `doctor`
// reports the real state (including missing recorded helpers) without mutating disk.
export function jobDirectoryVerdict(report: JobDirectoryReport): JobDirectoryVerdict {
  switch (report.state) {
    case 'unused':
    case 'confirmed-end':
    case 'launch-failed':
    case 'crash-cleanup':
      return { status: 'passed', reason: null };
    case 'not_inspected':
      return { status: 'not_run', reason: 'windows_recovers_on_start' };
    case 'reserved':
    case 'running':
    case 'stop-requested':
      return { status: 'blocked', reason: 'job_active' };
    default:
      return {
        status: 'blocked',
        reason:
          report.reason === 'keeper-lost' ? 'unconfirmed_after_keeper_loss' : 'end_unconfirmed',
      };
  }
}

function rootOf(state: State): JobDirectoryReport['root'] {
  return 'root' in state && state.root
    ? { pid: state.root.pid, created: state.root.created }
    : null;
}

// Copies the job records of a job directory (its `generation-*` folders) into an empty folder; the
// compiled keeper and compiler folders stay behind.
export function copyJobRecords(jobDirectory: string, snapshot: string): void {
  for (const name of readdirSync(jobDirectory))
    if (/^generation-[0-9]+$/u.test(name))
      cpSync(join(jobDirectory, name), join(snapshot, name), { recursive: true });
}

// Inspects a native job directory of this host without mutating it. On Windows `diagnose` reads
// records and checks helper/keeper state without calling `seal` or `cleanup`. On POSIX the
// supervisor reads a copy of its records in `snapshot` (an empty disposable folder), so any
// transition it records lands in the copy.
export function inspectJobDirectory(
  jobDirectory: string,
  platform: NodeJS.Platform,
  snapshot: string,
): JobDirectoryReport {
  const empty = { jobDirectory, generation: null, root: null, reason: null, since: null } as const;
  if (!existsSync(jobDirectory)) return { ...empty, state: 'unused' };
  if (platform === 'win32') {
    const diagnosed = windowsSupervisor.diagnose(jobDirectory);
    return {
      jobDirectory,
      generation: diagnosed.generation,
      state: diagnosed.state,
      reason: diagnosed.reason,
      root: diagnosed.root ? { pid: diagnosed.root.pid, created: diagnosed.root.created } : null,
      since: diagnosed.since,
    };
  }
  copyJobRecords(jobDirectory, snapshot);
  const ticket = posixSupervisor.recover(snapshot, 'all');
  if (!ticket) return { ...empty, state: 'unused' };
  const since = posixSupervisor.generationSince(
    join(jobDirectory, `generation-${ticket.generation}`),
  );
  const keeperCopied = existsSync(join(snapshot, `generation-${ticket.generation}`, 'keeper'));
  const state = posixSupervisor.inspect(ticket);
  if (state.state === 'launch-failed' && !keeperCopied)
    return {
      ...empty,
      generation: ticket.generation,
      state: 'unconfirmed',
      reason: UNDECIDED,
      since,
    };
  return {
    jobDirectory,
    generation: ticket.generation,
    state: state.state,
    reason: state.state === 'unconfirmed' ? state.reason : null,
    root: rootOf(state),
    since,
  };
}

// A launch failure the inspection of the copy would only have recorded itself (it seals a
// generation whose parent died before its keeper record appeared) is no evidence: the real keeper
// may have published after the copy was made. Only the records already copied count; the next
// start in the real job directory decides such a generation.
export const UNDECIDED = 'launch-undecided';

// The program that inspects a Linux job directory inside a WSL distribution. It runs on the
// distribution's Node, beside the installed bridge, with the same POSIX supervisor the bridge uses,
// on a copy of the job directory's records in a disposable folder.
export const WSL_JOB_INSPECTOR = [
  "'use strict';",
  "const { cpSync, existsSync, mkdirSync, readdirSync } = require('node:fs');",
  "const { dirname, extname, join } = require('node:path');",
  "const { pathToFileURL } = require('node:url');",
  'const [bridge, jobDirectory, snapshot] = process.argv.slice(1);',
  "const print = (value) => process.stdout.write(JSON.stringify({ ...value, jobDirectory }) + '\\n');",
  "if (!existsSync(jobDirectory)) print({ generation: null, state: 'unused', reason: null, root: null, since: null });",
  "else import(pathToFileURL(join(dirname(bridge), 'posix', 'index' + extname(bridge))).href).then((supervisor) => {",
  '  mkdirSync(snapshot, { recursive: true });',
  '  for (const name of readdirSync(jobDirectory)) if (/^generation-[0-9]+$/.test(name)) cpSync(join(jobDirectory, name), join(snapshot, name), { recursive: true });',
  "  const ticket = supervisor.recover(snapshot, 'all');",
  "  if (!ticket) return print({ generation: null, state: 'unused', reason: null, root: null, since: null });",
  "  const since = typeof supervisor.generationSince === 'function' ? supervisor.generationSince(join(jobDirectory, 'generation-' + ticket.generation)) : null;",
  "  const keeperCopied = existsSync(join(snapshot, 'generation-' + ticket.generation, 'keeper'));",
  '  const state = supervisor.inspect(ticket);',
  "  if (state.state === 'launch-failed' && !keeperCopied) return print({ generation: ticket.generation, state: 'unconfirmed', reason: 'launch-undecided', root: null, since });",
  "  print({ generation: ticket.generation, state: state.state, reason: state.state === 'unconfirmed' ? state.reason : null, root: state.root ? { pid: state.root.pid, created: state.root.created } : null, since });",
  '}, () => process.exit(3));',
].join(' ');

const STATES = new Set([
  'unused',
  'not_inspected',
  'unconfirmed',
  'reserved',
  'running',
  'stop-requested',
  'launch-failed',
  'crash-cleanup',
  'confirmed-end',
]);

// Reads the inspector's answer; null when it is not one.
export function parseJobDirectoryReport(text: string): JobDirectoryReport | null {
  try {
    const value = JSON.parse(text.trim()) as Partial<JobDirectoryReport>;
    if (
      typeof value.jobDirectory !== 'string' ||
      !STATES.has(String(value.state)) ||
      !(value.generation === null || Number.isSafeInteger(value.generation)) ||
      !(value.reason === null || typeof value.reason === 'string') ||
      !(value.since === undefined || value.since === null || typeof value.since === 'string')
    )
      return null;
    const root = value.root;
    if (
      root !== null &&
      (typeof root !== 'object' ||
        !Number.isSafeInteger(root?.pid) ||
        typeof root?.created !== 'string')
    )
      return null;
    return value as JobDirectoryReport;
  } catch {
    return null;
  }
}
