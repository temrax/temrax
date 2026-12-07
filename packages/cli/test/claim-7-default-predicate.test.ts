// Claim 7 (REQ-OBS-001, REQ-CORE-011) through `temrax observe`: an invalid record is excluded and
// disclosed while the delivery is judged as before, and under the default predicate live results of
// real `temrax verify` runs are bound to a delivery and count only when passed, bound and
// gate-valid. The other parts of claim 7 are claim-7-router.test.ts, claim-7-verify-run.test.ts and
// claim-7-verify-replay.test.ts; the shared fixtures are in support/claim-7.ts.
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { INBOX_NAME, STREAM, VERIFIED_PROJECT, git, liveRun, sha256 } from './support/claim-7.ts';
import { MAIN, observed, PATTERN, type Observed } from './support/observed.ts';
import { makeWorld } from './support/world.ts';
import type { World } from './support/world.ts';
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
  'claim 7 under the default predicate: live results bound to a delivery, checked only when passed, bound and gate-valid',
  helperOptions(),
  async (t) => {
    // One delivery TOY.1 with an approving router review of its merged head; `temrax verify` runs on
    // that head against the commit before it. What decides the delivery is the live result alone.
    const delivery = async (
      config: unknown,
      results: (project: Observed, world: World) => Promise<Buffer[]>,
    ) => {
      const world = makeWorld(t);
      const project = observed(world, config, VERIFIED_PROJECT);
      const files = await results(project, world);
      const folder = join(world.root, 'verify-results');
      files.forEach((bytes, index) => {
        mkdirSync(join(folder, `run-${index}`), { recursive: true });
        writeFileSync(join(folder, `run-${index}`, 'verify-result.json'), bytes);
      });
      mkdirSync(folder, { recursive: true });
      const argv = [
        'observe',
        '--repository',
        project.repository,
        '--main',
        MAIN,
        '--delivery-pattern',
        PATTERN,
        '--router-results',
        project.runs,
        '--verify-results',
        folder,
        '--expect',
        'verify-result',
      ];
      assert.equal(await run(argv, world.host), EXIT.passed);
      const line = JSON.parse(world.lines.at(-1)!) as Record<string, any>;
      const report = JSON.parse(
        readFileSync(join(project.repository, line.reportJson as string), 'utf8'),
      ) as ObservationReport;
      const toy = report.deliveries.find((entry) => entry.delivery === 'TOY.1')!;
      return {
        state: toy.state,
        reasons: toy.reasons,
        bound: (toy.coverage.sources as Record<string, boolean>)['verify-result'] === true,
        awaiting: line.verifyResultsAwaitingBinding,
        gaps: report.gaps
          .filter((gap) => gap.adapter === 'verify-result')
          .map((gap) => [gap.key, gap.records]),
      };
    };
    const baseOf = (project: Observed) => git(project.worktree, 'rev-parse', 'HEAD~1');
    const verified = (approval?: string) => async (project: Observed, world: World) => {
      const live = await liveRun(world, world.host, project.worktree, baseOf(project), approval);
      assert.equal(parseVerifyResult(live.bytes.toString('utf8')).candidate, project.merged);
      return [live.bytes];
    };

    // Bound and checked: a passed run of the merged head in `required` mode has a valid gate.
    const required = { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } };
    assert.deepEqual(await delivery(required, verified()), {
      state: 'checked',
      reasons: [],
      bound: true,
      awaiting: 0,
      gaps: [],
    });
    // Bound, not counted: the same passed run in `observing` mode carries `gateValid` null.
    assert.deepEqual(await delivery({ schemaVersion: 4 }, verified()), {
      state: 'not_checked',
      reasons: ['verification_not_green'],
      bound: true,
      awaiting: 0,
      gaps: [],
    });
    // Bound, refused: a run under an approval the store does not hold is blocked and recorded.
    assert.deepEqual(await delivery(required, verified('e'.repeat(64))), {
      state: 'not_checked',
      reasons: ['verification_not_green'],
      bound: true,
      awaiting: 0,
      gaps: [],
    });
    // No result, and a live result cut short: missing, and a gap that never counts.
    assert.deepEqual(await delivery(required, async () => []), {
      state: 'not_checked',
      reasons: ['verification_missing'],
      bound: false,
      awaiting: 0,
      gaps: [],
    });
    assert.deepEqual(
      await delivery(required, async (project, world) => {
        const [bytes] = await verified()(project, world);
        return [bytes!.subarray(0, 200)];
      }),
      {
        state: 'not_checked',
        reasons: ['verification_missing'],
        bound: false,
        awaiting: 0,
        gaps: [['source/invalid_record', 1]],
      },
    );
  },
);
