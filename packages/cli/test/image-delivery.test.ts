import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { deliverProject } from '../src/deliver.ts';
import { placesOf } from '../src/places.ts';
import { storeQa } from '../src/qa.ts';
import { sha256 } from '../src/qa-order.ts';
import { setup } from './support/delivery.ts';
import { NAME, PULL } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { apiHost } from './support/review.ts';
import { orderHash, templateBody } from './support/qa-order.ts';
import { commitAll } from './support/test-command.ts';
import { hero, requests, tool, baseConfig } from './support/image-reports.ts';
import { roleResult } from '../../gate/test/support/world.ts';
import { jpeg, yes } from '../../router/test/support/pictures.ts';

async function fixture(
  t: TestContext,
  images: Record<string, string>,
  qa = false,
  options: { attachments?: boolean; assigned?: boolean } = {},
) {
  const { world, service, target, row, hostFor } = await setup(t, 'command', false, {
    files: tool(images),
    configText: JSON.stringify(
      baseConfig(options.attachments ?? true, options.assigned ?? true, qa),
    ),
  });
  const { base, work } = world;
  const client = hostFor([row]);
  const host = {
    ...client,
    github: () => ({
      run: (async (args, input, limit) => {
        if (args[3] === 'repos/' + NAME + '/pulls/7')
          return {
            exit: 0,
            stdout: Buffer.from(JSON.stringify({ title: 'V9.9 TITLE-MARK', body: templateBody })),
          };
        return client.github!(target.gh).run(args, input, limit);
      }) as typeof service.runner.run,
    }),
  };
  const last = () => JSON.parse(world.world.lines.at(-1)!);
  const advances = () => service.advances().map((x) => [x.variables.base, x.variables.head]);
  let checkCalls = 0;
  return {
    base,
    work,
    last,
    checkCalls: () => checkCalls,
    starts: () => readFileSync(join(world.world.root, 'starts'), 'utf8').trim().split('\n').length,
    change(data: Record<string, string>) {
      row.head = commitAll(work, tool(data));
    },
    async check(
      decision: string,
      reason = 'The heading is clipped at the right edge.',
      expectedExit?: number,
    ) {
      const answer =
        decision === 'malformed' ? '[]' : JSON.stringify([{ ...yes, decision, reason }]);
      const api = apiHost(world.world, () => answer);
      const exit = await run(
        [
          'image',
          'check',
          '--git',
          gitPath(),
          '--repository',
          work,
          '--base',
          base,
          '--from-tests',
        ],
        {
          ...api,
          transport: async (url, init) => {
            if (url.endsWith('/responses')) checkCalls++;
            return api.transport(url, init);
          },
        },
      );
      assert.equal(
        exit,
        expectedExit ?? (decision === 'yes' ? 0 : decision === 'malformed' ? 2 : 1),
        JSON.stringify(last()),
      );
      return {
        line: last(),
        project: join(placesOf(world.world.home).routerResults, last().job, 'project.json'),
        result: join(placesOf(world.world.home).routerResults, last().job, 'result.json'),
      };
    },
    async plan(
      body: string,
      opts: {
        diff?: string;
        state?: 'finished' | 'owner_needed' | 'blocked';
        request?: string;
      } = {},
    ) {
      const original = roleResult({ repository: NAME, pullRequest: PULL, base, head: base });
      await storeQa(
        target.repo,
        {
          ...original,
          state: opts.state ?? 'finished',
          binding: {
            ...original.binding,
            request: opts.request ?? orderHash,
            diff: opts.diff ?? sha256(body),
          },
        },
        body,
      );
    },
    async deliver(reason: string | null) {
      const exit = await deliverProject(host, { ...target, head: row.head });
      const result = last();
      assert.equal(result.reason ?? null, reason, JSON.stringify(result));
      assert.equal(exit, reason ? 1 : 0, JSON.stringify(result));
      assert.deepEqual(advances(), reason ? [] : [[base, row.head]]);
      if (!reason) assert.equal(result.outcome, 'merged');
      return result;
    },
    async invalid() {
      await assert.rejects(deliverProject(host, target), {
        code: 'image_report_invalid',
        message: /bad\.json/u,
      });
      assert.deepEqual(advances(), []);
    },
  };
}

test('D1, Major 5, Minor 8: one retry after no merges and deliver shows both attempts with first reason and who answered', async (t) => {
  const f = await fixture(t, requests());
  const firstStop = await f.deliver('image_check_required');
  assert.equal(firstStop.picture, hero.picture);
  assert.equal(firstStop.next, 'temrax image check --from-tests');

  // 1st attempt says no.
  await f.check('no', 'The heading is cut off on the right.');
  await f.deliver('image_check_required');

  // A malformed answer does not consume the allowed retry.
  await f.check('malformed');
  await f.deliver('image_check_required');

  // 2nd valid answer says yes -> allowed!
  const { project } = await f.check('yes', 'The full heading fits cleanly.');
  const original = readFileSync(project);
  writeFileSync(
    project,
    JSON.stringify({ schemaVersion: 1, name: 'a'.repeat(64), folder: 'b'.repeat(64) }),
  );
  await f.deliver('image_check_required');
  writeFileSync(project, original);

  const merged = await f.deliver(null);
  assert.equal(f.starts(), 1);
  // Deliver shows both attempts, with the first attempt's reason and model/tokens/cost (Major 5 & Minor 8).
  assert.equal(merged.imageChecks.attempts.length, 2);
  assert.equal(merged.imageChecks.attempts[0].passed, false);
  assert.equal(
    merged.imageChecks.attempts[0].decisions[0].reason,
    'The heading is cut off on the right.',
  );
  assert.equal(merged.imageChecks.attempts[0].answer.model, 'gpt-6.1-sol');
  assert.equal(merged.imageChecks.attempts[1].passed, true);
  assert.equal(merged.imageChecks.attempts[1].answer.model, 'gpt-6.1-sol');
  assert.deepEqual(merged.imageChecks.attempts[1].answer.usage, {
    inputTokens: 1000,
    outputTokens: 200,
  });
});

test('Major 5: two no answers stand with zero further model calls until a picture or claim changes', async (t) => {
  const f = await fixture(t, requests());
  await f.deliver('image_check_required');
  const first = await f.check('no', 'First defect.');
  await f.check('no', 'Still defective.');
  assert.equal(f.checkCalls(), 2);

  // Even deleting the first failed result.json cannot reset the 2-failure limit.
  unlinkSync(first.result);

  // A 3rd check on the identical batch must NOT call the model and must refuse.
  const third = await f.check('yes', 'Trying again', 1);
  assert.equal(f.checkCalls(), 2);
  assert.equal(third.line.reason, 'image_retries_exhausted');
  assert.equal(third.line.reused, true);
  assert.equal(third.line.attempts.length, 2);

  // Delivery stays blocked with an actionable next step.
  const blocked = await f.deliver('image_retries_exhausted');
  assert.match(blocked.next, /Change the picture or claim.*temrax verify run/u);

  // Changing the picture or claim unlocks a fresh check and merges.
  f.change(requests({}, jpeg));
  await f.deliver('image_check_required');
  await f.check('yes', 'Fixed in new capture.');
  assert.equal(f.checkCalls(), 3);
  await f.deliver(null);
});

test('D2: a change of bytes, expectation or capture invalidates the judgement', async (t) => {
  const f = await fixture(t, requests());
  await f.deliver('image_check_required');
  await f.check('yes');
  for (const changed of [
    requests({}, jpeg),
    requests({ expectation: 'The link is red' }),
    requests({ capture: 'Dark' }),
  ]) {
    f.change(changed);
    await f.deliver('image_check_required');
  }
});

test('D3: retrying a refused request cannot pass on the saved test digest', async (t) => {
  const f = await fixture(t, { ...requests(), 'bad.json': '[]' });
  await f.invalid();
  await f.invalid();
});

test('Major 3: next steps are actionable when image_demand_missing or image-checker is unconfigured', async (t) => {
  const f = await fixture(t, {}, true, { assigned: false });
  const { id, picture, expectation } = hero;
  await f.plan('finished\nIMAGE ' + JSON.stringify({ id, picture, expectation }));
  const missing = await f.deliver('image_demand_missing');
  assert.notEqual(missing.next, 'temrax image check --from-tests');
  assert.match(missing.next, /temrax agents apply --image on/u);

  const g = await fixture(t, {}, true, { assigned: true, attachments: true });
  await g.plan('finished\nIMAGE ' + JSON.stringify({ id, picture, expectation }));
  const missingConfigured = await g.deliver('image_demand_missing');
  assert.notEqual(missingConfigured.next, 'temrax image check --from-tests');
  assert.match(missingConfigured.next, /TEMRAX_IMAGE_REPORTS.*temrax verify run/u);
});

test('Q3–Q6 & Gap 7: only a finished effective counting QA plan binds; owner_needed, blocked and stale plans do not bind', async (t) => {
  const f = await fixture(t, {}, true);
  const { id, picture, expectation } = hero;
  const demand = 'finished\nIMAGE ' + JSON.stringify({ id, picture, expectation });

  // Gap 7: non-counting plans (owner_needed, blocked, stale request digest) must NOT bind
  // their IMAGE demand; delivery passes imageDelivery and reaches the gate's own QA reason.
  await f.plan(demand, { state: 'owner_needed' });
  const ownerNeeded = await f.deliver(null).catch(() => f.last());
  assert.equal(ownerNeeded.reason, undefined);
  assert.equal(ownerNeeded.decision?.reasons?.[0]?.code, 'result_owner_needed');

  const f2 = await fixture(t, {}, true);
  await f2.plan(demand, { state: 'blocked' });
  const blockedPlan = await f2.deliver(null).catch(() => f2.last());
  assert.equal(blockedPlan.reason, undefined);
  assert.equal(blockedPlan.decision?.reasons?.[0]?.code, 'result_blocked');

  const f3 = await fixture(t, {}, true);
  await f3.plan(demand, { request: 'a'.repeat(64) });
  const stalePlan = await f3.deliver(null).catch(() => f3.last());
  assert.equal(stalePlan.reason, undefined);
  assert.equal(stalePlan.decision?.reasons?.[0]?.code, 'record_stale');

  const f4 = await fixture(t, {}, true);
  await f4.plan('finished');
  await f4.plan(demand);
  await f4.deliver('image_demand_missing');
  f4.change(requests());
  await f4.deliver('image_check_required');
  await f4.check('yes');
  await f4.plan('finished\nIMAGE {}');
  await f4.deliver('image_demand_invalid');
  await f4.plan('finished', { diff: sha256(demand) });
  await f4.deliver('image_demand_unreadable');
  await f4.plan(demand);
  await f4.deliver(null);
});
