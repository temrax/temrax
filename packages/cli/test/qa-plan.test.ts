import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { STATE_FORMAT } from '@temrax/router';
import { DOCTOR_OPTIONS } from '../src/doctor.ts';
import { parseOptions } from '../src/options.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { orderHash, templateBody, updatedEvidence } from './support/qa-order.ts';
import { answer, setup, title } from './support/qa-world.ts';

test(
  'an answer without a readable state is shown and never counts as a plan',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    // The list of the instruction, and further down a state that is not the first one.
    const lost = '# Test plan\n\nState: finished, owner_needed or blocked\n\nPLAN-MARK\n\nfinished';
    w.respond(lost);
    const { exit, line } = await w.invoke('qa');
    assert.equal(exit, 2);
    const { role, digest, ...result } = line.results[0];
    assert.deepEqual(result, { state: 'blocked', cause: 'state_missing', unusableAnswer: lost });
    assert.deepEqual(
      (await w.records()).map((r) => r.state),
      ['blocked'],
    );
    // Nobody reads it there as a plan: no record and no report has it.
    const refs = w.local('for-each-ref', '--format=%(refname)', 'refs/temrax').split('\n');
    assert.ok(
      refs.some((ref) => ref.startsWith('refs/temrax/reports/')),
      refs.join(),
    );
    for (const ref of refs)
      assert.throws(() => w.local('grep', 'PLAN-MARK', ref), { status: 1 }, ref);
    await w.judge('result_blocked');
    const review = await w.review('CHECK-MARK');
    assert.ok(review.includes('No current QA plan.') && !review.includes('PLAN-MARK'), review);
    // The same plan with its state below the heading counts, and the engineer was told the form.
    const kept = '# Test plan\n\n**State: finished.** No goal is missing.\n\nPLAN-MARK';
    w.respond(kept);
    const again = await w.invoke('qa');
    assert.equal(again.exit, 0, JSON.stringify(again.line));
    assert.equal(again.line.results[0].plan, kept);
    assert.ok(!('unusableAnswer' in again.line.results[0]));
    assert.ok((await w.records()).some(({ state }) => state === 'finished'));
    await w.judge();
    // At the end, so that nothing in the order can speak last. Only the note about the view follows.
    for (const { input } of w.calls().filter((call) => !call.input.includes('CHECK-MARK'))) {
      const [before, after, ...more] = input.split(STATE_FORMAT);
      assert.ok(before!.includes('BODY-MARK') && more.length === 0, input);
      assert.match(after!, /^\s*QA view [0-9a-f]{64} at base [0-9a-f]{40}\. Read .*\.\s*$/u);
    }
  },
);

test(
  'a failed read check names the role, the client and the model, and what to do',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    w.stub.behave({ billing: 'subscription', answer: 'finished', leaky: true });
    const { exit, line } = await w.invoke('qa');
    assert.equal(exit, 2);
    const [{ cause, message, state, plan }] = line.results;
    assert.deepEqual([cause, state, plan], ['probe_failed', 'blocked', undefined]);
    assert.match(message, /^Claude Code did not pass the read check for the role "qa" \(/u);
    assert.match(message, /Run temrax qa once more\./u);
    const [, client, model, effort] =
      /temrax doctor --claude "(.+)" --claude-model (\S+) --claude-effort (\S+) --probe-profiles\./u.exec(
        message,
      )!;
    assert.equal(client, w.stub.executable);
    assert.ok(message.includes(`(${model}:${effort})`), message);
    // The command is one that Temrax takes.
    const [, words] = /temrax doctor (--claude .+?)\. The record/u.exec(message)!;
    const given = parseOptions(words!.replaceAll('"', '').split(' '), DOCTOR_OPTIONS);
    assert.deepEqual([given.value('--claude'), given.flag('--probe-profiles')], [client, true]);
    // The record is there and says what the check saw. The order never reached the client.
    const [, file] = /The record of this job: (.+)$/u.exec(message)!;
    const { record } = JSON.parse(readFileSync(file!, 'utf8'));
    assert.equal(record.kind, 'router-job-record');
    assert.deepEqual(
      record.probes.map(({ passed }: { passed: boolean }) => passed),
      [false],
    );
    assert.ok(w.stub.calls().every(({ input }) => !input.includes(title)));
  },
);

test(
  'a refused order writes a block only after binding and sends nothing',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    w.order.title = '';
    assert.notEqual((await w.invoke('qa')).exit, 0);
    assert.deepEqual(await w.records(), []);
    await w.judge('qa_order_unreadable');
    w.order.title = title;
    w.order.body += '\ndiff --git a/src/a.ts b/src/a.ts';
    const { exit, line } = await w.invoke('qa');
    assert.notEqual(exit, 0);
    assert.match(
      JSON.stringify(line),
      /request_refused.*diff headers or key-like strings.*pull request text/u,
    );
    assert.deepEqual(w.stub.calls(), []);
    assert.deepEqual(
      (await w.records()).map((r) => r.state),
      ['blocked'],
    );
    await w.judge('result_blocked');
  },
);

test(
  'one QA plan survives an evidence edit at review and the preliminary gate',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    w.order.body = templateBody;
    await w.finish();
    const [plan] = await w.records();
    const input = w.calls()[0]!.input;
    w.order.body = updatedEvidence;
    await w.judge();
    const review = await w.review('Check the implementation.');
    assert.equal(w.calls().length, 1);
    assert.equal(plan?.binding.request, orderHash);
    for (const marker of [title, 'ACCEPT-MARK', 'WORDS-MARK']) assert.ok(input.includes(marker));
    assert.ok(!input.includes('EVID-MARK'));
    assert.ok(review.includes(answer));
    assert.ok(!review.includes('No current QA plan.'));
  },
);

test(
  'QA survives head changes and unrelated base movement but follows the order and covered files',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    await w.finish();
    w.row.head = w.commit('src/a.ts', 'another change');
    await w.judge();
    assert.equal(w.calls().length, 1);
    w.order.title += '-2';
    await w.judge('record_stale');
    w.order.title = title;
    w.order.body = 'BODY-MARKs';
    await w.judge('record_stale');
    w.respond('**State:** owner_needed\nOther order');
    const decorated = await w.invoke('qa');
    assert.notEqual(decorated.exit, 0);
    assert.equal(decorated.line.results[0].cause, undefined);
    assert.equal((await w.records())[0]?.state, 'owner_needed');
    await w.judge('result_owner_needed');
    w.order.body = 'BODY-MARK  \t\r\n\r\n\r\n';
    await w.judge();
    function advance(name: string) {
      w.local('switch', '-qC', 'upstream', w.row.base);
      w.row.base = w.commit(name, 'change');
      w.local('switch', '-q', 'feature');
      w.local('merge', '--no-edit', 'upstream');
      w.row.head = w.local('rev-parse', 'HEAD');
    }
    advance('docs/note.md');
    await w.judge();
    advance('src/b.ts');
    await w.judge('record_stale');
  },
);

for (const old of [true, false])
  test(
    'QA checks paths from the ' + (old ? 'bound' : 'current') + ' base after the policy moves',
    compiledToyOptions(),
    async (t) => {
      const both = ['docs/', 'src/'];
      const w = await setup(t, false, 2, old ? both : ['src/']);
      await w.finish();
      w.local('switch', '-qc', 'upstream', w.row.base);
      w.commit('docs/note.md', 'changed in a protected directory');
      w.row.base = w.commit(
        'temrax.config.json',
        JSON.stringify({
          ...w.config,
          qa: { required: [{ role: 'qa', paths: old ? ['src/'] : both }] },
        }),
      );
      w.local('switch', '-q', 'feature');
      w.local('merge', '-X', 'ours', '--no-edit', 'upstream');
      w.row.head = w.local('rev-parse', 'HEAD');
      await w.judge('record_stale');
    },
  );
