import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { run } from '../src/cli.ts';
import { storeQa } from '../src/qa.ts';
import { roleResult } from '../../gate/test/support/world.ts';
import { queueWorld, NAME, PULL } from './support/queue-run-world.ts';
import { orderHash, updatedEvidence } from './support/qa-order.ts';
import { gitPath } from './support/world.ts';

test('queue judgement requires readable, matching pull text even after publication', async (t) => {
  await checkQueue(t, '0f1b8207d6dad3e0a0ffc437c6c8d30a4faf026fae84885dccb2d37203be968c', [
    ['BODY-MARK one\r\nBODY-MARK two \r\n\r\n', []],
    ['BODY-MARK one\nBODY-MARK three', ['record_stale']],
    [null, ['qa_order_unreadable']],
  ]);
});

test('the queue counts the published QA record after an evidence edit', async (t) => {
  await checkQueue(t, orderHash, [[updatedEvidence, []]]);
});

async function checkQueue(t: TestContext, request: string, cases: [string | null, string[]][]) {
  const q = await queueWorld(t, true);
  const { host, github } = q.hostWith(q.current);
  const original = roleResult({ repository: NAME, pullRequest: PULL, base: q.base, head: q.base });
  const body = 'finished\nPLAN-MARK';
  const digest = await storeQa(
    { repository: q.remote, git: gitPath() },
    {
      ...original,
      binding: {
        ...original.binding,
        request,
        diff: createHash('sha256').update(body).digest('hex'),
      },
    },
    body,
  );
  for (const [text, expected] of cases) {
    let reads = 0;
    const client: typeof host = {
      ...host,
      github: () => ({
        run: async (args, input, limit) => {
          if (args[3] === 'repos/' + NAME + '/pulls/7') {
            reads++;
            return {
              exit: 0,
              stdout: Buffer.from(
                JSON.stringify(text === null ? {} : { title: 'V9.9 TITLE-MARK', body: text }),
              ),
            };
          }
          return github.runner.run(args, input, limit);
        },
      }),
    };
    const out = join(q.world.root, 'run-' + (expected[0] ?? 'current'));
    await run(q.args({ '--out': out }), client);
    const line = q.last();
    assert.ok(reads > 0, JSON.stringify(line));
    assert.deepEqual(
      line.decision.reasons
        .filter((r: { role: string }) => r.role === 'qa')
        .map((r: { code: string }) => r.code),
      expected,
    );
    if (expected.length) assert.match(line.decision.decision, /block/u);
    else {
      const file = JSON.parse(readFileSync(join(out, 'decision.json'), 'utf8'));
      assert.deepEqual(file.inputs.results, [digest]);
    }
  }
}
