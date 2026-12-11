// An error the bridge answered: for a `run`, the run's own end inside the distribution is unproven, so
// the execution reports an unconfirmed end; for a `records` request it is that answered error. The
// transport's spawn is replaced by a fake child: no process starts.
import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { UnconfirmedEnd } from '../src/execution.ts';
import { WslAnswerError, wslExecution, wslRequest } from '../src/wsl.ts';

const OPTIONS = {
  executable: 'C:\\fixture\\wsl.exe',
  distribution: 'fixture',
  node: '/fixture/node',
  bridge: '/fixture/bridge',
  slot: '/fixture/slot',
};

function framed(value: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(value));
  const header = Buffer.alloc(4);
  header.writeUInt32BE(body.length);
  return Buffer.concat([header, body]);
}

// A child that reads the request's id and answers it with an error, then closes with exit 1.
function answeringError(): unknown {
  const emitter = new EventEmitter();
  const stdin = new PassThrough(),
    stdout = new PassThrough();
  let input = Buffer.alloc(0);
  stdin.on('data', (bytes: Buffer) => {
    input = Buffer.concat([input, bytes]);
    if (input.length < 4 || input.length < 4 + input.readUInt32BE(0)) return;
    const { id } = JSON.parse(input.subarray(4, 4 + input.readUInt32BE(0)).toString('utf8'));
    stdout.write(framed({ id, type: 'terminal', error: 'bridge-failed' }));
    setImmediate(() => emitter.emit('close', 1));
  });
  return Object.assign(emitter, {
    stdin,
    stdout,
    stderr: new PassThrough(),
    kill: () => true,
    unref: () => undefined,
  });
}

test(
  'an answered error: a run reports an unconfirmed end, a records request the answered error',
  { skip: process.platform !== 'win32' },
  async () => {
    const original = childProcess.spawn;
    childProcess.spawn = (() => answeringError()) as unknown as typeof original;
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        wslExecution(OPTIONS)({
          executable: '/usr/bin/true',
          cwd: '/',
          args: [],
          env: {},
          input: '',
        }),
        (error) => error instanceof UnconfirmedEnd,
      );
      await assert.rejects(
        wslRequest(OPTIONS, { operation: 'records', directory: '/fixture', suffix: 'x.jsonl' }),
        (error) => error instanceof WslAnswerError,
      );
    } finally {
      childProcess.spawn = original;
      syncBuiltinESMExports();
    }
  },
);
