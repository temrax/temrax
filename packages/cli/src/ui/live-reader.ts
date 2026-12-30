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
