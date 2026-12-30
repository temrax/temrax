import { parentPort, workerData } from 'node:worker_threads';
import { processHost } from '../host.ts';
import { ui } from '../ui.ts';
import { writer, positionOf, type ReadPosition } from './live-inputs.ts';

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
let published = false;
parent.on('message', async () => {
  try {
    let fresh = false;
    let read: ReadPosition | undefined;
    let line = '';
    await ui(
      [...workerData.argv, '--no-open'],
      {
        ...host,
        liveCollection: {
          ...control,
          beforeRead(repository, folder, ref) {
            const store = { repository, folder, ref };
            read = { ...store, position: positionOf(store) };
          },
        },
        write: (result) => {
          line = result;
        },
        output: () => {},
      },
      (snapshot, phase) => {
        if (phase === 'prior' && published) return;
        fresh = phase === 'fresh';
        published = true;
        parent.postMessage({ kind: 'snapshot', snapshot, phase, read });
      },
    );
    if (fresh) parent.postMessage({ kind: 'done' });
    else {
      const { page, journal, code } = JSON.parse(line);
      parent.postMessage({ kind: 'failed', result: { page, journal, code } });
    }
  } catch {
    // Refusals must never disclose diagnostics or discard the last complete publication.
    parent.postMessage({ kind: 'failed' });
  }
});
