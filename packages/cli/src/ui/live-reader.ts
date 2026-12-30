import { parentPort, workerData } from 'node:worker_threads';
import { processHost } from '../host.ts';
import { ui } from '../ui.ts';

const parent = parentPort;
if (!parent || !Array.isArray(workerData) || !workerData.every((arg) => typeof arg === 'string'))
  throw new Error('Expected the local UI reader');

const host = processHost();
let published = false;
parent.on('message', async () => {
  try {
    let fresh = false;
    let line = '';
    await ui(
      [...workerData, '--no-open'],
      {
        ...host,
        write: (result) => {
          line = result;
        },
        output: () => {},
      },
      (snapshot, phase, streamFolder) => {
        if (phase === 'prior' && published) return;
        fresh = phase === 'fresh';
        published = true;
        parent.postMessage({ kind: 'snapshot', snapshot, phase, streamFolder });
      },
    );
    parent.postMessage(fresh ? { kind: 'done' } : { kind: 'failed', line });
  } catch {
    // Refusals must never disclose diagnostics or discard the last complete publication.
    parent.postMessage({ kind: 'failed' });
  }
});
