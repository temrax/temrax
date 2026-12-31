import assert from 'node:assert/strict';
import { inCommand, once } from '../../src/index.ts';

let reads = 0;
/** The number of the reading that the command remembers. It grows when live answers have ended. */
export const reading = (): number =>
  once(
    'live',
    ['reading'],
    () => ++reads,
    () => true,
  );

/** Whether the work, which may fail, ends what a command remembers of refs and settings. */
export async function endsLiveAnswers(work: () => unknown): Promise<boolean> {
  return inCommand(async () => {
    const before = reading();
    assert.equal(reading(), before);
    await Promise.resolve()
      .then(work)
      .catch(() => undefined);
    return reading() !== before;
  });
}
