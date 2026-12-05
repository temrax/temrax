// Claim 8 at the records the recheck reads back from the evidence store: a stored green record, a
// step record and a dispatch record of an unknown version is refused at the recheck (the green
// record as `invalid_plan`, the receipts as `receipt_broken` for every step, since nothing the
// journal names is then known), beside the twin of each that holds. The readers' own version cases
// are in `schema/test/verify.test.ts`; this file shows them at the recheck. Fixtures are invented.
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import type { StackAdapter } from '@temrax/core/evidence';
import { parseVerifyRecord, VerifyRecordRefusal } from '@temrax/schema/verify';
import { canonicalText, readGreenRecord, recheck, type RecheckInput } from '../src/index.ts';
import { inventoryAnswer, passing, verificationWorld } from './support/verification.ts';

// No move of the base: the recheck never asks the adapter.
const adapter = new Proxy({} as StackAdapter, {
  get: () => () => Promise.reject(new Error('no move: the adapter is not asked')),
});

const VERSION = '"schemaVersion":1';
const asVersion = (text: string, version: string) => {
  assert.equal(text.split(VERSION).length, 2, 'one version token in a canonical record');
  return text.replace(VERSION, `"schemaVersion":${version}`);
};
// Versions other than 1 as tokens, written into the stored bytes as text.
const UNKNOWN: [string, string, string][] = [
  ['version 2', '2', 'unsupported_version'],
  ['version 1000', '1000', 'unsupported_version'],
  ['version 0', '0', 'invalid_document'],
  ['a fractional version', '1.5', 'invalid_document'],
  ['a version token 1e400', '1e400', 'unsupported_version'],
  ['a string version', '"1"', 'invalid_document'],
  ['a null version', 'null', 'invalid_document'],
];

async function greenWorld(context: TestContext) {
  const world = await verificationWorld(context);
  const answer = inventoryAnswer(world.world.plan);
  const approval = await world.approveCounted(answer);
  const verification = await world.verify(answer, approval.digest, passing());
  assert.equal(verification.result.verdict, 'passed');
  const green = verification.green!;
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  const input = (overrides: Partial<RecheckInput> = {}): RecheckInput => ({
    repository: { repository: world.world.toy.repository, git: world.world.toy.git },
    store: world.world.store,
    evidence: world.store,
    journal: world.journalRoot,
    green,
    candidate: world.world.head,
    base: world.world.base,
    adapter,
    ...overrides,
  });
  const text = async (digest: string) => Buffer.from((await world.store.get(digest))!).toString();
  const put = (stored: string) => world.store.put(Buffer.from(stored, 'utf8'));
  return { world, green, input, text, put };
}

test('claim 8 at the stored green record: an unknown version is refused at the recheck, the version 1 twin holds', async (t) => {
  const { world, green, input, text, put } = await greenWorld(t);
  assert.equal((await recheck(input())).outcome, 'holds');
  const original = await text(green);
  for (const [name, version, code] of UNKNOWN) {
    const changed = asVersion(original, version);
    // The reader itself names the version; the recheck refuses at the store read.
    assert.throws(
      () => parseVerifyRecord(changed, 'green-record'),
      (error) => error instanceof VerifyRecordRefusal && error.code === code,
      name,
    );
    const digest = await put(changed);
    await assert.rejects(recheck(input({ green: digest })), { code: 'invalid_plan' }, name);
    await assert.rejects(readGreenRecord(world.store, digest), { code: 'invalid_plan' }, name);
  }
  // The twin: the same bytes with version 1 are a green record that holds.
  assert.equal(parseVerifyRecord(original, 'green-record').schemaVersion, 1);
  assert.equal((await recheck(input({ green: await put(original) }))).outcome, 'holds');
});

/** Replaces every mention of `from` in the green run's journal by `to`. */
const renameInJournal = (
  world: Awaited<ReturnType<typeof greenWorld>>['world'],
  run: string,
  from: string,
  to: string,
) => {
  const file = join(world.journalRoot, run, 'journal');
  const before = readFileSync(file, 'utf8');
  assert.ok(before.includes(from));
  writeFileSync(file, before.replaceAll(from, to));
};

test('claim 8 at a stored step record: an unknown version breaks the receipt of every step; the twin holds', async (t) => {
  const { world, green, input, text, put } = await greenWorld(t);
  const record = (await readGreenRecord(world.store, green))!;
  const [first] = record.steps;
  const original = await text(first!.record);
  const body = parseVerifyRecord(original, 'step-record');
  assert.equal(body.schemaVersion, 1);
  for (const [name, version, code] of UNKNOWN) {
    const changed = asVersion(original, version);
    assert.throws(
      () => parseVerifyRecord(changed, 'step-record'),
      (error) => error instanceof VerifyRecordRefusal && error.code === code,
      name,
    );
    // The record under its own digest, named by the journal's end entry and by the green record.
    const digest = await put(changed);
    const file = join(world.journalRoot, record.run, 'journal');
    const journal = readFileSync(file, 'utf8');
    renameInJournal(world, record.run, first!.record, digest);
    const named = await put(
      canonicalText({
        ...record,
        steps: record.steps.map((entry) =>
          entry.step === first!.step ? { ...entry, record: digest } : entry,
        ),
      }),
    );
    const refused = await recheck(input({ green: named }));
    assert.equal(refused.outcome === 'stale' && refused.reason, 'receipt_broken', name);
    assert.equal(refused.outcome === 'stale' && refused.detail.length, record.steps.length, name);
    writeFileSync(file, journal);
  }
  // The twin: the journal and the green record as the run wrote them hold.
  assert.equal((await recheck(input())).outcome, 'holds');
});

test('claim 8 at a stored dispatch record: an unknown version breaks the receipt of every step; the twin holds', async (t) => {
  const { world, green, input, text, put } = await greenWorld(t);
  const record = (await readGreenRecord(world.store, green))!;
  const file = join(world.journalRoot, record.run, 'journal');
  const journal = readFileSync(file, 'utf8');
  // The first dispatch the journal names.
  const [dispatch] = [...journal.matchAll(/"dispatch":"([0-9a-f]{64})"/gu)].map(
    (match) => match[1]!,
  );
  const original = await text(dispatch!);
  assert.equal(parseVerifyRecord(original, 'dispatch').schemaVersion, 1);
  for (const [name, version, code] of UNKNOWN) {
    const changed = asVersion(original, version);
    assert.throws(
      () => parseVerifyRecord(changed, 'dispatch'),
      (error) => error instanceof VerifyRecordRefusal && error.code === code,
      name,
    );
    renameInJournal(world, record.run, dispatch!, await put(changed));
    const refused = await recheck(input());
    assert.equal(refused.outcome === 'stale' && refused.reason, 'receipt_broken', name);
    assert.equal(refused.outcome === 'stale' && refused.detail.length, record.steps.length, name);
    writeFileSync(file, journal);
  }
  assert.equal((await recheck(input())).outcome, 'holds');
});
