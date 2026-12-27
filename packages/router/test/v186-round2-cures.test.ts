// V1.63 / V1.86 round-2 Track C cures and Codex 2 HOLD cures (router: Finding 8
// case-insensitive QA choice list, Codex 2 HOLD #3 underscore-marked second state).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseReportState } from '../src/index.ts';

test('Finding 8: QA state choice lists are rejected regardless of OR/AND casing', () => {
  for (const conjunction of ['or', 'OR', 'Or', 'and', 'AND']) {
    const text = `# QA\n\nState: finished, owner_needed ${conjunction} blocked`;
    assert.equal(parseReportState(text), null, conjunction);
  }
  assert.equal(parseReportState('# QA\n\nState: finished\n\nAll rows covered.'), 'finished');
});

test('Codex 2 HOLD #3: contradictory underscore-marked second state on opening line rejects finished', () => {
  for (const second of [
    'State: finished. __State:__ Blocked',
    'State: finished. _State:_ Blocked',
    'State: finished. `State:` Blocked',
    'State: finished. **State:** Blocked',
    'State: finished. State: Blocked',
  ])
    assert.equal(parseReportState(second), null, second);
  assert.equal(parseReportState('State: finished. __State:__ finished'), 'finished');
  assert.equal(parseReportState('State: finished.\nmy_state: blocked'), 'finished');
  assert.equal(parseReportState('State: finished. my_state: pending'), 'finished');
});
