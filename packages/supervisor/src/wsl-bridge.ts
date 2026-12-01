import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join, isAbsolute } from 'node:path';
import { frame, Frames } from './frames.ts';
import { nativeExecution } from './execution.ts';
import type { ExecutionCommand } from './execution.ts';
import { requirePlatform } from './posix/state.ts';

const frames = new Frames(),
  controller = new AbortController();
let id: string | undefined,
  started = false;
const timer = setTimeout(() => controller.abort(), 3600000);
async function request(item: Record<string, unknown>): Promise<void> {
  id = item.id as string;
  try {
    requirePlatform();
    const slot = item.slot as string;
    if (!isAbsolute(slot)) throw new Error('invalid-slot');
    let result: unknown;
    if (item.operation === 'run') {
      const outcome = await nativeExecution(slot)({
        ...(item.command as ExecutionCommand),
        signal: controller.signal,
      });
      result = {
        ticket: outcome.ticket,
        state: outcome.terminal,
        outcome: {
          ...outcome,
          stdout: Buffer.from(outcome.stdout).toString('base64'),
          stderr: Buffer.from(outcome.stderr).toString('base64'),
        },
      };
    } else if (item.operation === 'records') {
      const directory = item.directory as string,
        suffix = item.suffix as string;
      if (!isAbsolute(directory) || !/^[0-9a-f-]{36}\.jsonl$/.test(suffix))
        throw new Error('invalid-record-request');
      const records: string[] = [];
      const walk = (folder: string) => {
        if (!lstatSync(folder).isDirectory()) throw new Error('invalid-record-directory');
        for (const name of readdirSync(folder)) {
          const path = join(folder, name),
            entry = lstatSync(path);
          if (entry.isSymbolicLink()) throw new Error('linked-record');
          if (entry.isDirectory()) walk(path);
          else if (entry.isFile() && name.endsWith(suffix))
            records.push(readFileSync(path, 'utf8'));
        }
      };
      walk(directory);
      result = records;
    } else throw new Error('invalid-operation');
    process.stdout.write(frame({ id, type: 'terminal', result }));
  } catch {
    process.stdout.write(frame({ id, type: 'terminal', error: 'bridge-failed' }));
  } finally {
    clearTimeout(timer);
    process.stdin.pause();
  }
}
process.stdin.on('data', (bytes: Buffer) => {
  try {
    for (const value of frames.push(bytes)) {
      const item = value as Record<string, unknown>;
      if (!item || typeof item.id !== 'string') throw new Error('invalid-request');
      if (item.type === 'request' && !started) {
        started = true;
        void request(item);
      } else if (item.type === 'cancel' && item.id === id) controller.abort();
      else throw new Error('invalid-request');
    }
  } catch {
    controller.abort();
  }
});
process.stdin.on('end', () => {
  controller.abort();
  clearTimeout(timer);
});
process.stdin.on('error', () => controller.abort());
process.stdout.on('error', () => controller.abort());
