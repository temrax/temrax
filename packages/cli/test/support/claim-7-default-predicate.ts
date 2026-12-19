// The deliveries of claim 7 under the default predicate (claim-7-default-predicate.test.ts and
// claim-7-default-predicate-2.test.ts): one delivery TOY.1 with an approving router review of its
// merged head; `temrax verify` runs on that head against the commit before it, and `temrax observe`
// judges the delivery by the live result alone. Each delivery is a world of its own. The tests are
// registered in those files and never here: Node's JUnit reporter names the file that registers a
// case as its file, and that mapping feeds execution evidence (test/support-modules.test.mjs).
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { ObservationReport } from '@temrax/observer';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import { run } from '../../src/cli.ts';
import { EXIT } from '../../src/outcome.ts';
import { VERIFIED_PROJECT, git, liveRun } from './claim-7.ts';
import { MAIN, observed, PATTERN, type Observed } from './observed.ts';
import { makeWorld } from './world.ts';
import type { World } from './world.ts';

/** The configuration in which a passed run of the merged head has a valid gate. */
export const REQUIRED = { schemaVersion: 4, evidence: { verify: { effectLevel: 'required' } } };

/** The delivery TOY.1 as `temrax observe` judges it with the verification results `results` gives. */
export async function delivery(
  t: TestContext,
  config: unknown,
  results: (project: Observed, world: World) => Promise<Buffer[]>,
) {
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
    '--root',
    project.store,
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
    readFileSync(join(project.store, line.reportJson as string), 'utf8'),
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
}

const baseOf = (project: Observed) => git(project.worktree, 'rev-parse', 'HEAD~1');

/** The live result of a real `temrax verify` run of the merged head, under `approval` if given. */
export const verified = (approval?: string) => async (project: Observed, world: World) => {
  const live = await liveRun(world, world.host, project.worktree, baseOf(project), approval);
  assert.equal(parseVerifyResult(live.bytes.toString('utf8')).candidate, project.merged);
  return [live.bytes];
};
