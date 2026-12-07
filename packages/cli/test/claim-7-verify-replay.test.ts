// Claim 7 (REQ-OBS-001) for recorded verification results: they are replayed through the observer
// in each observer state and stay byte-identical. The real `temrax verify` run in every state is
// claim-7-verify-run.test.ts (and its groups -2 and -3); the other parts of claim 7 are
// claim-7-router.test.ts (and -2) and claim-7-default-predicate.test.ts (and -2); the observer
// states are in support/claim-7.ts.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { collect, createInbox, readJournal } from '@temrax/observer';
import { readRecordFile, readTelemetryRecord, verifyResultSource } from '@temrax/telemetry';
import {
  ALL_STATES,
  DESTINATIONS,
  destinationOf,
  prepare,
  settingsOf,
  sha256,
  type State,
} from './support/claim-7.ts';
import { makeWorld } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'claim 7: recorded verification results replayed through the observer stay unchanged in every state',
  helperOptions(),
  async (t) => {
    const world = makeWorld(t);
    const repository = world.repository;
    const outcomes = join(world.root, 'observer-outcomes.jsonl');
    const results = join(world.root, 'verify-results');
    mkdirSync(results);
    const recorded = readFileSync(
      new URL('../../telemetry/test/fixtures/verify-result-recorded.json', import.meta.url),
    );
    writeFileSync(join(results, 'recorded.json'), recorded);
    const snapshot = () =>
      readdirSync(results)
        .sort()
        .map((name) => [name, sha256(readFileSync(join(results, name)))]);
    const original = snapshot();
    const context = {
      stream: 'operational' as const,
      observedAt: '2030-01-01T00:00:00.000Z',
      context: {},
    };
    const expected: Record<Exclude<State, 'absent'>, readonly [string, string]> = {
      healthy: ['written', 'collected'],
      'destination-unwritable': ['failed', 'failed'],
      'journal-corrupt': ['written', 'journal_broken'],
      'inbox-failing': ['failed', 'failed'],
      'invalid-record': ['written', 'collected'],
    };
    for (const state of ['absent', ...ALL_STATES] as const) {
      prepare(repository, state, outcomes);
      if (state !== 'absent') {
        // The observer reads the recorded result as the verify-result source and journals it.
        const record = readRecordFile(results, join(results, 'recorded.json'), 1024 * 1024);
        const lines = readTelemetryRecord(verifyResultSource, record, context);
        for (const destination of DESTINATIONS) {
          const settings = settingsOf(destination);
          const inbox = createInbox({ root: repository, settings });
          const emitted = lines.map((line) => inbox.emit(JSON.parse(line)).status);
          const collected = await collect({
            root: repository,
            settings,
            stream: 'operational',
            destination: destinationOf(repository, destination),
          });
          assert.deepEqual(
            [[...new Set(emitted)].join(','), collected.status],
            expected[state],
            `${state}, ${destination}`,
          );
          if (state === 'healthy') {
            const journal = await readJournal(destinationOf(repository, destination));
            const outcome = journal.entries.find(
              (entry) => entry.event.kind === 'verification_outcome',
            );
            assert.equal(
              outcome?.event.kind === 'verification_outcome' && outcome.event.payload.candidate,
              '6'.repeat(40),
            );
          }
        }
      }
      // The recorded results are byte-identical and their folder holds the same files.
      assert.deepEqual(snapshot(), original, state);
    }
  },
);
