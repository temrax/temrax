// `deliver` starts the required review itself where that costs no money of its own (V1.502). The
// reviewer is a stand-in for the Claude CLI; no client is installed and nothing is asked of anybody.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { Host } from '../src/host.ts';
import { markSession } from '../src/session-mark.ts';
import { EXIT } from '../src/outcome.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { deliveries, measured } from './support/criteria.ts';
import { setup } from './support/delivery.ts';
import { git, NAME, PULL } from './support/gate-world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';
import { ORDER, recordOf, recordPath, REVIEWED, write } from './support/review-checkout.ts';
import { API_MODEL, plainExecution } from './support/review-platform.ts';
import { claudeStub } from './support/stub-cli.ts';
import { MODEL } from './support/world.ts';

usePlainSupervisor();

const reviewer = {
  ...REVIEWED,
  router: {
    ...REVIEWED.router,
    route: 'subscription-only',
    assignments: [{ role: 'code-review', profiles: ['opus'] }],
  },
  models: [
    { id: 'opus', provider: 'anthropic', family: 'claude', model: MODEL, effort: 'high' },
    { id: 'sol', provider: 'openai', family: 'gpt', model: API_MODEL, effort: 'high' },
  ],
};
const STARTS = /^Starting the review of the role "code-review": /u;

async function delivery(t: TestContext, route: string, answer: string, commit = '') {
  const at = await setup(t, 'pass', false, {
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs': measured(
        "const items = ['one', 'two']; await t.test('units-after=' + items.length, () => {});",
      ),
    },
    configText: JSON.stringify({
      ...reviewer,
      router: { ...reviewer.router, route },
      schemaVersion: 8,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' } },
      mergeGovernance: { gate: { effectLevel: 'required' }, verdict: { effectLevel: 'required' } },
    }),
  });
  const { home } = at.world.world;
  if (commit !== '')
    git(at.world.work, [
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      commit,
    ]);
  const stub = claudeStub(join(home, '.local', 'bin'), { billing: 'subscription', answer });
  // The change was written in a Codex session, which left its mark.
  const id = '0e1d2c3b-4a59-4687-9a5b-000000000502';
  write(recordPath(home, { client: 'codex', id }), recordOf('codex', [API_MODEL]));
  const session = {
    ...at.world.host,
    environment: { ...at.world.host.environment, CODEX_THREAD_ID: id },
  };
  assert.equal(
    await markSession(session, at.world.work, { role: null, pullRequest: null }),
    'marked',
  );
  // The stand-in for GitHub also gives the text of the pull request, which the reviewer reads.
  const order = `repos/${NAME}/pulls/${PULL}`;
  const reviewable = (rows: unknown): Host => {
    const host = at.hostFor(rows);
    return {
      ...host,
      execution: () => plainExecution,
      github: (gh) => {
        const runner = host.github!(gh);
        return {
          run: async (args, input, limit) =>
            args.includes(order)
              ? { exit: 0, stdout: Buffer.from(JSON.stringify(ORDER)) }
              : runner.run(args, input, limit),
        };
      },
    };
  };
  const run = deliveries({ ...at, hostFor: reviewable });
  return {
    ...run,
    at,
    /** The same delivery with the words of the user at hand. */
    withWords: (requestFile: string) =>
      deliveries({
        ...at,
        target: { ...at.target, ...{ requestFile } },
        hostFor: reviewable,
      }),
    calls: () => stub.calls().filter(({ input }) => input.includes('VERDICT')).length,
    inputs: () =>
      stub
        .calls()
        .map(({ input }) => input)
        .join('\n'),
  };
}

test('a required review on the subscription is started, announced and then judged', async (t) => {
  const { deliver, notices, calls } = await delivery(t, 'subscription-only', 'VERDICT: APPROVE');
  const { exit, answer } = await deliver();
  assert.equal(answer.outcome, 'merged', JSON.stringify(answer));
  assert.equal(exit, EXIT.passed);
  assert.equal(answer.reviews[0].status, 'written');
  const said = notices.find((line) => STARTS.test(line));
  assert.match(
    said ?? '',
    /at effort high reads the change on your Anthropic subscription, with no API charge/u,
  );
  assert.ok(calls() > 0);
});

test('a started review that asks for changes blocks, and its findings are in the answer', async (t) => {
  const finding = 'FINDING: major | example.ts:1 | the order above the stock is accepted';
  const { deliver } = await delivery(
    t,
    'subscription-only',
    `${finding}\nVERDICT: REQUEST_CHANGES`,
  );
  const { exit, answer } = await deliver();
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
  assert.equal(answer.outcome, 'blocked');
  assert.match(JSON.stringify(answer.reviews[0].findingLines), /above the stock/u);
  assert.equal(answer.decision.reasons[0].code, 'changes_requested');
});

test('a review that would cost a paid call is not started, and delivery stops as before', async (t) => {
  const { deliver, notices, calls } = await delivery(t, 'api-first', 'VERDICT: APPROVE');
  const { exit, answer } = await deliver();
  assert.equal(exit, EXIT.domainBlocked, JSON.stringify(answer));
  assert.equal(answer.decision.reasons[0].code, 'assignment_missing');
  assert.match(answer.hint, /temrax review run/u);
  assert.equal(answer.reviews, undefined);
  assert.equal(
    notices.some((line) => STARTS.test(line)),
    false,
  );
  assert.equal(calls(), 0);
});

test('where the change names a result, the review starts only with the words of the user', async (t) => {
  const named = 'Keep stock\n\nCriterion units-after: the items that remain in stock => 2';
  const { deliver, notices, calls, inputs, withWords, at } = await delivery(
    t,
    'subscription-only',
    'VERDICT: APPROVE',
    named,
  );
  const without = await deliver();
  assert.equal(calls(), 0, JSON.stringify(without.answer));
  assert.match(
    JSON.stringify(without.answer),
    /temrax deliver --request-file <file> starts this review/u,
  );
  assert.equal(
    notices.some((line) => STARTS.test(line)),
    false,
  );

  const words = join(at.world.world.root, 'words.txt');
  writeFileSync(words, 'Two items must remain in stock.');
  const given = withWords(words);
  await given.deliver();
  assert.ok(given.notices.some((line) => STARTS.test(line)));
  assert.match(inputs(), /Two items must remain in stock/u);
});
