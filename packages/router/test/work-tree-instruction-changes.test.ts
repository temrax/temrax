// A worker that edits a tracked instruction. Other cases: work-tree-instruction-delete.test.ts and work-tree-instruction-index.test.ts.
import test, { after, describe } from 'node:test';
import { assertInstructionChangeBlocked } from './support/work-instruction-change.ts';
import { removeWorkFixtures } from './support/work.ts';

after(removeWorkFixtures);

describe('Project files in a worker tree', () => {
  test('a tracked mixed-case instruction blocks staging and admission after edit', () =>
    assertInstructionChangeBlocked('edit'));
});
