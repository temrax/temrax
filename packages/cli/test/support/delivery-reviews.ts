// Exercise the real review, gate and delivery with a stand-in for each network boundary.
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { parseDeliveryProof } from '@temrax/schema/governance';
import { run } from '../../src/cli.ts';
import type { Host } from '../../src/host.ts';
import { EXIT } from '../../src/outcome.ts';
import { json, message, reasoning, response } from '../../../router/test/support/openai.ts';
import { VERIFIED_PROJECT } from './claim-7.ts';
import { deliveries, measured } from './criteria.ts';
import { setup } from './delivery.ts';
import { git, NAME, PULL } from './gate-world.ts';
import { LUNA } from './review-answers.ts';
import { REVIEWED } from './review-checkout.ts';
import { API_MODEL, OPENAI_KEY, plainExecution, PROMPT } from './review-platform.ts';
import { gitPath, MODEL } from './world.ts';

const words = 'Two items must remain in stock.';
export const step =
  "Put the user's words, word for word, into a file outside the project and run temrax review run --request-file <file>";
export const report = measured(
  "const items = ['one', 'two']; await t.test('units-after=' + items.length, () => {});",
);
const pair = {
  router: {
    ...REVIEWED.router,
    assignments: [...REVIEWED.router.assignments, { role: 'second', profiles: ['luna'] }],
  },
  models: [...REVIEWED.models, LUNA],
  review: {
    familyPolicy: [...REVIEWED.review.familyPolicy, { role: 'second', policy: 'other-model' }],
    required: [...REVIEWED.review.required, { role: 'second', paths: 'repository' }],
    rounds: 3,
  },
};

export async function project(
  t: TestContext,
  two = false,
  knows = false,
  rounds?: number,
  verdict = 'APPROVE',
) {
  const at = await setup(t, 'pass', false, {
    files: {
      ...VERIFIED_PROJECT,
      'test/a.test.mjs': "import test from 'node:test';\ntest('empty',()=>{});",
      ...(knows ? { 'AGENTS.md': 'Criterion <name>: <request> => <value>\n' } : {}),
    },
    configText: JSON.stringify({
      ...REVIEWED,
      ...(two ? pair : {}),
      ...(rounds === undefined ? {} : { review: { ...REVIEWED.review, rounds } }),
      schemaVersion: 8,
      operation: { mode: 'single-user' },
      evidence: { verify: { effectLevel: 'required' } },
      mergeGovernance: { gate: { effectLevel: 'required' }, verdict: { effectLevel: 'required' } },
    }),
  });
  const { world: w, row, hostFor } = at;
  const { work } = w;
  const calls: string[] = [];
  let n = 0;
  async function review(withWords: boolean, role = 'code-review') {
    row.head = git(work, ['rev-parse', 'HEAD']);
    n++;
    const file = (name: string, value: string) => w.world.file(name + '-' + n, value);
    const host: Host = {
      ...hostFor([row]),
      environment: { ...w.host.environment, [OPENAI_KEY]: 'invented-openai-value-never-real' },
      execution: () => plainExecution,
      transport: async (url, init) => {
        if (url.endsWith('/responses/input_tokens'))
          return json({ object: 'response.input_tokens', input_tokens: 1000 });
        const body = JSON.parse(String(init.body));
        if (withWords) assert.ok(JSON.stringify(body).includes(words));
        calls.push(body.model);
        return json(
          response(body.model, [reasoning, message('VERDICT: ' + verdict)], {
            tools: body.tools,
            effort: 'high',
          }),
        );
      },
    };
    const exit = await run(
      [
        'review',
        'run',
        '--vcs',
        'github',
        '--gh',
        file('gh', 'x'),
        '--repository',
        work,
        '--repository-name',
        NAME,
        '--pull-request',
        String(PULL),
        '--role',
        role,
        '--git',
        gitPath(),
        '--authors',
        file(
          'authors',
          JSON.stringify({
            candidate: row.head,
            entries: [{ kind: 'author', family: 'claude', model: MODEL }],
          }),
        ),
        '--prompt-file',
        file('prompt', PROMPT),
        '--result',
        w.world.root + '/result-' + n + '.json',
        ...(withWords ? ['--request-file', file('order', words)] : []),
      ],
      host,
    );
    assert.equal(exit, verdict === 'APPROVE' ? 0 : EXIT.domainBlocked, JSON.stringify(w.last()));
    return w.last().status;
  }
  const delivery = deliveries(at);
  function recorded() {
    const ref = 'refs/temrax/proofs';
    const id = git(work, ['ls-tree', '--name-only', ref]);
    return parseDeliveryProof(git(work, ['show', ref + ':' + id])).review;
  }
  return { work, review, recorded, calls, delivery };
}
