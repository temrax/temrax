// `temrax gate queue-run` in the process the queue gate's wrapper starts: the CLI as a child process
// of Node on Linux, with exactly `PATH`, a fresh `HOME` (so the supervisor builds its keeper in an
// empty helper store, as on a fresh runner) and a token as `GH_TOKEN`, and a `gh` that answers the
// queue read with a recorded answer. A verdict bound to the view of its pair must count there as it
// does in-process; its twin, a verdict on a head the run cannot read, is named in `views`. This test
// starts the supervised Git job of the views, so it runs in CI, on Linux only (the wrapper's
// platform). Repositories, records and entries are invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { releasedPaths } from '@temrax/review';
import { routerLimits } from '@temrax/router';
import { canonicalGovernanceText, parseGovernanceRecord } from '@temrax/schema/governance';
import type { Verdict } from '@temrax/schema/governance';
import { baseConfiguration, gitGovernanceStore } from '@temrax/verify';
import { readJobView } from '../src/job-run.ts';
import { placesOf } from '../src/places.ts';
import { verdict, type VerdictOptions } from '../../gate/test/support/world.ts';
import { entry, queueAnswer } from '../../vcs-github/test/support/queue-world.ts';
import { NAME, PULL, queueWorld } from './support/queue-run-world.ts';
import { gitPath } from './support/world.ts';

const CLI = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const linuxOnly = process.platform === 'linux' ? false : 'the queue gate wrapper runs on Linux';

test(
  "in the wrapper's process a verdict bound to its pair's view counts; one on an unreadable head is named",
  { skip: linuxOnly, timeout: 20 * 60 * 1000 },
  async (t) => {
    const q = await queueWorld(t);
    const records = { repository: q.remote, git: gitPath() };
    const { config } = await baseConfiguration(records, q.base);
    // The view of the pair, built in this process: what the verdict binds.
    const read = await readJobView(
      q.world.host,
      placesOf(q.world.home),
      { repository: q.remote, base: q.base, candidate: q.head, git: gitPath() },
      config,
      Date.now() + routerLimits(config.router).limits.jobTimeoutMs,
    );
    assert.ok(!('cause' in read), JSON.stringify(read));
    if ('cause' in read) return;
    const view = { sha256: read.view.sha256, paths: releasedPaths(read.view) };
    const bound = (fields: VerdictOptions): Verdict => {
      const record = verdict({ repository: NAME, pullRequest: PULL, base: q.base, ...fields });
      return parseGovernanceRecord(
        canonicalGovernanceText({ ...record, binding: { ...record.binding, view } }),
        'verdict',
      );
    };
    const verdicts = gitGovernanceStore(records, 'verdict');
    await verdicts.add(bound({ head: q.head }));
    await verdicts.add(bound({ head: q.head, role: 'second-review', used: 'astra' }));

    // A `gh` that answers every call with the current entry of Q.
    const gh = join(q.world.root, 'gh');
    const answer = queueAnswer(
      [
        entry({
          group: { commit: q.group, parents: [q.base] },
          base: q.base,
          pull: { number: PULL, head: q.head },
        }),
      ],
      q.base,
    );
    writeFileSync(gh, `#!${process.execPath}\nprocess.stdout.write(${JSON.stringify(answer)});\n`);
    chmodSync(gh, 0o755);

    const home = join(q.world.root, 'runner-home');
    mkdirSync(home);
    const start = (out: string) => {
      const child = spawnSync(process.execPath, [CLI, ...q.args({ '--gh': gh, '--out': out })], {
        // Exactly what the wrapper passes on: nothing of this process's environment but PATH.
        env: { PATH: process.env.PATH ?? '', HOME: home, GH_TOKEN: 'job-token-stand-in' },
        encoding: 'utf8',
        timeout: 15 * 60 * 1000,
      });
      const lines = (child.stdout ?? '').split('\n').filter((line) => line.startsWith('{'));
      const line = lines.length === 0 ? null : (JSON.parse(lines.at(-1)!) as Record<string, any>);
      return { status: child.status, line, stderr: (child.stderr ?? '').slice(0, 2000) };
    };

    const first = start(join(q.world.root, 'out-1'));
    const seen = JSON.stringify({
      status: first.status,
      views: first.line?.views,
      stderr: first.stderr,
    });
    assert.equal(first.status, 1, seen);
    assert.deepEqual(first.line?.views, [], seen);
    assert.deepEqual(
      first.line?.decision.reasons.map((reason: any) => [reason.code, reason.role]),
      [['verify_missing', null]],
      seen,
    );

    // Round 2 of the first review on a head nobody holds: its view cannot be built, and the run
    // names why.
    const unreadable = 'e'.repeat(40);
    await verdicts.add(bound({ head: unreadable, round: 2, job: 'job-2' }));
    const second = start(join(q.world.root, 'out-2'));
    const views = second.line?.views ?? [];
    assert.equal(views.length, 1, JSON.stringify(second));
    assert.equal(views[0].head, unreadable);
    assert.equal(views[0].step, 'view');
    assert.equal(views[0].cause, 'git_read_failed');
    assert.equal(views[0].class, 'object_missing');
    assert.equal(views[0].operation, 'rev-list');
    assert.ok(
      second.line?.decision.reasons.some(
        (reason: any) => reason.code === 'validity_unknown' && reason.role === 'review',
      ),
    );
  },
);
