import { existsSync } from 'node:fs';
import * as posixSupervisor from '@temrax/supervisor/posix';
import * as windowsSupervisor from '@temrax/supervisor/windows';
import type { State } from '@temrax/supervisor/posix';

// What `doctor` learns about the last job of one persistent slot. It reads the supervisor's own
// records and never releases, cancels or replaces a job.
export interface SlotReport {
  readonly slot: string;
  readonly generation: number | null;
  // `unused` when the slot holds no job yet.
  readonly state: State['state'] | 'unused';
  readonly reason: string | null;
  readonly root: { readonly pid: number; readonly created: string } | null;
  // POSIX only: the boot id of the running kernel, to compare with the root's recorded one.
  readonly bootId: string | null;
}

export type SlotVerdict =
  | { readonly status: 'passed'; readonly reason: null }
  | {
      readonly status: 'blocked';
      readonly reason: 'job_active' | 'unconfirmed_after_keeper_loss' | 'end_unconfirmed';
    };

// A slot passes when its last job has a confirmed end (or none ran). A live job and an unknown
// end both block: a new job in that slot would be refused, and only the operator may resolve an
// unconfirmed end after confirming it through the operating system.
export function slotVerdict(report: SlotReport): SlotVerdict {
  switch (report.state) {
    case 'unused':
    case 'confirmed-end':
    case 'launch-failed':
    case 'crash-cleanup':
      return { status: 'passed', reason: null };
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

function rootOf(state: State): SlotReport['root'] {
  return 'root' in state && state.root
    ? { pid: state.root.pid, created: state.root.created }
    : null;
}

// Inspects the native slot of this host with the platform's supervisor.
export function inspectNativeSlot(
  slot: string,
  platform: NodeJS.Platform,
  bootId: () => string | null,
): SlotReport {
  const empty = { slot, generation: null, root: null, bootId: null, reason: null } as const;
  if (!existsSync(slot)) return { ...empty, state: 'unused' };
  const supervisor = platform === 'win32' ? windowsSupervisor : posixSupervisor;
  const ticket = supervisor.recover(slot);
  if (!ticket) return { ...empty, state: 'unused' };
  const state = supervisor.inspect(ticket);
  return {
    slot,
    generation: ticket.generation,
    state: state.state,
    reason: state.state === 'unconfirmed' ? state.reason : null,
    root: rootOf(state),
    bootId: platform === 'win32' ? null : bootId(),
  };
}

// The program that inspects a Linux slot inside a WSL distribution. It runs on the distribution's
// Node, beside the installed bridge, with the same POSIX supervisor the bridge uses.
export const WSL_SLOT_INSPECTOR = [
  "'use strict';",
  "const { existsSync, readFileSync } = require('node:fs');",
  "const { dirname, extname, join } = require('node:path');",
  "const { pathToFileURL } = require('node:url');",
  'const [bridge, slot] = process.argv.slice(1);',
  "const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();",
  "const print = (value) => process.stdout.write(JSON.stringify({ ...value, slot, bootId: boot }) + '\\n');",
  "if (!existsSync(slot)) print({ generation: null, state: 'unused', reason: null, root: null });",
  "else import(pathToFileURL(join(dirname(bridge), 'posix', 'index' + extname(bridge))).href).then((supervisor) => {",
  '  const ticket = supervisor.recover(slot);',
  "  if (!ticket) return print({ generation: null, state: 'unused', reason: null, root: null });",
  '  const state = supervisor.inspect(ticket);',
  "  print({ generation: ticket.generation, state: state.state, reason: state.state === 'unconfirmed' ? state.reason : null, root: state.root ? { pid: state.root.pid, created: state.root.created } : null });",
  '}, () => process.exit(3));',
].join(' ');

const STATES = new Set([
  'unused',
  'unconfirmed',
  'reserved',
  'running',
  'stop-requested',
  'launch-failed',
  'crash-cleanup',
  'confirmed-end',
]);

// Reads the inspector's answer; null when it is not one.
export function parseSlotReport(text: string): SlotReport | null {
  try {
    const value = JSON.parse(text.trim()) as Partial<SlotReport>;
    if (
      typeof value.slot !== 'string' ||
      !STATES.has(String(value.state)) ||
      !(value.generation === null || Number.isSafeInteger(value.generation)) ||
      !(value.reason === null || typeof value.reason === 'string') ||
      !(value.bootId === null || typeof value.bootId === 'string')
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
    return value as SlotReport;
  } catch {
    return null;
  }
}

// Whether the kernel restarted since the root of the job started: the root's identity holds the
// boot id it was born under. Only POSIX identities carry it.
export function bootChanged(report: SlotReport): boolean | null {
  if (report.root === null || report.bootId === null) return null;
  const [boot] = report.root.created.split(':');
  return boot === undefined ? null : boot !== report.bootId;
}
