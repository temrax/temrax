// Counter-test of `groupEntry`: every scenario of an oracle a separate author wrote from the table of
// the queue entry of a group commit alone runs against the real reader, with recorded GitHub
// answers checked against the query's selection, and the two answers are compared. No network.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AdapterRefusal } from '@temrax/core/vcs';
import { PlatformUnavailable } from '../src/github.ts';
import type { GroupSubject } from '../src/queue.ts';
import {
  expectedGroupEntry,
  queueScenarios,
  type QueueExpectation,
  type QueueScenario,
  type ScenarioEntry,
} from './support/queue-oracle.ts';
import {
  B,
  entry,
  H,
  H2,
  Q,
  queueAnswer,
  queuePlatform,
  reader,
  X,
  Y,
} from './support/queue-world.ts';
import { ok, type Answer } from './support/world.ts';

const commits = { Q, B, X, Y, H, H2 } as const;
const entryIdOf = (id: string) => `MQE_${id}`;

function recorded(entryOf: ScenarioEntry, index: number): Record<string, unknown> {
  return entry({
    id: entryIdOf(entryOf.id),
    position: index + 1,
    state: entryOf.state,
    base: entryOf.baseCommit === null ? null : commits[entryOf.baseCommit],
    group:
      entryOf.group === null
        ? null
        : {
            commit: commits[entryOf.group.commit],
            parents: entryOf.group.parents.map((parent) => commits[parent]),
          },
    pull: { number: entryOf.pull, head: commits[entryOf.head], state: entryOf.pullState },
  });
}

function answerOf(scenario: QueueScenario): Answer {
  const tip = scenario.tip === null ? null : commits[scenario.tip];
  switch (scenario.answer) {
    case 'unavailable':
      return { exit: null, stdout: '' };
    case 'malformed':
      return ok(JSON.stringify({ data: { repository: { ref: null } } }));
    case 'no-queue':
      return ok(queueAnswer(null, tip));
    case 'queue':
      return ok(queueAnswer(scenario.entries.map(recorded), tip));
  }
}

test('the reader answers every oracle scenario of groupEntry as the table says', async (t) => {
  let compared = 0;
  const differences: string[] = [];
  for (const scenario of queueScenarios()) {
    const subject: GroupSubject =
      scenario.expected === null
        ? { group: Q, base: B }
        : {
            group: Q,
            base: B,
            expected: {
              entry: entryIdOf(scenario.expected.entry),
              head: commits[scenario.expected.head],
            },
          };
    let actual: QueueExpectation;
    try {
      const result = await reader(queuePlatform(() => answerOf(scenario)).runner).groupEntry(
        subject,
      );
      if (result.outcome === 'current') {
        const { entry: found } = result;
        actual = {
          kind: 'current',
          entry: found.entry.slice('MQE_'.length) as 'E1' | 'E2' | 'E3',
          position: found.position,
          state: found.state,
          pull: found.pull,
          head: found.head === H ? 'H' : 'H2',
        };
        assert.equal(found.group, Q);
        assert.equal(found.base, B);
        assert.ok(found.head === H || found.head === H2);
      } else actual = { kind: result.outcome, reason: result.reason };
    } catch (error) {
      if (error instanceof PlatformUnavailable) actual = { kind: 'throws', error: 'unavailable' };
      else if (
        error instanceof AdapterRefusal &&
        (error.reason === 'invalid_record' || error.reason === 'queue_required')
      )
        actual = { kind: 'throws', error: error.reason };
      else throw error;
    }
    const expected = expectedGroupEntry(scenario);
    compared += 1;
    try {
      assert.deepEqual(actual, expected);
    } catch {
      differences.push(
        `${JSON.stringify(scenario)}\n  expected ${JSON.stringify(expected)}\n  actual   ${JSON.stringify(actual)}`,
      );
    }
  }
  t.diagnostic(`scenarios compared: ${compared}`);
  assert.ok(compared > 0);
  assert.deepEqual(differences.slice(0, 5), [], `${differences.length} differences`);
});
