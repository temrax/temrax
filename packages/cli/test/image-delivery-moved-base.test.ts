// Image delivery when the default branch moves without test impact (`mergeBase !== pull.base`).
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Host } from '../src/host.ts';
import { run } from '../src/cli.ts';
import { deliverProject } from './support/deliver-command.ts';
import { storeQa } from '../src/qa.ts';
import { sha256 } from '../src/qa-order.ts';
import { roleResult } from '../../gate/test/support/world.ts';
import { setup } from './support/delivery.ts';
import { git, NAME, PULL } from './support/gate-world.ts';
import { baseConfig, hero, requests, tool } from './support/image-reports.ts';
import { orderHash, templateBody } from './support/qa-order.ts';
import { apiHost } from './support/review.ts';
import { gitPath, MODEL } from './support/world.ts';
import { yes } from '../../router/test/support/pictures.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

function withOrderHost(baseHost: Host, gh: string, onOrder?: () => void): Host {
  const inner = baseHost.github!(gh);
  return {
    ...baseHost,
    github: () => ({
      run: async (args, input, limit) => {
        if (args[3] === 'repos/' + NAME + '/pulls/7') {
          onOrder?.();
          return {
            exit: 0,
            stdout: Buffer.from(JSON.stringify({ title: 'V9.9 TITLE-MARK', body: templateBody })),
          };
        }
        return inner.run(args, input, limit);
      },
    }),
  };
}

async function writeFinishedPlan(
  repo: { readonly repository: string; readonly git: string },
  base: string,
  body: string,
) {
  const original = roleResult({ repository: NAME, pullRequest: PULL, base, head: base });
  await storeQa(
    repo,
    {
      ...original,
      state: 'finished',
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
      binding: { ...original.binding, request: orderHash, diff: sha256(body) },
    },
    body,
  );
}

test('Round 2 cure: moved main without test impact merges, runs --from-tests without --base, and enforces QA IMAGE demands', async (t) => {
  const { id, picture, expectation } = hero;
  const demand = 'finished\nIMAGE ' + JSON.stringify({ id, picture, expectation });

  // M1: Command stack, main moved metadata-only (no test impact), 0 image requests, 0 QA demands -> merges.
  const plain = await setup(t, 'command', false, {
    files: tool({}),
    configText: JSON.stringify(baseConfig(true, true, false)),
  });
  const plainMoved = plain.world.commitOn(plain.world.base, {}, 'Metadata-only move on main');
  git(plain.world.work, ['checkout', '--quiet', plain.row.branch]);
  plain.row.base = plainMoved;
  const plainExit = await deliverProject(plain.hostFor([plain.row]), {
    ...plain.target,
    head: plain.row.head,
  });
  const plainOut = JSON.parse(plain.world.world.lines.at(-1)!);
  assert.equal(plainExit, 0, JSON.stringify(plainOut));
  assert.equal(plainOut.outcome, 'merged');
  assert.equal(plain.service.advances().length, 1);

  // M2: Command stack, main moved metadata-only, active QA IMAGE demand bound to moved main + matching
  // test image request -> blocks image_check_required, accepts `temrax image check --from-tests`
  // directly against origin/main (no --base flag needed), then merges cleanly.
  const withQa = await setup(t, 'command', false, {
    files: tool(requests()),
    configText: JSON.stringify(baseConfig(true, true, true)),
  });
  const qaMoved = withQa.world.commitOn(withQa.world.base, {}, 'Metadata-only move on main');
  git(withQa.world.work, ['update-ref', 'refs/remotes/origin/main', qaMoved]);
  git(withQa.world.work, ['checkout', '--quiet', withQa.row.branch]);
  withQa.row.base = qaMoved;
  await writeFinishedPlan(withQa.target.repo, qaMoved, demand);
  let orderCalls = 0;
  const qaHost = withOrderHost(withQa.hostFor([withQa.row]), withQa.target.gh, () => {
    orderCalls++;
  });
  const blockedExit = await deliverProject(qaHost, { ...withQa.target, head: withQa.row.head });
  const blockedOut = JSON.parse(withQa.world.world.lines.at(-1)!);
  assert.equal(blockedExit, 1, JSON.stringify(blockedOut));
  assert.equal(blockedOut.reason, 'image_check_required');
  assert.equal(blockedOut.next, 'temrax image check --from-tests');
  assert.equal(withQa.service.advances().length, 0);

  // Follow the printed `next` instruction literally (uses origin/main = qaMoved, batch.base = mergeBase).
  const api = apiHost(withQa.world.world, () => JSON.stringify([yes]));
  const checkExit = await run(
    ['image', 'check', '--git', gitPath(), '--repository', withQa.world.work, '--from-tests'],
    api,
  );
  assert.equal(checkExit, 0, withQa.world.world.lines.at(-1));
  orderCalls = 0;
  const mergedExit = await deliverProject(qaHost, { ...withQa.target, head: withQa.row.head });
  const mergedOut = JSON.parse(withQa.world.world.lines.at(-1)!);
  assert.equal(mergedExit, 0, JSON.stringify(mergedOut));
  assert.equal(mergedOut.outcome, 'merged');
  assert.equal(orderCalls, 1, 'gateVerified reuses imageDelivery order snapshot without recheck');
  assert.equal(withQa.service.advances().length, 1);
  assert.equal(mergedOut.imageChecks?.claims?.length, 1);

  // M3: Command stack, main moved metadata-only, active QA IMAGE demand with 0 requests -> image_demand_missing.
  const missing = await setup(t, 'command', false, {
    files: tool({}),
    configText: JSON.stringify(baseConfig(true, true, true)),
  });
  const missingMoved = missing.world.commitOn(missing.world.base, {}, 'Metadata-only move on main');
  git(missing.world.work, ['checkout', '--quiet', missing.row.branch]);
  missing.row.base = missingMoved;
  await writeFinishedPlan(missing.target.repo, missingMoved, demand);
  const missingHost = withOrderHost(missing.hostFor([missing.row]), missing.target.gh);
  const missingExit = await deliverProject(missingHost, {
    ...missing.target,
    head: missing.row.head,
  });
  const missingOut = JSON.parse(missing.world.world.lines.at(-1)!);
  assert.equal(missingExit, 1, JSON.stringify(missingOut));
  assert.equal(missingOut.reason, 'image_demand_missing');
  assert.equal(missingOut.picture, picture);
  assert.equal(missing.service.advances().length, 0);

  // M4a: Harmless mid-deliver move of main between imageDelivery and gateVerified (0 QA demands,
  // 0 image requests) triggers gate.ts recheck with mergeBase and still merges cleanly.
  const harmlessMid = await setup(t, 'command', false, {
    files: tool({}),
    configText: JSON.stringify(baseConfig(true, true, false)),
  });
  const harmlessFirst = harmlessMid.world.commitOn(harmlessMid.world.base, {}, 'First move');
  const harmlessSecond = harmlessMid.world.commitOn(harmlessFirst, {}, 'Second harmless move');
  git(harmlessMid.world.work, ['checkout', '--quiet', harmlessMid.row.branch]);
  harmlessMid.row.base = harmlessFirst;
  let harmlessMoved = false;
  harmlessMid.onRead(() => {
    if (!harmlessMoved) {
      harmlessMoved = true;
      harmlessMid.row.base = harmlessSecond;
    }
  });
  const harmlessExit = await deliverProject(harmlessMid.hostFor([harmlessMid.row]), {
    ...harmlessMid.target,
    head: harmlessMid.row.head,
  });
  const harmlessOut = JSON.parse(harmlessMid.world.world.lines.at(-1)!);
  assert.equal(harmlessMoved, true);
  assert.equal(harmlessExit, 0, JSON.stringify(harmlessOut));
  assert.equal(harmlessOut.outcome, 'merged');
  assert.equal(harmlessMid.service.advances().length, 1);

  // M4b: Mid-deliver move of main between imageDelivery and gateVerified where a finished QA plan
  // bound to secondMove lands before gateVerified triggers gate.ts recheck (re-reading order for
  // the new base) and blocks image_demand_missing before judgeGate with zero merge decision stored.
  const midMove = await setup(t, 'command', false, {
    files: tool({}),
    configText: JSON.stringify(baseConfig(true, true, true)),
  });
  const firstMove = midMove.world.commitOn(midMove.world.base, {}, 'First metadata-only move');
  const secondMove = midMove.world.commitOn(firstMove, {}, 'Second metadata-only move');
  git(midMove.world.work, ['checkout', '--quiet', midMove.row.branch]);
  midMove.row.base = firstMove;
  let midOrderCalls = 0;
  let movedBetween = false;
  const midBaseHost = midMove.hostFor([midMove.row]);
  const midInner = midBaseHost.github!(midMove.target.gh);
  const midHost: Host = {
    ...midBaseHost,
    github: () => ({
      run: async (args, input, limit) => {
        if (args[3] === 'repos/' + NAME + '/pulls/7') {
          midOrderCalls++;
          return {
            exit: 0,
            stdout: Buffer.from(JSON.stringify({ title: 'V9.9 TITLE-MARK', body: templateBody })),
          };
        }
        if (midOrderCalls >= 1 && !movedBetween) {
          movedBetween = true;
          midMove.row.base = secondMove;
          await writeFinishedPlan(midMove.target.repo, secondMove, demand);
        }
        return midInner.run(args, input, limit);
      },
    }),
  };
  const midExit = await deliverProject(midHost, { ...midMove.target, head: midMove.row.head });
  const midOut = JSON.parse(midMove.world.world.lines.at(-1)!);
  assert.equal(movedBetween, true);
  assert.equal(midOrderCalls, 2, 'base move must re-read QA order on recheck');
  assert.equal(midExit, 1, JSON.stringify(midOut));
  assert.equal(midOut.outcome, 'blocked');
  assert.equal(midOut.reason, 'image_demand_missing');
  assert.equal(midOut.picture, picture);
  assert.equal(midOut.decision, undefined);
  assert.equal(midMove.service.advances().length, 0);

  // M5: Security on moved main — if moved main revokes OpenAI attachments while mergeBase still
  // had them enabled, `temrax image check --from-tests --base <movedMain>` still refuses
  // attachments_unreleased using the moved base config (0 transport calls).
  const revoked = await setup(t, 'command', false, {
    files: tool(requests()),
    configText: JSON.stringify(baseConfig(true, true, false)),
  });
  const revokedMoved = revoked.world.commitOn(
    revoked.world.base,
    { 'temrax.config.json': JSON.stringify(baseConfig(false, true, false)) },
    'Revoke OpenAI attachments on main',
  );
  git(revoked.world.work, ['checkout', '--quiet', revoked.row.branch]);
  const verifyExit = await run(
    [
      'verify',
      'run',
      '--git',
      gitPath(),
      '--repository',
      revoked.world.work,
      '--base',
      revoked.world.base,
    ],
    revoked.world.host,
  );
  assert.equal(verifyExit, 0, revoked.world.world.lines.at(-1));
  let revokedCalls = 0;
  const revokedApi = apiHost(revoked.world.world, () => JSON.stringify([yes]));
  const revokedExit = await run(
    [
      'image',
      'check',
      '--git',
      gitPath(),
      '--repository',
      revoked.world.work,
      '--base',
      revokedMoved,
      '--from-tests',
    ],
    {
      ...revokedApi,
      transport: async () => {
        revokedCalls++;
        throw new Error('unexpected transport call');
      },
    },
  );
  assert.equal(revokedExit, 3, revoked.world.world.lines.at(-1));
  assert.equal(JSON.parse(revoked.world.world.lines.at(-1)!).refusal, 'attachments_unreleased');
  assert.equal(revokedCalls, 0);
});
