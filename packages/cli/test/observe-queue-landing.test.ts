import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import type { GhRunner } from '@temrax/ci-github-actions';
import type { ObservationReport } from '@temrax/observer';
import { run } from '../src/cli.ts';
import { byHand, priceOf, typed } from './support/observe-outcome.ts';
import { dataOf } from './support/page.ts';
import { mergedPull } from './support/timing-pull.ts';

const note = 'Work done while the change waited in the merge queue is not counted.';

for (const evidence of [
  'later',
  'no queue',
  'dropped',
  'earlier',
  'same',
  'offline',
  'other commit',
  'other pull',
]) {
  test(`queue landing with ${evidence} evidence keeps the Git work window`, async (t) => {
    const project = byHand(t);
    const { world, repository, at, main } = project;
    const base = main();
    const branch = project.change('stock', at('10:00'), 'refs/remotes/origin/main');
    const head = project.decided(11, branch, '10:02');
    const session = project.session(1);
    project.says(session, { '10:01': 1, '10:29': 2, '10:31': 4 });
    await project.mark(branch, '10:01', session);
    // The local Git endpoint must stay at 10:03, even if GitHub reports a later landing.
    project.squash(branch, at('10:03'), 11);
    const commit = main();
    const name = 'toy-org/toy-repo';
    const number = evidence === 'other pull' ? 12 : 11;
    const oid = evidence === 'other commit' ? head : commit;
    const vcs = mergedPull(head, base);
    vcs.data.repository.pullRequest.number = number;
    vcs.data.repository.pullRequest.mergeCommit.oid = oid;
    const mergedAt = at(evidence === 'earlier' ? '10:02' : evidence === 'same' ? '10:03' : '10:30');
    const nodes = [{ kind: 'AddedToMergeQueueEvent', createdAt: at('10:01') }];
    if (evidence === 'dropped')
      nodes.push({ kind: 'RemovedFromMergeQueueEvent', createdAt: at('10:02') });
    const timeline = {
      data: {
        repository: {
          nameWithOwner: name,
          pullRequest: {
            number,
            createdAt: at('10:00'),
            mergedAt,
            isDraft: false,
            headRefOid: head,
            mergeCommit: { oid },
            timelineItems: {
              pageInfo: { hasNextPage: false },
              nodes: evidence === 'no queue' ? [] : nodes,
            },
          },
        },
      },
    };
    const runner: GhRunner = {
      async run(args) {
        if (args[1] !== 'graphql') return { exit: 1, stdout: new Uint8Array() };
        const answer = args.some((arg) => arg.includes('baseRefName')) ? vcs : timeline;
        return { exit: 0, stdout: new TextEncoder().encode(JSON.stringify(answer)) };
      },
    };
    // First collect locally, as a user opening the page before platform data arrives would.
    const initial = await typed(t, world, repository, {}, ['--record-repository', name]);
    assert.equal(initial.exit, 0);
    // The first prompt precedes the 10:01 answer by twenty seconds.
    const elapsed = (confirmed: boolean) => {
      if (!confirmed || evidence === 'same') return 2 * 60 + 20;
      return (evidence === 'earlier' ? 1 : 29) * 60 + 20;
    };
    const checkReport = (line: { reportJson: string; report: string }, confirmed: boolean) => {
      const report: ObservationReport = JSON.parse(readFileSync(line.reportJson, 'utf8'));
      const row = report.deliveries.find((item) => item.delivery === '11')!;
      assert.equal(Number(row.cost.maxUsd), priceOf(1));
      assert.equal(row.process.startToMergeSeconds, elapsed(confirmed));
      assert.equal(row.process.landedAt, confirmed ? mergedAt : undefined);
      const markdown = readFileSync(line.report, 'utf8');
      assert.equal(markdown.includes(`- Landed ${mergedAt}`), confirmed);
      assert.equal(markdown.includes(note), confirmed && evidence === 'later');
    };
    checkReport(initial.line, false);
    const matched = ['later', 'no queue', 'dropped', 'earlier', 'same'].includes(evidence);
    if (evidence !== 'offline') {
      const host = { ...world.host, github: () => runner };
      const collected = await typed(t, { ...world, host }, repository, {}, [
        '--github-repository',
        name,
        '--github-pull-request',
        String(number),
      ]);
      assert.equal(collected.exit, 0);
      checkReport(collected.line, matched);
    }
    assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), 0);
    const page = dataOf(readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8'));
    const item = page.cost!.outcomes.find((row) => Number(row.pullRequest) === 11)!;
    assert.equal(Date.parse(item.landedAt!), Date.parse(at('10:03')));
    assert.equal(item.confirmedAt, matched ? mergedAt : undefined);
    assert.equal(item.landingNote, evidence === 'later' ? note : undefined);
    assert.equal(item.estimatedLanding, undefined);
    assert.equal(item.startToLandedSeconds, elapsed(matched));
    assert.equal(item.comparisonSeconds, matched ? 140 : undefined);
    assert.equal(Number(item.cost.max) / 1e9, priceOf(1));
  });
}
