// Claim 7 (REQ-OBS-001, REQ-VERIFY-021) for verification results: recorded results are replayed
// through the observer in each observer state, and a real `temrax verify` run of an invented project
// is equal in every state while its live result passes the observer unchanged. The other parts of
// claim 7 are claim-7-router.test.ts and claim-7-default-predicate.test.ts; the observer states are
// in support/claim-7.ts.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { collect, createInbox, readJournal } from '@temrax/observer';
import { readRecordFile, readTelemetryRecord, verifyResultSource } from '@temrax/telemetry';
import { createPrivateFolder } from '../src/places.ts';
import {
  ALL_STATES,
  DESTINATIONS,
  VERIFIED_PROJECT,
  destinationOf,
  liveRun,
  prepare,
  resultFacts,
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

test(
  'claim 7: a real verify run is equal in every observer state, and its live result passes the observer unchanged',
  helperOptions(),
  async (t) => {
    const world = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: VERIFIED_PROJECT });
    const repository = world.repository;
    const outcomes = join(world.root, 'observer-outcomes.jsonl');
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
    let reference: { line: Record<string, unknown>; facts: Record<string, unknown> } | null = null;
    for (const state of ['absent', ...ALL_STATES] as const) {
      // The observer state is set up in the repository the run verifies; its variables reach the
      // CLI's environment (and, by the profile, no step).
      const variables = prepare(repository, state, outcomes);
      // Each run has a CLI state of its own, as a first run on a host has.
      const home = join(world.root, `home-${state}`);
      mkdirSync(home);
      createPrivateFolder(join(home, '.temrax'), process.platform, process.env);
      const host = {
        ...world.host,
        home,
        environment: { ...world.host.environment, ...variables },
      };
      const live = await liveRun(world, host, repository, world.base);
      // An observing run: passed, its gate not valid for a decision (`gateValid` null).
      const facts = resultFacts(live.bytes);
      assert.deepEqual(
        [live.line.outcome, live.line.mode, facts.verdict, facts.gateValid, facts.candidate],
        ['passed', 'observing', 'passed', null, world.candidate],
        state,
      );
      reference ??= { line: live.line, facts };
      // Exit, verdict, counts, obligations, plan and the result's facts equal the run without an
      // observer.
      assert.deepEqual(live.line, reference.line, state);
      assert.deepEqual(facts, reference.facts, state);
      if (state === 'absent') continue;
      // The observer reads the live result as the verify-result source and journals it.
      const folder = join(live.file, '..');
      const record = readRecordFile(folder, live.file, 1024 * 1024);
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
          assert.ok(outcome?.event.kind === 'verification_outcome');
          assert.deepEqual(
            [
              outcome.event.payload.status,
              outcome.event.payload.gateValid,
              outcome.event.payload.candidate,
            ],
            ['passed', null, world.candidate],
          );
        }
      }
      // The result file is byte-identical after the observer read it.
      assert.deepEqual(readFileSync(live.file), live.bytes, state);
    }
  },
);
