import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { run } from '../../src/cli.ts';
import { deliverProject } from './deliver-command.ts';
import { placesOf } from '../../src/places.ts';
import { storeQa } from '../../src/qa.ts';
import { sha256 } from '../../src/qa-order.ts';
import { setup } from './delivery.ts';
import { NAME, PULL } from './gate-world.ts';
import { gitPath, MODEL } from './world.ts';
import { apiHost } from './review.ts';
import { orderHash, templateBody } from './qa-order.ts';
import { commitAll } from './test-command.ts';
import { tool, baseConfig } from './image-reports.ts';
import { roleResult } from '../../../gate/test/support/world.ts';
import { yes } from '../../../router/test/support/pictures.ts';

export async function fixture(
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
          profile: {
            ...original.profile,
            requested: 'claude-review',
            used: {
              id: 'claude-review',
              provider: 'anthropic',
              family: 'claude',
              model: MODEL,
              effort: 'high',
            },
          },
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
