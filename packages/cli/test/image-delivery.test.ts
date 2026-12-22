import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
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

async function fixture(t: TestContext, images: Record<string, string>, qa = false) {
  const { world, service, target, row, hostFor } = await setup(t, 'command', false, 'main', {
    files: tool(images),
    configText: JSON.stringify(baseConfig(true, true, qa)),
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
  return {
    starts: () => readFileSync(join(world.world.root, 'starts'), 'utf8').trim().split('\n').length,
    change(data: Record<string, string>) {
      row.head = commitAll(work, tool(data));
    },
    async check(decision: string) {
      const answer = decision === 'malformed' ? '[]' : JSON.stringify([{ ...yes, decision }]);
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
        apiHost(world.world, () => answer),
      );
      assert.equal(
        exit,
        decision === 'yes' ? 0 : decision === 'malformed' ? 2 : 1,
        JSON.stringify(last()),
      );
      return join(placesOf(world.world.home).routerResults, last().job, 'project.json');
    },
    async plan(body: string, diff = sha256(body)) {
      const original = roleResult({ repository: NAME, pullRequest: PULL, base, head: base });
      await storeQa(
        target.repo,
        { ...original, binding: { ...original.binding, request: orderHash, diff } },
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
      if (reason === 'image_check_required') {
        assert.equal(result.picture, hero.picture);
        assert.equal(result.next, 'temrax image check --from-tests');
      }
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

test('D1: delivery reuses green tests but requires a complete yes before the one advance', async (t) => {
  const f = await fixture(t, requests());
  await f.deliver('image_check_required');
  for (const answer of ['no', 'cannot_be_seen', 'malformed']) {
    await f.check(answer);
    await f.deliver('image_check_required');
  }
  const project = await f.check('yes');
  const original = readFileSync(project);
  writeFileSync(
    project,
    JSON.stringify({ schemaVersion: 1, name: 'a'.repeat(64), folder: 'b'.repeat(64) }),
  );
  await f.deliver('image_check_required');
  writeFileSync(project, original);
  await f.deliver(null);
  assert.equal(f.starts(), 1);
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

test('Q3–Q6: the latest counting plan binds even without requests and must match its stored body', async (t) => {
  const f = await fixture(t, {}, true);
  const { id, picture, expectation } = hero;
  const demand = 'finished\nIMAGE ' + JSON.stringify({ id, picture, expectation });
  await f.plan('finished');
  await f.plan(demand);
  await f.deliver('image_demand_missing');
  f.change(requests());
  await f.deliver('image_check_required');
  await f.check('yes');
  await f.plan('finished\nIMAGE {}');
  await f.deliver('image_demand_invalid');
  await f.plan('finished', sha256(demand));
  await f.deliver('image_demand_unreadable');
  await f.plan(demand);
  await f.deliver(null);
});
