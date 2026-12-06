// The keeper's output reader. It runs in a worker thread because a pipe read blocks until data or
// the last writer's close arrives; the keeper's main thread keeps waiting on the job meanwhile.
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';
import { Status, Win32Error, closeHandle, readPipe, win32ErrorOf } from './native.ts';
import { publish } from './records.ts';

export interface DrainRequest {
  reader: bigint;
  destination: string;
  generation: string;
  ticket: string;
}
export interface DrainResult {
  eof: boolean;
  lost: number;
  incomplete: boolean;
}

function drain({ reader, destination, generation, ticket }: DrainRequest): DrainResult {
  let output: number | undefined;
  let incomplete = false;
  let lost = 0;
  let eof = false;
  try {
    output = openSync(destination, 'wx');
  } catch {
    incomplete = true;
  }
  const chunk = Buffer.alloc(32768);
  try {
    for (;;) {
      const read = readPipe(reader, chunk);
      if (read.status !== Status.success) {
        const error = win32ErrorOf(read.status);
        eof = error === Win32Error.brokenPipe;
        if (!eof) publish(generation, 'read-error', [ticket, error]);
        break;
      }
      if (!incomplete && output !== undefined) {
        try {
          writeSync(output, chunk, 0, read.count);
        } catch {
          incomplete = true;
        }
      }
      if (incomplete) lost += read.count;
    }
  } finally {
    if (output !== undefined) {
      try {
        fsyncSync(output);
        closeSync(output);
      } catch {
        incomplete = true;
      }
    }
    closeHandle(reader);
  }
  return { eof, lost, incomplete };
}

parentPort!.postMessage(drain(workerData as DrainRequest));
