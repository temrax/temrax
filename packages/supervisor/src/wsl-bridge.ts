import { isAbsolute } from 'node:path';
import { frame, Frames } from './frames.ts';
import { nativeExecution } from './execution.ts';
import type { ExecutionCommand } from './execution.ts';
import { requirePlatform } from './posix/state.ts';
import { readRecords } from './wsl-records.ts';

const frames = new Frames(),
  controller = new AbortController();
let id: string | undefined,
  started = false,
  protocolFailed = false;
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
        ...outcome,
        stdout: Buffer.from(outcome.stdout).toString('base64'),
        stderr: Buffer.from(outcome.stderr).toString('base64'),
      };
    } else if (item.operation === 'records') {
      const directory = item.directory as string,
        suffix = item.suffix as string;
      if (!isAbsolute(directory) || !/^[0-9a-f-]{36}\.jsonl$/.test(suffix))
        throw new Error('invalid-record-request');
      // Asynchronous, so that a cancel frame is read during the walk and stops it at its next step.
      result = await readRecords(directory, suffix, controller.signal);
    } else throw new Error('invalid-operation');
    if (protocolFailed) throw new Error('protocol-failed');
    process.stdout.write(frame({ id, type: 'terminal', result }));
  } catch {
    process.exitCode = 1;
    process.stdout.write(frame({ id, type: 'terminal', error: 'bridge-failed' }));
  } finally {
    clearTimeout(timer);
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
    protocolFailed = true;
    process.exitCode = 1;
    controller.abort();
    if (!started) {
      clearTimeout(timer);
      process.stdin.destroy();
    }
  }
});
process.stdin.on('end', () => {
  try {
    frames.end();
  } catch {
    protocolFailed = true;
    process.exitCode = 1;
  }
  controller.abort();
  clearTimeout(timer);
});
process.stdin.on('error', () => {
  protocolFailed = true;
  process.exitCode = 1;
  controller.abort();
});
process.stdout.on('error', () => controller.abort());
