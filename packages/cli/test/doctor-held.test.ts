// What `temrax doctor` tells a person after another program held the new files of Temrax for the
// whole wait: one sentence for a helper version and for a job's reservation. Folders are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { helperDiagnosis } from '../src/doctor.ts';

type HelperFailureRecord = Parameters<typeof helperDiagnosis>[0][number];

const record = (call: string, detail: string): HelperFailureRecord => ({
  outcome: 'helper_start_failed',
  cause: {
    call,
    executable: 'invented',
    code: null,
    errno: null,
    status: null,
    signal: null,
    detail,
  },
  evidence: 'not_queried',
  policy: null,
});
const held = (word: string, folder: string) =>
  `${word}: another program, probably a virus scanner, holds the new files in ${folder}; start again`;

test('a refusal after a held rename is one sentence with the folder and what to do', () => {
  for (const [call, word, folder] of [
    ['provision', 'helper-publish-failed', 'X:\\invented\\helpers\\win32-x64-python'],
    ['reserve', 'reservation-held', 'X:\\invented\\jobs\\attempt-0'],
  ] as const)
    assert.deepEqual(helperDiagnosis([record(call, held(word, folder))], 'not_elevated').steps, [
      `Another program, probably a virus scanner, holds the new files in ${folder}. Start the command again. Nothing was started, and nothing has to be tidied up.`,
    ]);
});

test('a refused publish without a held rename keeps the general sentence', () => {
  const [step] = helperDiagnosis(
    [record('provision', 'helper-publish-failed')],
    'not_elevated',
  ).steps;
  assert.match(
    step!,
    /^The supervisor's helper invented failed at provision: .*\(helper-publish-failed\)/u,
  );
});
