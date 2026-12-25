// One of two processes that put the same bytes into one evidence store at the same moment. The parent
// names the round and the time; the answer is the error of the store, or `null`.
import { localEvidenceStore } from '../../src/evidence-store.ts';
import { sha256 } from '../../src/canonical.ts';

/** The bytes of a round. Both processes make the same ones. */
export const bytesOf = (round: number) =>
  Buffer.from(`toy evidence of round ${round}\n`.repeat(200));

const root = process.argv[2];
if (process.send && root !== undefined) {
  const store = localEvidenceStore(root);
  process.on('message', async ({ round, at }: { round: number; at: number }) => {
    const bytes = bytesOf(round);
    // A timer is too coarse to meet the other process.
    while (Date.now() < at);
    try {
      const digest = await store.put(bytes);
      process.send!(digest === sha256(bytes) ? null : 'another digest');
    } catch (error) {
      process.send!(String(error));
    }
  });
  process.send('ready');
}
