// Claim 7 (REQ-OBS-001, REQ-CORE-011) through `temrax observe`: an invalid record is excluded and
// disclosed while the delivery is judged as before, and under the default predicate live results of
// real `temrax verify` runs are bound to a delivery and count only when passed, bound and
// gate-valid. The deliveries are split over two files: a passed run in `required` and in
// `observing` mode here, a refused run, a missing result and a result cut short in
// claim-7-default-predicate-2.test.ts; they are in support/claim-7-default-predicate.ts. The other
// parts of claim 7 are claim-7-router.test.ts (and -2), claim-7-verify-run.test.ts (and -2, -3) and
// claim-7-verify-replay.test.ts; the shared fixtures are in support/claim-7.ts.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { INBOX_NAME, STREAM, sha256 } from './support/claim-7.ts';
import { REQUIRED, delivery, verified } from './support/claim-7-default-predicate.ts';
import { MAIN, observed, PATTERN } from './support/observed.ts';
import { makeWorld } from './support/world.ts';
import { helperOptions } from '../../supervisor/test/support/host-guard.ts';

test(
  'an invalid record is excluded and disclosed in the report while the delivery is judged as before',
  helperOptions(),
  async (t) => {
    const world = makeWorld(t);
    const project = observed(world, {
      schemaVersion: 2,
      observation: { predicate: 'merged-router-approval' },
    });
    const args = [
      'observe',
      '--repository',
      project.repository,
      '--main',
      MAIN,
      '--delivery-pattern',
      PATTERN,
      '--router-results',
      project.runs,
    ];
    const report = (): ObservationReport => {
      const line = JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
      return JSON.parse(readFileSync(join(project.repository, line.reportJson as string), 'utf8'));
    };
    const results = () =>
      readdirSync(project.runs, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => {
          const path = join(entry.parentPath, entry.name);
          return [path, sha256(readFileSync(path))];
        })
        .sort();
    assert.equal(await run(args, world.host), EXIT.passed);
    const clean = report();

    // An inbox record that is not JSON, one of an unknown version, and a router result that is not
    // JSON.
    const inbox = join(project.repository, ...STREAM, 'inbox');
    writeFileSync(join(inbox, INBOX_NAME(1)), '{"schemaVersion":1,\n');
    writeFileSync(join(inbox, INBOX_NAME(2)), '{"schemaVersion":2,"kind":"usage"}\n');
    mkdirSync(join(project.runs, 'broken'));
    writeFileSync(join(project.runs, 'broken', 'result.json'), '{"schemaVersion":1,\n');
    const before = results();
    assert.equal(await run(args, world.host), EXIT.passed);
    const line = JSON.parse(world.lines.at(-1)!) as Record<string, unknown>;
    assert.equal(line.collect, 'collected');
    const disclosed = report();
    const gap = (adapter: string, key: string) =>
      disclosed.gaps.find((entry) => entry.adapter === adapter && entry.key === key)?.records;
    assert.equal(gap('observer-inbox', 'source/invalid_record'), 1);
    assert.equal(gap('observer-inbox', 'source/unknown_format_version'), 1);
    assert.equal(gap('router-result', 'source/invalid_record'), 1);
    // The delivery is judged exactly as without the invalid records.
    assert.deepEqual(disclosed.deliveries, clean.deliveries);
    assert.deepEqual(
      disclosed.figures.costPerCheckedDelivery,
      clean.figures.costPerCheckedDelivery,
    );
    // The observer only read the router results.
    assert.deepEqual(results(), before);
  },
);

test(
  'claim 7 under the default predicate: a passed live result bound to a delivery is checked in required mode and not counted in observing mode',
  helperOptions(),
  async (t) => {
    // Bound and checked: a passed run of the merged head in `required` mode has a valid gate.
    assert.deepEqual(await delivery(t, REQUIRED, verified()), {
      state: 'checked',
      reasons: [],
      bound: true,
      awaiting: 0,
      gaps: [],
    });
    // Bound, not counted: the same passed run in `observing` mode carries `gateValid` null.
    assert.deepEqual(await delivery(t, { schemaVersion: 4 }, verified()), {
      state: 'not_checked',
      reasons: ['verification_not_green'],
      bound: true,
      awaiting: 0,
      gaps: [],
    });
  },
);
