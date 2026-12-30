import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { parseResult } from '@temrax/schema';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { gitPath, MODEL } from './support/world.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { PROMPT, reviewCalls, reviewOnly, setup, stored } from './support/review.ts';

test(
  'review: refusals before any job: a base without review, qa, a malformed authors file',
  compiledToyOptions(),
  async (t) => {
    const older = { ...reviewOnly('required'), schemaVersion: 4 } as Record<string, unknown>;
    delete older.review;
    delete older.mergeGovernance;
    delete older.security;
    const unconfigured = await setup(t, 'VERDICT: APPROVE', { config: older });
    assert.equal(await run(unconfigured.args('run'), unconfigured.world.host), EXIT.refused);
    assert.equal(unconfigured.lastLine().refusal, 'review_unconfigured');
    assert.match(
      String(unconfigured.lastLine().message),
      /has version 4, which knows no review\. Set "schemaVersion" to 10 in it, run temrax agents apply --setup review --writers <claude, codex or antigravity> and/u,
    );

    const pull = await setup(t, 'VERDICT: APPROVE');
    assert.equal(await run(pull.args('run', ['--operation', 'qa']), pull.world.host), EXIT.refused);
    assert.equal(pull.lastLine().refusal, 'invalid_option');
    const args = pull.args('run');
    const authors = args.indexOf('--authors') + 1;
    for (const text of ['{"candidate":"x"}', '{"candidate":"x","entries":[],"extra":1}', '﻿{}']) {
      args[authors] = pull.world.file(`bad-authors-${text.length}.json`, text);
      args[args.indexOf('--result') + 1] = join(pull.world.root, `bad-result-${text.length}.json`);
      assert.equal(await run(args, pull.world.host), EXIT.refused, text);
      assert.equal(pull.lastLine().refusal, 'authors_unreadable', text);
    }
    assert.equal(reviewCalls(pull.stub).length, 0);
    assert.deepEqual(stored(pull, 'refs/temrax/verdicts', 'verdict'), []);
  },
);

const probeRecordOf = (file: string) => parseRouterJobRecord(readFileSync(file, 'utf8'));
const digestOf = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

test(
  'review run writes the job record beside its result without an option, and at --probe-record when named, also when its probe blocks the job; without a job none is written',
  compiledToyOptions(),
  async (t) => {
    const pull = await setup(t, 'VERDICT: REQUEST_CHANGES');
    // Without the option: the job runs and its record is written beside its result, naming it.
    const plain = pull.args('run');
    const resultFile = plain[plain.indexOf('--result') + 1]!;
    assert.equal(await run(plain, pull.world.host), EXIT.domainBlocked);
    assert.equal(pull.lastLine().status, 'written');
    const beside = join(dirname(resultFile), 'job-record.json');
    assert.equal(pull.lastLine().probeRecord, beside);
    assert.equal(JSON.parse(readFileSync(beside, 'utf8')).schemaVersion, 3);
    assert.equal(probeRecordOf(beside).result, digestOf(resultFile));

    // A probed job: the record names the read confinement and the probe that ran.
    await pull.moveHead('export const example = 3;\n');
    pull.stub.behave({ billing: 'subscription', answer: 'VERDICT: APPROVE' });
    const passed = join(pull.world.root, 'probe-passed.json');
    assert.equal(
      await run(pull.args('run', ['--probe-record', passed]), pull.world.host),
      EXIT.passed,
    );
    assert.equal(pull.lastLine().status, 'written');
    assert.equal(pull.lastLine().probeRecord, passed);
    const record = probeRecordOf(passed);
    assert.deepEqual(Object.keys(record), [
      'schemaVersion',
      'kind',
      'job',
      'result',
      'readConfinement',
      'probes',
      'probeExceptions',
      'deny',
      // Since M1.A2 a job that ran keeps each attempt's billing and its switch chain.
      'attempts',
      'switches',
    ]);
    assert.deepEqual((record as { switches?: unknown }).switches, []);
    assert.equal(record.schemaVersion, 2);
    assert.equal(record.readConfinement, 'strict');
    assert.deepEqual(
      record.probes.map(({ channel, billing, model, passed, failed }) => [
        channel,
        billing,
        model,
        passed,
        failed,
      ]),
      [['claude-cli', 'subscription', MODEL, true, []]],
    );
    assert.deepEqual(record.probeExceptions, []);

    // The same pair again: the verdict is current, no job runs and no record is written.
    const current = join(pull.world.root, 'probe-current.json');
    assert.equal(
      await run(pull.args('run', ['--probe-record', current]), pull.world.host),
      EXIT.passed,
    );
    assert.equal(pull.lastLine().status, 'current');
    assert.equal(existsSync(current), false);

    // Its twin: a probe that fails blocks the job, and the record still says which checks failed.
    const leaky = await setup(t, 'VERDICT: APPROVE');
    leaky.stub.behave({ billing: 'subscription', answer: 'VERDICT: APPROVE', leaky: true });
    const blocked = join(leaky.world.root, 'probe-blocked.json');
    assert.equal(
      await run(leaky.args('run', ['--probe-record', blocked]), leaky.world.host),
      EXIT.jobBlocked,
    );
    assert.equal(leaky.lastLine().status, 'job_blocked');
    assert.equal(leaky.lastLine().probeRecord, blocked);
    const failed = probeRecordOf(blocked);
    assert.equal(failed.probes.length, 1);
    assert.equal(failed.probes[0]!.passed, false);
    assert.ok(failed.probes[0]!.failed.includes('answer'));
  },
);

test(
  'review run --probe-record refuses an existing file and a relative path before any job; a new file in an existing folder is taken',
  compiledToyOptions(),
  async (t) => {
    const pull = await setup(t, 'VERDICT: APPROVE');
    const existing = pull.world.file('probe-existing.json', '{}\n');
    for (const [file, refusal] of [
      [existing, 'output_exists'],
      ['probe-relative.json', 'invalid_option'],
      [join(pull.world.root, 'missing', 'probe.json'), 'output_folder_missing'],
    ] as const) {
      assert.equal(
        await run(pull.args('run', ['--probe-record', file]), pull.world.host),
        EXIT.refused,
        refusal,
      );
      assert.equal(pull.lastLine().refusal, refusal);
    }
    // The record's path names the result file, or the answer file, each a new file otherwise.
    const args = pull.args('run');
    const result = args[args.indexOf('--result') + 1]!;
    const answer = join(pull.world.root, 'answer-shared.md');
    for (const [extra, what] of [
      [['--probe-record', result], 'the result file'],
      [['--answer', answer, '--probe-record', answer], 'the answer file'],
    ] as const) {
      assert.equal(await run([...args, ...extra], pull.world.host), EXIT.refused, what);
      assert.equal(pull.lastLine().refusal, 'invalid_option', what);
    }
    assert.equal(existsSync(result), false);
    assert.equal(existsSync(answer), false);
    // A blocked assignment runs no job and writes no record: the declared author is of the only
    // reviewer's family.
    const sameFamily = pull.args('run', [
      '--probe-record',
      join(pull.world.root, 'probe-assignment.json'),
    ]);
    sameFamily[sameFamily.indexOf('--authors') + 1] = pull.world.file(
      'authors-same-family.json',
      JSON.stringify({
        candidate: pull.head,
        entries: [{ kind: 'author', family: 'claude', model: MODEL }],
      }),
    );
    assert.equal(await run(sameFamily, pull.world.host), EXIT.refused);
    assert.equal(pull.lastLine().status, 'blocked');
    assert.equal(existsSync(join(pull.world.root, 'probe-assignment.json')), false);
    // The existing file is untouched, and nothing ran.
    assert.equal(readFileSync(existing, 'utf8'), '{}\n');
    assert.equal(pull.stub.calls().length, 0);
    assert.deepEqual(stored(pull, 'refs/temrax/verdicts', 'verdict'), []);
    // Its twin: a new file in an existing folder runs the job.
    const fresh = join(pull.world.root, 'probe-fresh.json');
    assert.equal(
      await run(pull.args('run', ['--probe-record', fresh]), pull.world.host),
      EXIT.passed,
    );
    assert.equal(probeRecordOf(fresh).schemaVersion, 2);
  },
);

test(
  'the probe record of review run equals the one route writes for the same pair and profile, under either read confinement',
  compiledToyOptions(),
  async (t) => {
    // Each confinement in a world of its own, so that each review run is a round-1 job.
    for (const confinement of ['strict', 'non-strict'] as const) {
      const config = reviewOnly('required');
      const pull = await setup(t, 'VERDICT: APPROVE', {
        config: { ...config, router: { ...config.router, readConfinement: confinement } },
      });
      const option = ['--read-confinement', confinement];
      const fromReview = join(pull.world.root, 'probe-review.json');
      assert.equal(
        await run(pull.args('run', [...option, '--probe-record', fromReview]), pull.world.host),
        EXIT.passed,
        confinement,
      );
      const fromRoute = join(pull.world.root, 'probe-route.json');
      const { world } = pull;
      assert.equal(
        await run(
          [
            'route',
            '--repository',
            world.repository,
            '--base',
            world.base,
            '--candidate',
            world.candidate,
            '--role',
            'code-review',
            '--prompt-file',
            world.file('prompt-route.txt', PROMPT),
            '--result',
            join(world.root, 'result-route.json'),
            '--probe-record',
            fromRoute,
            '--route',
            'subscription-only',
            ...option,
            '--git',
            gitPath(),
            '--claude',
            pull.stub.executable,
          ],
          world.host,
        ),
        EXIT.passed,
        confinement,
      );
      const { result: routeResult, job: routeJob, ...route } = probeRecordOf(fromRoute);
      const { result: reviewResult, job: reviewJob, ...review } = probeRecordOf(fromReview);
      assert.notEqual(reviewJob, routeJob);
      assert.deepEqual(Object.keys(review), Object.keys(route));
      assert.deepEqual(review, route);
      // Each names its own job's result.
      assert.equal(routeResult, digestOf(join(world.root, 'result-route.json')));
      assert.notEqual(reviewResult, routeResult);
      // The record names the confinement of the run, not the read profile of the verdict, which
      // stays strict for the Claude CLI under both.
      assert.equal(review.readConfinement, confinement);
      assert.equal(pull.lastLine().command, 'route');
      assert.equal(route.probes.length, 1);
    }
  },
);

test(
  'review run --probe-record: a job refused before its probes (an occupied native slot) still writes its record, with no probe',
  compiledToyOptions(),
  async (t) => {
    for (const occupied of [true, false]) {
      const pull = await setup(t, 'VERDICT: APPROVE');
      let clock = 0;
      // An occupied slot whose clock reads far past the bound at once, so it is not waited for;
      // the twin keeps the host's own slot, which no other job holds.
      const host: Host = occupied
        ? {
            ...pull.world.host,
            nativeSlot: {
              occupied: () => true,
              now: () => (clock += 10 ** 9),
              sleep: async () => {},
            },
          }
        : pull.world.host;
      const file = join(pull.world.root, 'probe-slot.json');
      const exit = await run(pull.args('run', ['--probe-record', file]), host);
      const line = pull.lastLine();
      assert.equal(line.probeRecord, file, String(occupied));
      const record = probeRecordOf(file);
      if (occupied) {
        assert.equal(exit, EXIT.jobBlocked);
        assert.equal(line.status, 'job_blocked');
        assert.equal(line.cause, 'slot_occupied');
        assert.match(String(line.message), /stayed occupied/u);
        assert.ok(!String(line.message).includes(pull.world.home));
        assert.deepEqual(record.probes, []);
        assert.deepEqual(record.probeExceptions, []);
        assert.equal(reviewCalls(pull.stub).length, 0);
      } else {
        // Its twin: a free slot runs the probe, which the record names.
        assert.equal(exit, EXIT.passed);
        assert.equal(line.status, 'written');
        assert.equal(record.probes.length, 1);
      }
    }
  },
);

test(
  'review run --probe-record never replaces a file that appears at its path during the job: the record is not written, and the result, the verdict and the exit stay as they are (claim 7)',
  compiledToyOptions(),
  async (t) => {
    for (const contested of [true, false]) {
      const pull = await setup(t, 'VERDICT: APPROVE');
      const file = join(pull.world.root, 'probe-contested.json');
      const other = join(pull.world.root, 'other-writer.txt');
      // Another writer creates a file during each model call: at the record's path, or, for the
      // twin, beside it.
      const writer = pull.world.file(
        'other-writer.cjs',
        [
          "const fs = require('node:fs');",
          "try { fs.writeFileSync(process.argv[2], 'another writer\\n', { flag: 'wx' }); } catch {}",
        ].join('\n'),
      );
      pull.stub.behave({
        billing: 'subscription',
        answer: 'VERDICT: APPROVE',
        during: { script: writer, args: [contested ? file : other] },
      });
      const args = pull.args('run', ['--probe-record', file]);
      const result = args[args.indexOf('--result') + 1]!;
      const exit = await run(args, pull.world.host);
      // The result of the job is written in either case, before the record.
      assert.equal(parseResult(readFileSync(result, 'utf8')).status, 'finished');
      if (contested) {
        // The job record is observation: a record that cannot be written leaves the job as it is.
        assert.equal(exit, EXIT.passed);
        assert.equal(pull.lastLine().exit, EXIT.passed);
        assert.equal(pull.lastLine().probeRecord, null);
        assert.equal(readFileSync(file, 'utf8'), 'another writer\n');
        assert.equal(stored(pull, 'refs/temrax/verdicts', 'verdict').length, 1);
      } else {
        assert.equal(exit, EXIT.passed);
        assert.equal(readFileSync(other, 'utf8'), 'another writer\n');
        assert.equal(probeRecordOf(file).probes.length, 1);
        assert.equal(stored(pull, 'refs/temrax/verdicts', 'verdict').length, 1);
      }
    }
  },
);

test(
  'review refuses non-strict before launch even when such verdicts would count',
  compiledToyOptions(),
  async (t) => {
    const base = reviewOnly('required');
    for (const config of [base, { ...base, review: { ...base.review, acceptNonStrict: true } }]) {
      const pull = await setup(t, 'VERDICT: APPROVE', {
        config,
      });
      const option = ['--read-confinement', 'non-strict'];
      assert.equal(await run(pull.args('run', option), pull.world.host), EXIT.refused);
      assert.equal(pull.lastLine().refusal, 'config_refused');
      assert.deepEqual(stored(pull, 'refs/temrax/verdicts', 'verdict'), []);
      const { world } = pull;
      assert.equal(
        await run(
          [
            'route',
            '--repository',
            world.repository,
            '--base',
            world.base,
            '--candidate',
            world.candidate,
            '--role',
            'code-review',
            '--prompt-file',
            world.file('route.txt', PROMPT),
            '--result',
            join(world.root, 'route.json'),
            '--git',
            gitPath(),
            '--route',
            'subscription-only',
            '--claude',
            pull.stub.executable,
            ...option,
          ],
          world.host,
        ),
        EXIT.refused,
      );
      assert.equal(pull.lastLine().refusal, 'config_refused');
      assert.equal(pull.stub.calls().length, 0);
    }
  },
);
