// Counter-test of claim 20: an oracle written from the requirements, the architecture records and
// the contract texts only, without the implementation or its tests. Canaries are placeholders the
// support module expands at run time. Every kept case is also sent through the inbox and the
// collector, and no excluded string may appear in any written byte.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { filterEvent, type FilterSettings } from '../src/index.ts';
import { expand } from './support/canaries.ts';
import { allBytes, objectsText, observation, world } from './support/world.ts';

interface OracleCase {
  readonly id: string;
  readonly about: string;
  readonly settings: Record<string, unknown>;
  readonly candidate: unknown;
  readonly expect: {
    readonly outcome: 'kept' | 'refused';
    readonly reason?: string;
    readonly absent?: readonly string[];
    readonly fields?: Readonly<Record<string, unknown>>;
    readonly note?: 'absent' | { readonly equals: string } | { readonly matches: string };
    readonly session?: 'absent' | 'pseudonym' | 'unchanged';
    readonly unchanged?: boolean;
  };
}

const oracle = JSON.parse(
  readFileSync(join(import.meta.dirname, 'fixtures', 'claim-20-oracle.json'), 'utf8'),
) as { format: string; cases: OracleCase[] };

// The session pseudonym as the contract defines it (the observer README, "Session"): SHA-256 of
// `temrax-observer:session:v1`, a line feed and the raw value. Written here from that text, never
// taken from the implementation, so the oracle's `pseudonym` is judged independently.
const sessionPseudonym = (raw: string): string =>
  createHash('sha256').update(`temrax-observer:session:v1\n${raw}`, 'utf8').digest('hex');

const pointer = (value: unknown, path: string): unknown =>
  path
    .split('/')
    .slice(1)
    .map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'))
    .reduce<unknown>(
      (node, part) =>
        node !== null && typeof node === 'object'
          ? (node as Record<string, unknown>)[part]
          : undefined,
      value,
    );

test('the oracle has its format and enough cases', () => {
  assert.equal(oracle.format, 'claim-20-oracle/1');
  assert.ok(oracle.cases.length >= 70, String(oracle.cases.length));
  assert.equal(new Set(oracle.cases.map((entry) => entry.id)).size, oracle.cases.length);
});

for (const entry of oracle.cases)
  test(`oracle ${entry.id}: ${entry.about}`, () => {
    const candidate = expand(entry.candidate);
    const settings = expand(entry.settings) as unknown as FilterSettings;
    const before = JSON.stringify(candidate);
    const outcome = filterEvent(candidate, settings);
    if (entry.expect.unchanged) assert.equal(JSON.stringify(candidate), before);
    if (entry.expect.outcome === 'refused') {
      assert.equal(outcome.status, 'refused');
      if (entry.expect.reason !== undefined && outcome.status === 'refused')
        assert.equal(outcome.reason, entry.expect.reason);
      return;
    }
    assert.equal(outcome.status, 'kept', JSON.stringify(outcome));
    if (outcome.status !== 'kept') return;
    const written = JSON.parse(outcome.line) as Record<string, unknown>;
    // The line escapes backslashes; the decoded strings are checked too.
    const decoded: string[] = [];
    const collect = (value: unknown): void => {
      if (typeof value === 'string') decoded.push(value);
      else if (value !== null && typeof value === 'object') Object.values(value).forEach(collect);
    };
    collect(written);
    for (const absent of expand(entry.expect.absent ?? [])) {
      assert.ok(!outcome.line.includes(absent), `present: ${entry.id}`);
      assert.ok(!decoded.some((value) => value.includes(absent)), `present decoded: ${entry.id}`);
    }
    for (const [path, value] of Object.entries(expand(entry.expect.fields ?? {})))
      assert.deepEqual(pointer(written, path), value, path);
    const note = pointer(written, '/payload/note');
    const expected = entry.expect.note;
    if (expected === 'absent') assert.equal(note, undefined);
    else if (expected && 'equals' in expected) assert.equal(note, expand(expected.equals));
    else if (expected && 'matches' in expected)
      assert.match(String(note), new RegExp(expand(expected.matches), 'u'));
    const raw = pointer(candidate, '/context/session');
    const session = pointer(written, '/context/session');
    if (entry.expect.session === 'absent') assert.equal(session, undefined);
    if (entry.expect.session === 'unchanged') assert.equal(session, raw);
    if (entry.expect.session === 'pseudonym') {
      assert.equal(typeof raw, 'string');
      assert.equal(session, sessionPseudonym(raw as string), `pseudonym: ${entry.id}`);
      // The raw session is never written, neither in the line nor in a decoded string (an empty
      // raw value is in every text and has nothing to hide).
      if (raw !== '') {
        assert.ok(!outcome.line.includes(raw as string), `raw session: ${entry.id}`);
        assert.ok(!decoded.some((value) => value.includes(raw as string)), `raw: ${entry.id}`);
      }
    }
  });

test('oracle: no excluded string reaches any written byte through inbox and collector', async (t) => {
  for (const destination of ['file', 'git-ref'] as const) {
    const root = world(t);
    const kept = oracle.cases.filter((entry) => entry.expect.outcome === 'kept');
    const absent = kept.flatMap((entry) => expand(entry.expect.absent ?? []));
    let written = '';
    for (const entry of kept) {
      const settings = expand(entry.settings) as Record<string, unknown>;
      const observer = observation(root, {
        destination,
        freeText: settings.freeText as boolean,
        paths: settings.paths as 'shorten',
        namespace: `oracle-${destination === 'file' ? 'f' : 'g'}`,
      });
      const candidate = expand(entry.candidate) as Record<string, unknown>;
      observer.emit(candidate);
      const stream = candidate.stream === 'evaluation' ? 'evaluation' : 'operational';
      const collector =
        stream === 'operational'
          ? observer
          : observation(
              root,
              {
                destination,
                freeText: settings.freeText as boolean,
                paths: settings.paths as 'shorten',
                namespace: `oracle-${destination === 'file' ? 'f' : 'g'}`,
              },
              'evaluation',
            );
      await collector.collect();
    }
    written += allBytes(join(root, '.temrax'));
    if (destination === 'git-ref') written += objectsText(root);
    for (const value of absent)
      assert.ok(!written.includes(value), 'an excluded string was written');
  }
});
