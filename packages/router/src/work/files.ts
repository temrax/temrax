import { mkdirSync, lstatSync, readdirSync, renameSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as posix from '@temrax/supervisor/posix';
import * as windows from '@temrax/supervisor/windows';
import { RouterRefusal } from '../refusal.ts';
import { conversationBinding, folderId, freeSlot, reserveSlot } from './reservations.ts';

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const STATES = ['running', 'finished', 'blocked', 'end_unconfirmed'] as const;
const EVENTS = [
  'thread.started',
  'turn.started',
  'item.started',
  'item.updated',
  'item.completed',
  'turn.completed',
  'turn.failed',
  'error',
  'other',
] as const;
type EventKind = (typeof EVENTS)[number];
type State = (typeof STATES)[number];

export interface Progress {
  readonly steps: number;
  readonly tokens: number | null;
  readonly lastEvent: EventKind | null;
}

export function eventKind(value: unknown): EventKind {
  return EVENTS.find((entry) => entry === value) ?? 'other';
}

export interface WorkStatus extends Progress {
  readonly state: State;
  readonly elapsedMs: number;
}

function jobPath(state: string, job: string): string {
  if (!UUID.test(job)) throw new RouterRefusal('invalid_request', 'invalid work job');
  return join(state, 'work', 'v1', 'jobs', job);
}

function workRoot(common: string): string {
  return join(common, 'temrax', 'work', 'v1');
}

function lockPath(root: string, tree: string): string {
  return join(root, 'locks', folderId(tree));
}

function recoveryOwner(stage: string, job: string, directory: string) {
  return 'reap-' + stage + '-' + job + '-' + folderId(directory);
}

// One empty entry, renamed in place. Its name holds only closed labels and counts. Its
// creation time is immaterial: the start and end have their own fixed markers.
function marker(state: State, progress: Progress): string {
  return [state, progress.steps, progress.tokens ?? 'unknown', progress.lastEvent ?? 'none'].join(
    '-',
  );
}

function count(text: string | undefined): number | null {
  const value = Number(text);
  return Number.isSafeInteger(value) && value >= 0 && String(value) === text ? value : null;
}

export function readWorkStatus(stateDirectory: string, job: string): WorkStatus | null {
  try {
    const directory = jobPath(stateDirectory, job);
    const names = readdirSync(join(directory, 'progress'));
    if (names.length !== 1) return null;
    const [label, items, usage, kind] = names[0]!.split('-');
    const state = STATES.find((entry) => entry === label);
    const steps = count(items);
    const tokens = count(usage);
    const lastEvent = kind === 'none' ? null : eventKind(kind);
    if (!state || steps === null || marker(state, { steps, tokens, lastEvent }) !== names[0])
      return null;
    const start = lstatSync(join(directory, 'started')).mtimeMs;
    const end = state === 'running' ? Date.now() : lstatSync(join(directory, 'ended')).mtimeMs;
    return { state, elapsedMs: Math.max(0, Math.floor(end - start)), steps, tokens, lastEvent };
  } catch {
    return null;
  }
}

export function writePrivate(directory: string, name: string, text: string): void {
  writeFileSync(join(directory, name), text, { mode: 0o600, flag: 'wx' });
}

export type Stage = 'git' | 'client' | 'login';

// The job-specific child must be removed first. A delayed second release can never
// remove a newer job's lock, even if it observed the previous end proof.
function release(root: string, lock: string, owner: string, job: string): void {
  freeSlot(root, join(lock, owner), job);
  rmdirSync(join(lock, owner));
  rmdirSync(lock);
}

export function openWorkJob(state: string, job: string, tree: string, common: string) {
  const directory = jobPath(state, job);
  const root = workRoot(common);
  const lock = lockPath(root, tree);
  mkdirSync(join(root, 'locks'), { recursive: true, mode: 0o700 });
  const jobs = join(state, 'work', 'v1', 'jobs');
  mkdirSync(jobs, { recursive: true, mode: 0o700 });
  try {
    mkdirSync(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    throw new RouterRefusal('worktree_busy', 'the worktree already has a turn');
  }
  const scratch = join(directory, 'scratch');
  const progress = join(directory, 'progress');
  let current: Progress = { steps: 0, tokens: null, lastEvent: null };
  let closed = false;
  let file = join(progress, marker('running', current));
  try {
    mkdirSync(join(lock, job));
  } catch (error) {
    rmdirSync(lock);
    throw error;
  }
  try {
    mkdirSync(directory, { mode: 0o700 });
    mkdirSync(scratch, { mode: 0o700 });
    mkdirSync(progress, { mode: 0o700 });
    writePrivate(directory, 'started', '');
    writePrivate(progress, marker('running', current), '');
  } catch (error) {
    release(root, lock, job, job);
    throw error;
  }
  function publish(state: State, next: Progress) {
    const target = join(progress, marker(state, next));
    if (file === target) return;
    try {
      renameSync(file, target);
      file = target;
      current = next;
    } catch {
      // Losing an observation never stops a turn or changes the lock.
    }
  }
  return {
    directory,
    scratch,
    reserve(limit: number, context: readonly string[]) {
      const project = folderId(common);
      reserveSlot(root, join(lock, job), job, project, limit);
      return conversationBinding(root, jobs, [project, folderId(tree), ...context]);
    },
    progress(next: Progress) {
      if (!closed) publish('running', next);
    },
    close(state: 'finished' | 'blocked', uncertain?: Stage) {
      closed = true;
      try {
        writePrivate(directory, 'ended', '');
        publish(uncertain ? 'end_unconfirmed' : state, current);
      } finally {
        if (uncertain)
          renameSync(join(lock, job), join(lock, recoveryOwner(uncertain, job, directory)));
        else release(root, lock, job, job);
      }
    },
  };
}

// Only a handed-off job can be reaped. Each stage has a dedicated supervisor slot in
// this fresh job directory, so a different turn's receipt cannot prove its end.
export function reapWork(state: string, tree: string, job: string, common: string): boolean {
  try {
    const directory = jobPath(state, job);
    const root = workRoot(common);
    const lock = lockPath(root, tree);
    const supervisor = process.platform === 'win32' ? windows : posix;
    for (const stage of ['client', 'login', 'git']) {
      const owner = recoveryOwner(stage, job, directory);
      if (!lstatSync(join(lock, owner), { throwIfNoEntry: false })?.isDirectory()) continue;
      const ticket = supervisor.recover(join(directory, stage));
      if (!ticket) return false;
      const result = supervisor.reap(ticket);
      if (!['confirmed-end', 'launch-failed', 'crash-cleanup'].includes(result.state)) return false;
      release(root, lock, owner, job);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}
