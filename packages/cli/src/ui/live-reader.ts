import { parentPort, workerData } from 'node:worker_threads';
import { processHost } from '../host.ts';
import { failureOf, ui } from '../ui.ts';
import { writer, positionOf, sourceChanges, type ReadPosition } from './live-inputs.ts';

const parent = parentPort;
if (
  !parent ||
  !Array.isArray(workerData?.argv) ||
  !workerData.argv.every((arg: unknown) => typeof arg === 'string') ||
  !(workerData.flag instanceof Int32Array)
)
  throw new Error('Expected the local UI reader');

const host = processHost();
const control = writer(workerData.flag, () => parent.postMessage({ kind: 'released' }));
let published = workerData.published === true;
let collected = false;
let sourcesChanged: (() => boolean) | undefined;
let lastReport: (() => Promise<unknown>) | undefined;
parent.on('message', async (command) => {
  if (command === 'check') {
    if (sourcesChanged?.()) parent.postMessage({ kind: 'sourcesChanged' });
    return;
  }
  if (command === 'finish') {
    try {
      await lastReport?.();
      parent.postMessage({ kind: 'finished', saved: true });
    } catch {
      parent.postMessage({ kind: 'finished', saved: false });
    }
    return;
  }
  try {
    let fresh = false;
    let read: ReadPosition | undefined;
    let line = '';
    let message: string | undefined;
    const deferReport = (save: () => Promise<unknown>) => {
      control.working();
      if (!lastReport) parent.postMessage({ kind: 'deferred' });
      lastReport = save;
    };
    await ui(
      [...workerData.argv, '--no-open'],
      {
        ...host,
        liveCollection: {
          ...control,
          ...(collected ? { deferReport } : {}),
          watchStream: (folder) => parent.postMessage({ kind: 'stream', folder }),
          watchSources(files) {
            sourcesChanged = sourceChanges(files);
          },
          problem: (text) => {
            message = text;
          },
          warn: (text) => parent.postMessage({ kind: 'warning', text }),
          beforeRead(_repository, folder, ref) {
            const store = { git: workerData.git, folder, ref };
            read = { ...store, position: positionOf(store) };
          },
        },
        write: (result) => {
          line = result;
        },
        output: () => {},
      },
      ({ page, data }, phase) => {
        if (phase === 'prior' && published) return;
        fresh = phase === 'fresh';
        published = true;
        parent.postMessage({ kind: 'snapshot', snapshot: { page, data }, phase, read });
      },
    );
    if (fresh) {
      collected = true;
      parent.postMessage({ kind: 'done' });
    } else {
      const { page, journal, code } = JSON.parse(line);
      parent.postMessage({ kind: 'failed', result: { page, journal, code, message } });
    }
  } catch (error) {
    // Use the same path-free system diagnostic as the file. Never forward a raw exception.
    const { message } = failureOf(error);
    parent.postMessage({ kind: 'failed', message });
  }
});
