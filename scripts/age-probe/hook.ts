/**
 * Preload hook (`--import`) installed ONLY in each isolated worker process.
 * Counts child process starts, bytes read (child stdout/stderr + fs reads),
 * decoded JSON record entries, peak RSS, and wall time strictly between
 * `markBegin()` and `markEnd()` so fixture setup and module loading are excluded.
 */
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import type { Host } from '../../packages/cli/src/host.ts';
import type { CommandStats, Measurement } from './types.ts';

interface MutableCommandStats {
  count: number;
  ms: number;
  stdoutBytes: number;
}

interface ProbeController {
  markBegin(): void;
  markEnd(): Measurement;
}

const PROBE_SYMBOL = Symbol.for('temrax.ageProbe.controller');

let active = false;
let t0 = 0;
let starts = 0;
let childStdoutBytes = 0;
let fsReadBytes = 0;
let jsonParses = 0;
let fsTextReads = 0;
const byCommand = new Map<string, MutableCommandStats>();

function commandKey(file: unknown, args: unknown): string {
  const name = basename(String(file))
    .replace(/\.exe$/iu, '')
    .toLowerCase();
  if (name !== 'git' || !Array.isArray(args)) return name;
  let index = 0;
  while (index < args.length && String(args[index]).startsWith('-')) {
    index += ['-c', '-C', '--git-dir', '--work-tree', '--namespace'].includes(String(args[index]))
      ? 2
      : 1;
  }
  const verb = String(args[index] ?? '');
  if (verb === 'cat-file' && index + 1 < args.length)
    return `git cat-file ${String(args[index + 1])}`;
  return `git ${verb}`;
}

function byteLengthOf(chunk: unknown): number {
  if (chunk === null || chunk === undefined) return 0;
  if (typeof chunk === 'string') return Buffer.byteLength(chunk, 'utf8');
  if (Buffer.isBuffer(chunk)) return chunk.byteLength;
  if (ArrayBuffer.isView(chunk)) return chunk.byteLength;
  return 0;
}

function noteCommand(key: string, ms: number, bytes: number): void {
  if (!active) return;
  starts += 1;
  childStdoutBytes += bytes;
  const entry = byCommand.get(key) ?? { count: 0, ms: 0, stdoutBytes: 0 };
  entry.count += 1;
  entry.ms += ms;
  entry.stdoutBytes += bytes;
  byCommand.set(key, entry);
}

// Wrap synchronous child process launches.
const origSpawnSync = cp.spawnSync;
cp.spawnSync = ((file: string, ...rest: unknown[]) => {
  const args = Array.isArray(rest[0]) ? rest[0] : [];
  const begin = active ? performance.now() : 0;
  const result = (origSpawnSync as (...p: unknown[]) => cp.SpawnSyncReturns<unknown>)(
    file,
    ...rest,
  );
  if (active) {
    const out = byteLengthOf(result.stdout) + byteLengthOf(result.stderr);
    noteCommand(commandKey(file, args), performance.now() - begin, out);
  }
  return result;
}) as typeof cp.spawnSync;

const origExecFileSync = cp.execFileSync;
cp.execFileSync = ((file: string, ...rest: unknown[]) => {
  const args = Array.isArray(rest[0]) ? rest[0] : [];
  const begin = active ? performance.now() : 0;
  try {
    const output = (origExecFileSync as (...p: unknown[]) => unknown)(file, ...rest);
    if (active)
      noteCommand(commandKey(file, args), performance.now() - begin, byteLengthOf(output));
    return output;
  } catch (error) {
    if (active) {
      const err = error as { stdout?: unknown; stderr?: unknown };
      const out = byteLengthOf(err?.stdout) + byteLengthOf(err?.stderr);
      noteCommand(commandKey(file, args), performance.now() - begin, out);
    }
    throw error;
  }
}) as typeof cp.execFileSync;

function observeStreamBytes(
  stream: NodeJS.ReadableStream | null | undefined,
  onBytes: (n: number) => void,
): void {
  if (!stream) return;
  const origEmit = stream.emit.bind(stream);
  stream.emit = ((event: string | symbol, ...args: unknown[]) => {
    if (event === 'data') onBytes(byteLengthOf(args[0]));
    return origEmit(event, ...args);
  }) as typeof stream.emit;
}

// Wrap asynchronous child process launches without switching streams into flowing mode.
const origSpawn = cp.spawn;
cp.spawn = ((file: string, ...rest: unknown[]) => {
  const args = Array.isArray(rest[0]) ? rest[0] : [];
  const wasActive = active;
  const begin = wasActive ? performance.now() : 0;
  const child = (origSpawn as (...p: unknown[]) => cp.ChildProcess)(file, ...rest);
  if (wasActive) {
    let bytes = 0;
    observeStreamBytes(child.stdout, (n) => {
      bytes += n;
    });
    observeStreamBytes(child.stderr, (n) => {
      bytes += n;
    });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      noteCommand(commandKey(file, args), performance.now() - begin, bytes);
    };
    child.on('close', finish);
    child.on('error', finish);
  }
  return child;
}) as typeof cp.spawn;

const origExecFile = cp.execFile;
cp.execFile = ((file: string, ...rest: unknown[]) => {
  const args = Array.isArray(rest[0]) ? rest[0] : [];
  const wasActive = active;
  const begin = wasActive ? performance.now() : 0;
  const child = (origExecFile as (...p: unknown[]) => cp.ChildProcess)(file, ...rest);
  if (wasActive) {
    let bytes = 0;
    observeStreamBytes(child.stdout, (n) => {
      bytes += n;
    });
    observeStreamBytes(child.stderr, (n) => {
      bytes += n;
    });
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      noteCommand(commandKey(file, args), performance.now() - begin, bytes);
    };
    child.on('close', finish);
    child.on('error', finish);
  }
  return child;
}) as typeof cp.execFile;

// Wrap filesystem reads (sync + async) to count exact bytes read and decoded text records.
const origReadFileSync = fs.readFileSync;
fs.readFileSync = ((...args: unknown[]) => {
  const output = (origReadFileSync as (...p: unknown[]) => unknown)(...args);
  if (active) {
    fsReadBytes += byteLengthOf(output);
    if (typeof output === 'string') fsTextReads += 1;
  }
  return output;
}) as typeof fs.readFileSync;

const origReadSync = fs.readSync;
fs.readSync = ((...args: unknown[]) => {
  const count = (origReadSync as (...p: unknown[]) => number)(...args);
  if (active && count > 0) fsReadBytes += count;
  return count;
}) as typeof fs.readSync;

const origPromisesReadFile = fs.promises.readFile;
fs.promises.readFile = (async (...args: unknown[]) => {
  const output = await (origPromisesReadFile as (...p: unknown[]) => Promise<unknown>)(...args);
  if (active) {
    fsReadBytes += byteLengthOf(output);
    if (typeof output === 'string') fsTextReads += 1;
  }
  return output;
}) as typeof fs.promises.readFile;

syncBuiltinESMExports();

// Wrap JSON.parse during the active window to count decoded JSON record objects.
const origJsonParse = JSON.parse;
JSON.parse = ((text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) => {
  const parsed = origJsonParse(text, reviver);
  if (active && parsed !== null && typeof parsed === 'object') jsonParses += 1;
  return parsed;
}) as typeof JSON.parse;

const controller: ProbeController = {
  markBegin() {
    starts = 0;
    childStdoutBytes = 0;
    fsReadBytes = 0;
    jsonParses = 0;
    fsTextReads = 0;
    byCommand.clear();
    t0 = performance.now();
    active = true;
  },
  markEnd() {
    active = false;
    const wallMs = performance.now() - t0;
    const nested = readers;
    if (nested) {
      readers = undefined;
      const rows = fs.readFileSync(nested.log, 'utf8').trim().split('\n');
      if (rows.length !== nested.started) throw new Error('Incomplete supervised reader counts');
      for (const row of rows) {
        const reader = JSON.parse(row) as Measurement;
        if (!reader.gitStarts) throw new Error('Git reader reported no Git starts');
        starts += 1 + reader.starts;
        childStdoutBytes += reader.childStdoutBytes;
        fsReadBytes += reader.fsReadBytes;
        jsonParses += reader.jsonParses;
        fsTextReads += reader.fsTextReads;
        for (const [key, stats] of Object.entries(reader.byCommand)) {
          const entry = byCommand.get(key) ?? { count: 0, ms: 0, stdoutBytes: 0 };
          entry.count += stats.count;
          entry.ms += stats.ms;
          entry.stdoutBytes += stats.stdoutBytes;
          byCommand.set(key, entry);
        }
      }
      byCommand.set('supervised node', { count: rows.length, ms: 0, stdoutBytes: 0 });
    }
    const sorted: Record<string, CommandStats> = {};
    for (const [key, value] of [...byCommand.entries()].sort((a, b) => b[1].count - a[1].count)) {
      sorted[key] = {
        count: value.count,
        ms: Math.round(value.ms),
        stdoutBytes: value.stdoutBytes,
      };
    }
    const measurement: Measurement = {
      starts,
      gitStarts: [...byCommand].reduce(
        (total, [key, stats]) => total + (key.startsWith('git ') ? stats.count : 0),
        0,
      ),
      byCommand: sorted,
      bytes: childStdoutBytes + fsReadBytes,
      childStdoutBytes,
      fsReadBytes,
      decodedEntries: jsonParses + fsTextReads,
      jsonParses,
      fsTextReads,
      peakRssMB: process.resourceUsage().maxRSS / 1024,
      wallMs,
    };
    return measurement;
  },
};

(globalThis as Record<PropertyKey, unknown>)[PROBE_SYMBOL] = controller;

export function probeController(): ProbeController {
  const found = (globalThis as Record<PropertyKey, unknown>)[PROBE_SYMBOL];
  if (!found) throw new Error('Age probe preload hook is not installed');
  return found as ProbeController;
}

// readView launches Git inside supervised Node readers. Preload the same counter
// there, since a hook in the worker alone sees only the supervisor.
let readers: { log: string; started: number } | undefined;
export function traceReaders(host: Host, log: string): Host {
  const nested = { log, started: 0 };
  readers = nested;
  return {
    ...host,
    execution(slot) {
      const execute = host.execution(slot);
      return (command) => {
        nested.started++;
        return execute({
          ...command,
          args: ['--import', import.meta.url, ...command.args],
          env: { ...command.env, TEMRAX_AGE_READER_LOG: log },
        });
      };
    },
  };
}

const nestedLog = process.env.TEMRAX_AGE_READER_LOG;
if (nestedLog) {
  controller.markBegin();
  process.once('exit', () =>
    fs.appendFileSync(nestedLog, JSON.stringify(controller.markEnd()) + '\n'),
  );
}
