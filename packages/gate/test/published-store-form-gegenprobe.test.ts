import { describe, test } from 'node:test';
import {
  checkState,
  hand,
  messages,
  refs,
  store,
  written,
} from './support/published-gegenprobe.ts';
import type { State } from './support/published-gegenprobe.ts';

const matrix: readonly State[] = [
  { name: 'no published store exists: every tip is null', stores: {} },
  {
    name: 'several records per store, all by the writers',
    stores: {
      [refs.contracts]: store(...written('k1', 'k2', 'k3')),
      [refs.choices]: store(...written('cA2', 'cB3')),
      [refs.verdicts]: store(...written('v1', 'v2', 'v3')),
      [refs.results]: store(...written('r1', 'r2')),
    },
  },
  {
    name: 'one store holds a record, the other three are empty',
    stores: { [refs.results]: store(...written('r1')) },
  },
  {
    name: 'twin: a verdict commit by hand in the store form',
    stores: { [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'])) },
  },
  {
    name: 'fault: a verdict commit by another author',
    stores: {
      [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'], { identity: 'other-author' })),
    },
  },
  {
    name: 'fault: a verdict commit by another committer',
    stores: {
      [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'], { identity: 'other-committer' })),
    },
  },
  {
    name: 'fault: a verdict commit with an encoding header',
    stores: {
      [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'], { encodingHeader: true })),
    },
  },
  {
    name: 'fault: a verdict commit whose message lacks its line end',
    stores: {
      [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'], { message: 'temrax verdict' })),
    },
  },
  {
    name: 'fault: a verdict commit with two parents',
    stores: { [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'], { merge: true })) },
  },
  {
    name: 'fault: a verdict commit with an entry not named by a digest',
    stores: {
      [refs.verdicts]: store(...written('v1'), hand(['v1', 'v2'], { strayEntry: true })),
    },
  },
  {
    name: 'fault: the verdicts ref names a blob',
    stores: { [refs.verdicts]: { chain: [], blobRef: true } },
  },
  {
    name: "fault: a role result commit with another store's message",
    stores: {
      [refs.results]: store(...written('r1'), hand(['r1', 'r2'], { message: messages.verdict })),
    },
  },
  {
    name: "twin: a role result commit by hand with the store's own message",
    stores: { [refs.results]: store(...written('r1'), hand(['r1', 'r2'])) },
  },
  {
    name: 'fault: a choice commit whose message holds more text',
    stores: {
      [refs.contracts]: store(...written('k1')),
      [refs.choices]: store(
        ...written('cA1'),
        hand(['cA1', 'cB1'], { message: 'temrax contract-choice\n\nchosen by hand\n' }),
      ),
    },
  },
  {
    name: 'twin: a choice commit by hand in the store form',
    stores: {
      [refs.contracts]: store(...written('k1')),
      [refs.choices]: store(...written('cA1'), hand(['cA1', 'cB1'])),
    },
  },
  {
    name: 'fault: a contract store commit by another author',
    stores: {
      [refs.contracts]: store(...written('k1'), hand(['k1', 'k2'], { identity: 'other-author' })),
    },
  },
  {
    name: 'twin: a contract addendum by hand in the store form',
    stores: { [refs.contracts]: store(...written('k1'), hand(['k1', 'k2'])) },
  },
  {
    name: 'fault: a later verdict commit drops an entry',
    stores: { [refs.verdicts]: store(...written('v1', 'v2'), hand(['v2', 'v3'])) },
  },
  {
    name: 'twin: a later verdict commit keeps every entry',
    stores: { [refs.verdicts]: store(...written('v1', 'v2'), hand(['v1', 'v2', 'v3'])) },
  },
  {
    name: 'fault: a later contract store commit drops a revision',
    stores: { [refs.contracts]: store(...written('k1', 'k3'), hand(['k1', 'k2'])) },
  },
  {
    name: 'twin: a later contract store commit keeps every revision',
    stores: { [refs.contracts]: store(...written('k1', 'k3'), hand(['k1', 'k2', 'k3'])) },
  },
  {
    name: 'fault: an older verdict commit by another author below a good tip',
    stores: {
      [refs.verdicts]: store(hand(['v1'], { identity: 'other-author' }), hand(['v1', 'v2'])),
    },
  },
  {
    name: 'twin: two verdict commits by hand in the store form',
    stores: { [refs.verdicts]: store(hand(['v1']), hand(['v1', 'v2'])) },
  },
  {
    name: 'fault: a verdict with an extra field',
    stores: { [refs.verdicts]: store(...written('v1'), hand(['v1', 'vX'])) },
  },
  {
    name: 'fault: a role result with an extra field',
    stores: { [refs.results]: store(hand(['rX'])) },
  },
  {
    name: 'fault: a role result in the verdicts store',
    stores: { [refs.verdicts]: store(...written('v1'), hand(['v1', 'r1'])) },
  },
  {
    name: 'twin: role results by hand in their own store',
    stores: { [refs.results]: store(hand(['r1', 'r2'])), [refs.verdicts]: store(...written('v1')) },
  },
];

describe('published records: the projection check against the oracle', () => {
  for (const state of matrix) {
    test(state.name, (context) => checkState(context, state));
  }
});
