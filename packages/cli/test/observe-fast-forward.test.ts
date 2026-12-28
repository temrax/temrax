import assert from 'node:assert/strict';
import { readFileSync, realpathSync } from 'node:fs';
import test from 'node:test';
import type { GhRunner } from '@temrax/ci-github-actions';
import { run } from '../src/cli.ts';
import { markCaller } from '../src/session-mark.ts';
import { git, SESSION_CANARY } from './support/observed.ts';
import {
  OUTPUT,
  priceOf,
  project,
  PULL,
  put,
  sessionElsewhere,
  typed,
} from './support/observe-outcome.ts';
import { dataOf } from './support/page.ts';
import { mergedPull } from './support/timing-pull.ts';

const decision = '2030-01-02T03:00:15Z';
const merged = '2030-01-02T03:00:20Z';

for (const evidence of ['matching', 'later', 'other commit', 'offline']) {
  test(`a fast-forward dates the last call using the landing with ${evidence} evidence`, async (t) => {
    const { world, repository, worktree } = project(t, 'tests', false);
    const head = git(worktree, null, 'rev-parse', 'HEAD');
    const base = git(repository, null, 'rev-parse', 'HEAD');
    const file = sessionElsewhere(
      world,
      { '03:00': OUTPUT, '03:01': 2 * OUTPUT, '03:02': 4 * OUTPUT },
      SESSION_CANARY,
      realpathSync.native(worktree),
    );
    // The second answer arrives between the gate and the fast-forward, the third just after.
    put(
      file,
      readFileSync(file, 'utf8')
        .replaceAll('03:00:40.000Z', '03:00:13.000Z')
        .replaceAll('03:01:00.000Z', '03:00:19.526Z')
        .replaceAll('03:01:40.000Z', '03:00:20.100Z')
        .replaceAll('03:02:00.000Z', '03:00:21.000Z'),
    );
    const environment = { ...world.host.environment, CLAUDE_CODE_SESSION_ID: SESSION_CANARY };
    await markCaller({ ...world.host, environment, now: () => new Date('2030-01-02T03:00:12Z') }, [
      'deliver',
      '--repository',
      worktree,
    ]);

    const name = 'toy-org/toy-repo';
    const vcs = mergedPull(head, base);
    vcs.data.repository.pullRequest.number = PULL;
    const timeline = {
      data: {
        repository: {
          nameWithOwner: name,
          pullRequest: {
            number: PULL,
            createdAt: '2030-01-02T02:59:00Z',
            isDraft: false,
            mergedAt: merged,
            headRefOid: head,
            mergeCommit: { oid: evidence === 'other commit' ? base : head },
            timelineItems: { pageInfo: { hasNextPage: false }, nodes: [] },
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
    if (evidence === 'later') assert.equal((await typed(t, world, repository)).exit, 0);
    const host = { ...world.host, github: () => runner };
    const options = evidence === 'offline' ? [] : ['--github-repository', name];
    const { exit } = await typed(t, { ...world, host }, repository, {}, options);
    assert.equal(exit, 0);
    const matched = evidence === 'matching' || evidence === 'later';
    // Reopen without network access. The local decision stays at 03:00:15 in all three cases.
    assert.equal(await run(['ui', '--no-open', '--repository', repository], world.host), 0);
    const page = dataOf(readFileSync(JSON.parse(world.lines.at(-1)!).page, 'utf8'));
    const item = page.cost!.outcomes.find((row) => Number(row.pullRequest) === PULL)!;
    assert.equal(Date.parse(item.landedAt!), Date.parse(matched ? merged : decision));
    assert.equal(item.estimatedLanding, matched ? undefined : true);
    assert.equal(Number(item.cost.max) / 1e9, priceOf(matched ? 3 : 1));
  });
}
