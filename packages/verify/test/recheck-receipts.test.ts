// The recheck reads the green run's receipts as completely as reuse does (REQ-VERIFY-009, claim 8
// at the journal and the evidence store): execution records, reports, a torn journal, and a reused
// result with its original and the run's reuse list. Fixtures are invented.
import assert from 'node:assert/strict';
import { appendFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { StackAdapter } from '@temrax/core/evidence';
import {
  canonicalText,
  loadJournal,
  readGreenRecord,
  recheck,
  type RecheckInput,
} from '../src/index.ts';
import { inventoryAnswer, newRun, passing, verificationWorld } from './support/verification.ts';

const adapter = new Proxy({} as StackAdapter, {
  get: () => () => Promise.reject(new Error('no move: the adapter is not asked')),
});
const grant = { adapter: 'toy-stack', version: 1, evidence: 'f'.repeat(64) };

async function green(context: TestContext, reuse = false) {
  const world = await verificationWorld(context);
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  const records = {
    basePlan: world.world.plan,
    contract: world.world.contract,
    approvals: world.world.store,
  };
  const extra = reuse ? { reuse: { grant, resume: null }, records } : {};
  const first = await world.verify(answer, approval.digest, passing(), undefined, newRun(), extra);
  assert.equal(first.result.verdict, 'passed');
  const run = newRun();
  const verification = reuse
    ? await world.verify(answer, approval.digest, passing(), undefined, run, extra)
    : first;
  assert.equal(verification.result.verdict, 'passed');
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  const record = (await readGreenRecord(world.store, verification.green!))!;
  const input: RecheckInput = {
    repository: { repository: world.world.toy.repository, git: world.world.toy.git },
    store: world.world.store,
    evidence: world.store,
    journal: world.journalRoot,
    green: verification.green!,
    candidate: world.world.head,
    base: world.world.base,
    adapter,
  };
  /** Removes an evidence entry from the local store (as a damaged or lost store would). */
  const lose = (digest: string) =>
    rmSync(join(world.storeFolder, digest.slice(0, 2), digest), { force: true });
  return { world, record, input, lose, verification };
}

test('a lost execution record or report breaks the receipt; the twin holds', async (t) => {
  const { world, record, input, lose } = await green(t);
  assert.equal((await recheck(input)).outcome, 'holds');
  const journal = loadJournal(world.journalRoot, record.run);
  const ends = journal.dispatches.flatMap((entry) =>
    entry.terminal?.entry === 'end' ? [entry.terminal] : [],
  );
  assert.equal(ends.length, record.steps.length);
  const test = ends.find((entry) => {
    const step = record.steps.find((item) => item.record === entry.record);
    return (
      step !== undefined &&
      world.world.plan.steps.some((body) => body.id === step.step && body.class === 'test')
    );
  })!;
  lose(test.execution);
  const lost = await recheck(input);
  assert.equal(lost.outcome === 'stale' && lost.reason, 'receipt_broken');
  // A record the journal names is missing: the journal folder is not read exactly, nothing is known.
  assert.equal(lost.outcome === 'stale' && lost.detail.length, record.steps.length);
});

test('a lost report breaks the receipt of a test step', async (t) => {
  const { world, input, lose } = await green(t);
  const { createHash } = await import('node:crypto');
  const report = createHash('sha256')
    .update(Buffer.from(JSON.stringify({ passed: 3, failed: 0, skipped: 0 }), 'utf8'))
    .digest('hex');
  assert.equal((await recheck(input)).outcome, 'holds');
  lose(report);
  const lost = await recheck(input);
  assert.equal(lost.outcome === 'stale' && lost.reason, 'receipt_broken');
  // Both test steps wrote the same report bytes.
  assert.equal(lost.outcome === 'stale' && lost.detail.length, 2);
  assert.ok(world.witnessed.length > 0);
});

test('a torn last line of the green run journal breaks every receipt', async (t) => {
  const { record, input, world } = await green(t);
  appendFileSync(join(world.journalRoot, record.run, 'journal'), '{"entry":"start"');
  const torn = await recheck(input);
  assert.equal(torn.outcome === 'stale' && torn.reason, 'receipt_broken');
  assert.equal(torn.outcome === 'stale' && torn.detail.length, record.steps.length);
});

test('a reused result holds with its original and the reuse list, and breaks without them', async (t) => {
  const { record, input, world } = await green(t, true);
  const holds = await recheck(input);
  assert.equal(holds.outcome, 'holds');
  const reused = [];
  for (const entry of record.steps) {
    const bytes = await world.store.get(entry.record);
    if (Buffer.from(bytes!).toString('utf8').includes('"origin":"reused"')) reused.push(entry.step);
  }
  assert.ok(reused.length > 0, 'the green run took results over');
  // An approved run can reuse these results. A full selection must run every step itself.
  const relabeled = { ...record, approval: record.scaffold };
  const digest = await world.store.put(Buffer.from(canonicalText(relabeled)));
  const full = await recheck({ ...input, green: digest });
  assert.equal(full.outcome === 'stale' && full.reason, 'receipt_broken');
  assert.deepEqual(
    full.outcome === 'stale' && full.detail,
    record.steps.map(({ step }) => step).sort(),
  );
  rmSync(join(world.journalRoot, record.run, 'reused'));
  const without = await recheck(input);
  assert.equal(without.outcome === 'stale' && without.reason, 'receipt_broken');
  assert.deepEqual(without.outcome === 'stale' && without.detail, [...reused].sort());
});

test('a journal whose sequences are not its dispatches breaks every receipt', async (t) => {
  const { record, input, world } = await green(t);
  const file = join(world.journalRoot, record.run, 'journal');
  const { readFileSync, writeFileSync } = await import('node:fs');
  const lines = readFileSync(file, 'utf8')
    .split('\n')
    .slice(0, -1)
    .map((line) => JSON.parse(line));
  // Swap the first two dispatches with their terminal entries and number them again in order:
  // a canonical journal the reader accepts, whose sequences no longer match the dispatches.
  const [header, ...entries] = lines;
  const pairs: unknown[][] = [];
  for (const entry of entries) {
    if (entry.entry === 'start') pairs.push([entry]);
    else pairs.at(-1)!.push(entry);
  }
  assert.ok(pairs.length >= 2);
  [pairs[0], pairs[1]] = [pairs[1]!, pairs[0]!];
  const renumbered = pairs.flatMap((pair, index) =>
    pair.map((entry) => ({ ...(entry as object), sequence: index + 1 })),
  );
  const canonical = (value: Record<string, unknown>) =>
    JSON.stringify(Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))));
  writeFileSync(file, [header, ...renumbered].map((entry) => canonical(entry) + '\n').join(''));
  assert.doesNotThrow(() => loadJournal(world.journalRoot, record.run));
  const swapped = await recheck(input);
  assert.equal(swapped.outcome === 'stale' && swapped.reason, 'receipt_broken');
  assert.equal(swapped.outcome === 'stale' && swapped.detail.length, record.steps.length);
});

test('a result whose ignored caches moved during its command holds for its own run, never as an original', async (t) => {
  const { ends, toyReport } = await import('./support/execution.ts');
  const { completeReceipt, indexJournals, recordedCompletion } = await import('../src/reuse.ts');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const world = await verificationWorld(t);
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  // The alpha command writes an ignored cache file, as a test runner's first run does.
  const caching = ends(0, toyReport({ passed: 3, failed: 0 }), (checkout) => {
    mkdirSync(join(checkout, 'toy-build-output'), { recursive: true });
    writeFileSync(join(checkout, 'toy-build-output', 'cache.txt'), 'cache');
  });
  const verification = await world.verify(answer, approval.digest, {
    ...passing(),
    alpha: caching,
  });
  assert.equal(verification.result.verdict, 'passed');
  const input: RecheckInput = {
    repository: { repository: world.world.toy.repository, git: world.world.toy.git },
    store: world.world.store,
    evidence: world.store,
    journal: world.journalRoot,
    green: verification.green!,
    candidate: world.world.head,
    base: world.world.base,
    adapter,
  };
  assert.equal((await recheck(input)).outcome, 'holds');
  // The same end is a recorded completion, but no complete receipt another run could take over.
  const index = (await indexJournals(world.journalRoot, '', world.store, world.world.store))!;
  const alpha = index.find((entry) => entry.step?.members.includes('toy/test/alpha.test.ts'))!;
  assert.equal(await recordedCompletion(alpha, alpha.step!, world.store), true);
  assert.equal(await completeReceipt(alpha, alpha.step!, world.store), false);
});
