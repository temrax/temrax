// A worker that stages an instruction change in the index only.
import test, { after, describe } from 'node:test';
import { assertInstructionChangeBlocked } from './support/work-instruction-change.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

describe('Project files in a worker tree', () => {
  test('a tracked mixed-case instruction blocks staging and admission after index only', () =>
    assertInstructionChangeBlocked('index only'));
});
