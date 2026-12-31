// Base-binding, tall-picture reuse warnings, deduplication, and distinct-picture limits for --from-tests.
import assert from 'node:assert/strict';
import test from 'node:test';
import { crc32, deflateSync } from 'node:zlib';
import { run } from '../src/cli.ts';
import { commandWorld, commitAll } from './support/test-command.ts';
import {
  baseConfig,
  checker,
  hero,
  pngWithPadding,
  requests,
  tool,
} from './support/image-reports.ts';
import { gitPath } from './support/world.ts';
import { apiHost } from './support/review.ts';
import { writing, yes } from '../../router/test/support/pictures.ts';

for (const [assigned, attachments, code] of [
  [false, true, 'role_unassigned'],
  [true, false, 'attachments_unreleased'],
] as const)
  test('K2, K3: the candidate cannot replace ' + code, async (t) => {
    const world = commandWorld(t, tool(requests()), baseConfig(attachments, assigned), {
      'temrax.config.json': JSON.stringify(baseConfig()),
    });
    const verified = await world.verify();
    assert.equal(verified.exit, 0, JSON.stringify(verified.line));
    const { calls, check } = checker(world);
    const result = await check();
    assert.equal(result.exit, 3);
    assert.equal(result.line.refusal, code);
    // A test asked for this check, so it is part of the delivery.
    assert.doesNotMatch(String(result.line.message), /Nothing here requires/u);
    assert.equal(calls.length, 0);
  });

test('trial QA B4: --from-tests with a different --base (same HEAD or new HEAD) refuses image_batch_missing before dispatch', async (t) => {
  const world = commandWorld(t, tool(requests()), baseConfig());
  assert.equal((await world.verify()).exit, 0);
  // Same HEAD with a different trusted --base (snapshot exists for HEAD, but batch.base !== commits.base).
  let calls = 0;
  const api = apiHost(world, () => JSON.stringify([yes]));
  const checkWithBase = async (base: string) => {
    const exit = await run(
      [
        'image',
        'check',
        '--from-tests',
        '--git',
        gitPath(),
        '--repository',
        world.repository,
        '--base',
        base,
      ],
      {
        ...api,
        transport: async () => {
          calls++;
          throw new Error('unexpected');
        },
      },
    );
    return [exit, JSON.parse(world.lines.at(-1)!).refusal, calls] as const;
  };
  assert.deepEqual(await checkWithBase(world.head), [3, 'image_batch_missing', 0]);
  // New HEAD after verification also has no snapshot and refuses image_batch_missing.
  const otherBase = commitAll(world.repository, { 'other.txt': 'other\n' });
  assert.deepEqual(await checkWithBase(otherBase), [3, 'image_batch_missing', 0]);
});

test('independent reading cure F2: --from-tests reuse preserves tall_picture warnings on passed and exhausted results', async (t) => {
  const pngChunk = (type: string, data: Buffer) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, 'latin1');
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, tail]);
  };
  const makeSizedPng = (height: number) => {
    const width = 4;
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;
    return Buffer.concat([
      Buffer.from('89504e470d0a1a0a', 'hex'),
      pngChunk('IHDR', ihdr),
      pngChunk('IDAT', deflateSync(Buffer.alloc(height * (1 + width * 3)))),
      pngChunk('IEND', Buffer.alloc(0)),
    ]);
  };

  // Passed reuse: 4x2049 emits tall_picture both on first dispatch and on reused pass (1 call total).
  const tallPassWorld = commandWorld(
    t,
    tool({
      'hero.json': JSON.stringify(hero),
      [hero.picture]: makeSizedPng(2049).toString('base64'),
    }),
    baseConfig(),
  );
  assert.equal((await tallPassWorld.verify()).exit, 0);
  const passCheck = checker(tallPassWorld);
  passCheck.set([yes]);
  const firstPass = await passCheck.check();
  assert.equal(firstPass.exit, 0);
  assert.equal(firstPass.line.warnings.length, 1);
  assert.equal(firstPass.line.warnings[0].code, 'tall_picture');
  assert.equal(firstPass.line.warnings[0].height, 2049);
  const reusedPass = await passCheck.check();
  assert.equal(reusedPass.exit, 0);
  assert.equal(reusedPass.line.reused, true);
  assert.equal(passCheck.calls.length, 1);
  assert.deepEqual(reusedPass.line.warnings, firstPass.line.warnings);

  // Exhausted reuse: 4x2049 also emits tall_picture after 2 no decisions on reused exhausted stop.
  const tallFailWorld = commandWorld(
    t,
    tool({
      'hero.json': JSON.stringify(hero),
      [hero.picture]: makeSizedPng(2049).toString('base64'),
    }),
    baseConfig(),
  );
  assert.equal((await tallFailWorld.verify()).exit, 0);
  const failCheck = checker(tallFailWorld);
  failCheck.set([{ ...yes, decision: 'no', reason: 'Clipped' }]);
  assert.equal((await failCheck.check()).exit, 1);
  assert.equal((await failCheck.check()).exit, 1);
  const exhausted = await failCheck.check();
  assert.equal(exhausted.exit, 1);
  assert.equal(exhausted.line.reused, true);
  assert.equal(exhausted.line.reason, 'image_retries_exhausted');
  assert.equal(failCheck.calls.length, 2);
  assert.equal(exhausted.line.warnings.length, 1);
  assert.equal(exhausted.line.warnings[0].code, 'tall_picture');
  assert.equal(exhausted.line.warnings[0].height, 2049);

  // Control: 4x2048 stays silent on both first dispatch and reuse.
  const exactWorld = commandWorld(
    t,
    tool({
      'hero.json': JSON.stringify(hero),
      [hero.picture]: makeSizedPng(2048).toString('base64'),
    }),
    baseConfig(),
  );
  assert.equal((await exactWorld.verify()).exit, 0);
  const exactCheck = checker(exactWorld);
  exactCheck.set([yes]);
  const exactFirst = await exactCheck.check();
  const exactSecond = await exactCheck.check();
  assert.deepEqual(exactFirst.line.warnings, []);
  assert.deepEqual(exactSecond.line.warnings, []);
  assert.equal(exactCheck.calls.length, 1);
});

test('K5, K7: distinct claims on identical bytes retain their positions across IDs', async (t) => {
  const images = {
    ...requests(),
    'alias.png': writing.toString('base64'),
    'b.json': JSON.stringify({ ...hero, id: 'b', picture: 'alias.png' }),
    'c.json': JSON.stringify({ ...hero, id: 'c', capture: 'Dark' }),
  };
  const world = commandWorld(t, tool(images), baseConfig());
  const verified = await world.verify();
  assert.equal(verified.exit, 0, JSON.stringify(verified.line));
  const { calls, check, set } = checker(world);
  set([yes]);
  const malformed = await check();
  assert.equal(malformed.exit, 2);
  assert.equal(malformed.line.decisions, undefined);
  set([yes, { ...yes, position: '2' }]);
  const result = await check();
  assert.equal(result.exit, 0, JSON.stringify(result.line));
  assert.equal(calls[1]!.match(/input_image/gu)?.length, 1);
  assert.deepEqual(
    result.line.claims.map((c: typeof hero & { position: string }) => [c.id, c.position]),
    [
      ['b', '1'],
      ['c', '2'],
      ['hero', '1'],
    ],
  );
});

test('K4: the count limit applies to distinct bytes, before dispatch', async (t) => {
  const images: Record<string, string> = {};
  for (let i = 0; i < 9; i++) {
    const picture = i + '.png';
    images[picture] = pngWithPadding(12 + (i % 8)).toString('base64');
    images[i + '.json'] = JSON.stringify({ ...hero, id: 'case' + i, picture });
  }
  const world = commandWorld(t, tool(images), baseConfig());
  const result = await world.verify();
  assert.equal(result.line.imageChecks, 9, JSON.stringify(result.line));
  const { calls, check, set } = checker(world);
  set(Array.from({ length: 8 }, (_, i) => ({ ...yes, position: String(i + 1) })));
  const checked = await check();
  assert.equal(checked.exit, 0, JSON.stringify(checked.line));
  assert.equal(calls[0]!.match(/input_image/gu)?.length, 8);
  commitAll(world.repository, tool({ ...images, '8.png': pngWithPadding(20).toString('base64') }));
  assert.equal((await world.verify()).line.refusal, 'image_report_invalid');
  assert.equal((await check()).line.refusal, 'image_batch_missing');
  assert.equal(calls.length, 1);
});
