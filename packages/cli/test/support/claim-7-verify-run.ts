// The real verify run of claim 7 (claim-7-verify-run.test.ts, claim-7-verify-run-2.test.ts and
// claim-7-verify-run-3.test.ts): one invented project is verified with the observer absent, which is
// the reference run, and then in each given observer state, all in one world. Each test file names
// its states; every state is compared with the absent run of its own world. The tests are
// registered in those files and never here: Node's JUnit reporter names the file that registers a
// case as its file, and that mapping feeds execution evidence (test/support-modules.test.mjs).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { collect, createInbox, readJournal } from '@temrax/observer';
import { readRecordFile, readTelemetryRecord, verifyResultSource } from '@temrax/telemetry';
import { createPrivateFolder } from '../../src/places.ts';
import {
  DESTINATIONS,
  VERIFIED_PROJECT,
  destinationOf,
  liveRun,
  prepare,
  resultFacts,
  settingsOf,
  type State,
} from './claim-7.ts';
import { makeWorld } from './world.ts';

/** A real verify run without an observer, then in each of `states`, each equal to the first. */
export async function liveRunsAreEqual(
  t: TestContext,
  states: readonly Exclude<State, 'absent'>[],
): Promise<void> {
  const world = makeWorld(t, { config: { schemaVersion: 4 }, candidateFiles: VERIFIED_PROJECT });
  const repository = world.repository;
  const outcomes = join(world.root, 'observer-outcomes.jsonl');
  const context = {
    stream: 'operational' as const,
    observedAt: '2030-01-01T00:00:00.000Z',
    context: { delivery: 'TOY.1' },
  };
  const expected: Record<Exclude<State, 'absent'>, readonly [string, string]> = {
    healthy: ['written', 'collected'],
    'destination-unwritable': ['failed', 'failed'],
    'journal-corrupt': ['written', 'journal_broken'],
    'inbox-failing': ['failed', 'failed'],
    'invalid-record': ['written', 'collected'],
  };
  let reference: { line: Record<string, unknown>; facts: Record<string, unknown> } | null = null;
  for (const state of ['absent', ...states] as const) {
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
    assert.equal(live.line.imageChecks, 0);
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
}
