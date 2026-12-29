import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import type { DeliveryProof } from '@temrax/schema/governance';
import * as governance from '@temrax/schema/governance';
import * as verify from '../src/index.ts';
import { toyRepository, type ToyRepository } from './support/world.ts';
import { countGitStarts, subcommands } from './support/git-starts.ts';

const ref = 'refs/temrax/proofs';
function example(n: number): DeliveryProof {
  return {
    schemaVersion: 1,
    kind: 'delivery-proof',
    subject: { base: '1'.repeat(40), head: '2'.repeat(40), tree: '3'.repeat(40) },
    verify: n.toString(16).padStart(64, '0'),
    criteria: [],
    none: null,
    unreadable: 0,
    review: null,
  };
}

test('a configured ref remains usable, and a repeated proof leaves the local tip unchanged', async (t) => {
  const repo = toyRepository(t, {});
  const main = repo.run('rev-parse', 'HEAD');
  const head = repo.commit({}, 'Criterion printer open: needs a real printer');
  const { criteria } = await verify.readCriteria(repo, main, head);
  assert.deepEqual(criteria, [
    {
      id: 'printer',
      state: 'open',
      in: null,
      text: null,
      expected: null,
      named: 'before',
      changed: null,
      reason: 'needs a real printer',
    },
  ]);
  const proof = {
    ...example(1),
    criteria: [
      { ...criteria[0]!, state: 'open' as const, by: null, reason: 'needs a real printer' },
    ],
  };
  assert.equal(verify.deliveryProofRef, ref);
  for (const clash of [ref, ref + '/owned', 'refs/temrax']) {
    await assert.rejects(verify.writeDeliveryProof(repo, proof, [clash]), verify.VerifyRefusal);
    assert.equal(repo.run('for-each-ref', ref), '');
  }
  await assert.rejects(verify.writeDeliveryProof(repo, { ...proof, unreadable: -1 }, []));
  assert.equal(repo.run('for-each-ref', ref), '');
  await verify.writeDeliveryProof(repo, proof, [ref + '-other']);
  const first = repo.run('rev-parse', ref);
  const text = verify.canonicalJson(proof);
  const digest = createHash('sha256').update(text).digest('hex');
  assert.deepEqual(governance.parseDeliveryProof(repo.run('show', ref + ':' + digest)), proof);
  await verify.writeDeliveryProof(repo, proof, []);
  assert.equal(repo.run('rev-parse', ref), first);
});

function fill(repo: ToyRepository, n: number) {
  const message = 'temrax delivery-proof';
  const entries = Array.from({ length: n }, (_, i) => {
    const text = verify.canonicalJson(example(i + 1));
    const digest = createHash('sha256').update(text).digest('hex');
    return 'M 100644 inline ' + digest + '\ndata ' + Buffer.byteLength(text) + '\n' + text + '\n';
  });
  repo.feed(
    'commit ' +
      ref +
      '\ncommitter Example <toy@example.invalid> 1700000000 +0000\ndata ' +
      message.length +
      '\n' +
      message +
      '\n' +
      entries.join('') +
      '\ndone\n',
    'fast-import',
    '--quiet',
  );
}

test('writing a proof reads no old record and starts the same Git operations beside 10 or 900', async (t) => {
  const measure = async (count: number) => {
    const repo = toyRepository(t, {});
    fill(repo, count);
    const { starts } = await countGitStarts(repo.git, () =>
      verify.writeDeliveryProof(repo, example(1000), []),
    );
    assert.equal(repo.run('ls-tree', '--name-only', ref).split('\n').length, count + 1);
    assert.ok(starts.length > 0);
    assert.ok(!starts.some((s) => s.args[0] === 'cat-file' && s.args.includes('--batch')));
    return subcommands(starts);
  };
  assert.deepEqual(await measure(900), await measure(10));
});
