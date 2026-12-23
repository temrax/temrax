import assert from 'node:assert/strict';
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { placesOf } from '../src/places.ts';
import { commandWorld, commitAll, FAILED } from './support/test-command.ts';
import {
  baseConfig,
  hero,
  plain,
  requests,
  tool,
  pngWithPadding,
} from './support/image-reports.ts';
import { gitPath } from './support/world.ts';
import { git } from './support/gate-world.ts';
import { apiHost } from './support/review.ts';
import { writing, jpeg, webp, yes } from '../../router/test/support/pictures.ts';

const both = {
  ...requests(),
  'other.json': JSON.stringify({ ...hero, id: 'other', picture: 'other.jpg' }),
  'other.jpg': jpeg.toString('base64'),
  'unused.webp': webp.toString('base64'),
};

function checker(world: ReturnType<typeof commandWorld>) {
  const calls: string[] = [];
  let reply = [yes, { ...yes, position: '2' }];
  const api = apiHost(world, () => JSON.stringify(reply));
  return {
    calls,
    set(rows: typeof reply) {
      reply = rows;
    },
    async check() {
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
          world.base,
        ],
        {
          ...api,
          transport: async (url, init) => {
            if (url.endsWith('/responses')) calls.push(String(init.body));
            return api.transport(url, init);
          },
        },
      );
      const line = JSON.parse(world.lines.at(-1)!);
      return { exit, line };
    },
  };
}

test('C1, V1, V2: only fresh requests are counted and verification needs no provider', async (t) => {
  const world = commandWorld(t, tool(both), plain);
  let calls = 0;
  const { exit, line } = await world.verify(
    {},
    {
      transport: async () => {
        calls++;
        throw Error();
      },
    },
  );
  assert.equal(exit, 0, JSON.stringify(line));
  assert.equal(line.outcome, 'passed');
  assert.match(line.green, /^[a-f0-9]{64}$/u);
  assert.equal(line.imageChecks, 2);
  assert.equal(calls, 0);
  commitAll(world.repository, tool({}));
  const second = await world.verify();
  assert.equal(second.line.imageChecks, 0, JSON.stringify(second.line));
  const folders = readFileSync(join(world.root, 'folders'), 'utf8').trim().split('\n');
  assert.equal(new Set(folders).size, 2);
  for (const folder of folders) assert.equal(existsSync(folder), false);
});

test('V3, V4: a bad report refuses the run and a valid image never repairs red tests', async (t) => {
  const world = commandWorld(t, tool({ ...both, 'bad.json': '{}' }), plain);
  const { exit, line } = await world.verify();
  assert.equal(exit, 3, JSON.stringify(line));
  assert.equal(line.refusal, 'image_report_invalid');
  assert.match(JSON.stringify(line), /bad\.json/u);
  assert.ok(!JSON.stringify(line).includes(world.root));
  assert.ok(!line.green);
  commitAll(world.repository, tool(requests(), FAILED));
  const red = await world.verify();
  assert.equal(red.exit, 1);
  assert.equal(red.line.green, null);
  assert.equal(red.line.reason, 'red_evidence');
  assert.equal(red.line.imageChecks, 1);
});

test('K1, K6: one dispatch retains exact requested bytes after cleanup and reuses the match', async (t) => {
  const world = commandWorld(t, tool(both), baseConfig());
  const result = await world.verify();
  assert.equal(result.exit, 0, JSON.stringify(result.line));
  const { calls, check } = checker(world);
  const answer = await check();
  assert.equal(answer.exit, 0, JSON.stringify(answer.line));
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.match(/input_image/gu)?.length, 2);
  for (const bytes of [writing, jpeg]) assert.ok(calls[0]!.includes(bytes.toString('base64')));
  assert.ok(!calls[0]!.includes(webp.toString('base64')));
  assert.equal((await check()).line.reused, true);
  assert.equal(calls.length, 1);
  const { routerResults } = placesOf(world.home);
  let job = answer.line.job;
  for (const file of ['project.json', 'job-record.json', 'result.json']) {
    const path = join(routerResults, job, file);
    if (file === 'result.json') writeFileSync(path, '{}');
    else unlinkSync(path);
    const replacement = await check();
    assert.equal(replacement.exit, 0);
    assert.notEqual(replacement.line.job, job);
    job = replacement.line.job;
  }
  assert.equal(calls.length, 4);
  assert.equal(git(world.repository, ['status', '--porcelain']), '');
  commitAll(world.repository, tool({ ...both, ...requests({ capture: 'Dark' }) }));
  assert.equal((await world.verify()).exit, 0);
  assert.equal((await check()).exit, 0);
  assert.equal(calls.length, 5);
});

test('K6: swapping the same two pictures at the same head needs a new judgement', async (t) => {
  const files = tool(both);
  files['tool.mjs'] += `
import {existsSync} from 'node:fs';
if (existsSync('../swap')) {
  writeFileSync(join(folder,'hero.png'),plan.images['other.jpg'],'base64');
  writeFileSync(join(folder,'other.jpg'),plan.images['hero.png'],'base64');
}
`;
  const world = commandWorld(t, files, baseConfig());
  const { calls, check } = checker(world);
  assert.equal((await world.verify()).exit, 0);
  const first = await check();
  assert.equal(first.exit, 0);
  assert.equal((await check()).line.reused, true);
  writeFileSync(join(world.root, 'swap'), '');
  assert.equal((await world.verify()).exit, 0);
  const second = await check();
  assert.equal(second.exit, 0);
  assert.notEqual(second.line.job, first.line.job);
  assert.equal(calls.length, 2);
  for (const [body, a, b] of [
    [calls[0]!, writing, jpeg],
    [calls[1]!, jpeg, writing],
  ] as const) {
    const start = body.indexOf(a.toString('base64'));
    assert.ok(start >= 0 && body.indexOf(b.toString('base64')) > start);
  }
  // Test Gap 1: verify each claim in the prompt binds to its picture index, not just byte order.
  const firstPrompt = JSON.parse(calls[0]!).input[0].content[0].text as string;
  const secondPrompt = JSON.parse(calls[1]!).input[0].content[0].text as string;
  const claimsOf = (prompt: string) =>
    JSON.parse(prompt.split('\n').at(-1)!) as { position: string; claim: string }[];
  const firstClaims = claimsOf(firstPrompt).map((entry) => JSON.parse(entry.claim));
  const secondClaims = claimsOf(secondPrompt).map((entry) => JSON.parse(entry.claim));
  assert.deepEqual(
    firstClaims.map((entry) => entry.picture),
    [1, 2],
  );
  assert.deepEqual(
    secondClaims.map((entry) => entry.picture),
    [1, 2],
  );
  // Claims map hero -> position 1 and other -> position 2; swapping bytes swaps which bytes sit at 1 and 2.
  assert.deepEqual(
    first.line.claims.map((c: { id: string; position: string }) => [c.id, c.position]),
    [
      ['hero', '1'],
      ['other', '2'],
    ],
  );
  assert.deepEqual(
    second.line.claims.map((c: { id: string; position: string }) => [c.id, c.position]),
    [
      ['hero', '1'],
      ['other', '2'],
    ],
  );
});

test('Major 2 & Gap 9 & Minor 12: wiped images folder passes, bad report invalidates prior batch at same commit, gone commits are pruned', async (t) => {
  const files = tool(requests());
  files['tool.mjs'] += `
import {existsSync, rmSync} from 'node:fs';
if (existsSync('../wipe')) rmSync(folder, { recursive: true, force: true });
if (existsSync('../corrupt')) writeFileSync(join(folder, 'bad.json'), '{}');
`;
  const world = commandWorld(t, files, baseConfig());
  const { check } = checker(world);
  // 1. Valid batch saved at commit C.
  const first = await world.verify();
  assert.equal(first.exit, 0, JSON.stringify(first.line));
  assert.equal(first.line.imageChecks, 1);
  // Plant a gone commit snapshot and orphaned receipt beside the real one (Minor 12).
  const stateDir = join(placesOf(world.home).state, 'verify', 'images');
  const [repoBucket] = readdirSync(stateDir);
  const bucket = join(stateDir, repoBucket!);
  const goneCommit = '0'.repeat(40);
  const orphanDigest = 'f'.repeat(64);
  writeFileSync(join(bucket, `${goneCommit}.json`), JSON.stringify({ value: null, hash: '' }));
  writeFileSync(join(bucket, `${orphanDigest}.answer`), JSON.stringify({ attempts: [] }));
  // 2. Gap 9: a bad report at the SAME commit invalidates the saved batch.
  writeFileSync(join(world.root, 'corrupt'), '');
  const bad = await world.verify();
  assert.equal(bad.exit, 3);
  assert.equal(bad.line.refusal, 'image_report_invalid');
  const afterBad = await check();
  assert.equal(afterBad.exit, 3);
  assert.equal(afterBad.line.refusal, 'image_batch_missing');
  unlinkSync(join(world.root, 'corrupt'));
  // 3. Major 2 & Minor 12: wiping {reports}/images succeeds with 0 requests and prunes gone commits.
  writeFileSync(join(world.root, 'wipe'), '');
  const wiped = await world.verify();
  assert.equal(wiped.exit, 0, JSON.stringify(wiped.line));
  assert.equal(wiped.line.imageChecks, 0);
  assert.equal(existsSync(join(bucket, `${goneCommit}.json`)), false);
  assert.equal(existsSync(join(bucket, `${orphanDigest}.answer`)), false);
  assert.equal(realpathSync.native(world.repository) !== '', true);
});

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
    assert.equal(calls.length, 0);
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
