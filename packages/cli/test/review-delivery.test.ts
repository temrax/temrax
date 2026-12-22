// From the refusal of a delivery to its merge with the commands alone: `temrax deliver` names the
// missing review, `temrax review run` finds everything itself, and the corrected change lands.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { deliverProject } from '../src/deliver.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { reviewCommand } from '../src/review.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { setup } from './support/delivery.ts';
import { git, NAME, PULL } from './support/gate-world.ts';
import {
  answersOf,
  inventedGh,
  ORDER,
  recordPath,
  REVIEWED,
  write,
} from './support/review-checkout.ts';
import { API_MODEL, OPENAI_KEY } from './support/review-platform.ts';
import { MODEL } from './support/world.ts';
import { json, message, reasoning, response } from '../../router/test/support/openai.ts';

test(
  'a change is refused for its review, corrected, approved and delivered without an option',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t, 'pass', false, 'main', {
      configText: JSON.stringify({
        ...REVIEWED,
        schemaVersion: 7,
        operation: { mode: 'single-user' },
        evidence: { verify: { effectLevel: 'required' } },
        mergeGovernance: {
          gate: { effectLevel: 'required' },
          verdict: { effectLevel: 'required' },
        },
      }),
      files: {
        ...VERIFIED_PROJECT,
        'test/a.test.mjs': "import test from 'node:test';\ntest('passes',()=>{});",
      },
    });
    const { work, world: outer } = { work: w.world.work, world: w.world.world };
    const session = { client: 'claude-code', id: '0e1d2c3b-4a59-4687-9a5b-6c7d8e9f0a1b' } as const;
    write(recordPath(outer.home, session), answersOf('claude-code', [MODEL]));
    let answer = 'FINDING: major | src/a.ts:1 | wrong\nVERDICT: REQUEST_CHANGES';
    const platformHost = () => {
      const host = w.hostFor([w.row]);
      return {
        ...host,
        environment: {
          ...host.environment,
          [OPENAI_KEY]: 'invented-openai-value-never-real',
          CLAUDE_CODE_SESSION_ID: session.id,
        },
        github: (gh) => {
          const { run } = host.github!(gh);
          return {
            run: async (args, input, limit) =>
              args[3] === `repos/${NAME}/pulls/${PULL}`
                ? { exit: 0, stdout: Buffer.from(JSON.stringify(ORDER)) }
                : run(args, input, limit),
          };
        },
        transport: async (url, init) => {
          const { tools } = JSON.parse(String(init.body));
          return url.endsWith('/responses/input_tokens')
            ? json({ object: 'response.input_tokens', input_tokens: 1000 })
            : json(response(API_MODEL, [reasoning, message(answer)], { tools, effort: 'high' }));
        },
      } satisfies Host;
    };
    inventedGh(t);
    mock.method(process, 'cwd', () => work);
    t.after(() => mock.restoreAll());
    const target = () => ({ ...w.target, head: git(work, ['rev-parse', 'HEAD']) });
    const last = () => JSON.parse(outer.lines.at(-1)!);
    const deliver = async () => [await deliverProject(platformHost(), target()), last()] as const;
    const review = async () => [await reviewCommand(['run'], platformHost()), last()] as const;

    const [refused, why] = await deliver();
    assert.equal(refused, EXIT.domainBlocked, JSON.stringify(why));
    assert.deepEqual(
      why.decision.reasons.map(({ code, role }: { code: string; role: string }) => [code, role]),
      [['assignment_missing', 'code-review']],
    );
    assert.match(why.hint, /"code-review"\. Run temrax review run, then temrax deliver again\./u);

    const [red, findings] = await review();
    assert.equal(red, EXIT.domainBlocked, JSON.stringify(findings));
    writeFileSync(join(work, 'src/a.ts'), 'export const a = 3;\n');
    git(work, ['commit', '-qam', 'Correct the value']);
    w.row.head = git(work, ['rev-parse', 'HEAD']);
    answer = 'FINDING: none\nVERDICT: APPROVE';
    const [green, approved] = await review();
    assert.equal(green, EXIT.passed, JSON.stringify(approved));
    assert.equal(approved.record.round, 2);

    const [landed, result] = await deliver();
    assert.deepEqual([landed, result.outcome], [EXIT.passed, 'merged'], JSON.stringify(result));
    assert.equal(result.hint, undefined);
  },
);
