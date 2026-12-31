// `temrax qa` asks the router's request rule about the finished plan before it records it: a plan
// no review could be sent with is corrected once and otherwise not recorded. The invented client
// answers a request that holds the correction with its `corrected` text. The sample address is
// invented and put together here, so no file holds one.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { placesOf } from '../src/places.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { setup } from './support/qa-world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const address = ['https', '//someone:' + 'pw9x7q' + '@host.invalid/x'].join(':');
const caught = `finished\n| ID | Start |\n|---|---|\n| B14c | open ${address} |`;
const clean = 'finished\nPLAN-CLEAN\n| B14c | the address with its user and password, in words |';

test(
  'a plan no review could be sent with is corrected once and recorded once',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    w.stub.behave({ billing: 'subscription', answer: caught, corrected: clean });
    const { exit, line } = await w.invoke('qa');
    assert.equal(exit, 0, JSON.stringify(line));
    assert.equal(line.results.length, 1);
    assert.equal(line.results[0].state, 'finished');
    assert.equal(line.results[0].plan, clean);
    assert.ok(!JSON.stringify(line).includes(address));
    // One record, of the corrected plan; the caught one left none.
    const records = await w.records();
    assert.deepEqual(
      records.map((record) => [record.state, record.binding.assignment.round]),
      [['finished', 1]],
    );
    // Two planning calls: the second is told line and kind, never any text from the line.
    const [first, second, ...more] = w.calls();
    assert.deepEqual(more, []);
    assert.ok(!/^Correction$/mu.test(first!.input));
    assert.match(second!.input, /^Correction$/mu);
    assert.match(
      second!.input,
      /line 4 held text that looks like an address with a user and a password/u,
    );
    assert.ok(!second!.input.includes('B14c') && !second!.input.includes(address));
    // The correction stands ahead of the order, which is never read as an instruction.
    assert.ok(second!.input.indexOf('\nCorrection\n') < second!.input.indexOf('TITLE-MARK'));
  },
);

test(
  'a plan caught again after the correction records nothing and says what to do',
  compiledToyOptions(),
  async (t) => {
    const w = await setup(t);
    w.stub.behave({ billing: 'subscription', answer: caught });
    const { exit, line } = await w.invoke('qa');
    assert.notEqual(exit, 0);
    assert.equal(line.results[0].state, 'blocked');
    assert.equal(line.results[0].cause, 'plan_refused');
    assert.equal(line.results[0].plan, undefined);
    assert.match(
      line.results[0].message,
      /again after one correction \(line 4\)\. Nothing was recorded.*Run temrax qa again/u,
    );
    assert.ok(!JSON.stringify(line).includes('B14c') && !JSON.stringify(line).includes(address));
    assert.deepEqual(await w.records(), []);
    assert.equal(w.calls().length, 2);
    // Both jobs ran and may have cost something: each keeps its job record and its result, without
    // the plan's text.
    const { routerResults } = placesOf(w.world.home);
    const jobs = readdirSync(routerResults).map((job) => join(routerResults, job));
    assert.equal(jobs.length, 2);
    for (const job of jobs) {
      assert.deepEqual(readdirSync(job).sort(), ['job-record.json', 'project.json', 'result.json']);
      const kept = JSON.parse(readFileSync(join(job, 'result.json'), 'utf8'));
      assert.deepEqual([kept.status, kept.attempts[0].usage.outputTokens], ['finished', 50]);
      for (const name of readdirSync(job))
        assert.ok(!readFileSync(join(job, name), 'utf8').includes(address), name);
    }
    // A clean plan afterwards is recorded as the first one, with one call.
    w.stub.behave({ billing: 'subscription', answer: clean });
    await w.finish();
    assert.equal(w.calls().length, 3);
    assert.deepEqual(
      (await w.records()).map((record) => record.binding.assignment.round),
      [1],
    );
  },
);

test(
  'a plan that only its place in a review request makes unsendable is corrected before it is recorded',
  compiledToyOptions(),
  async (t) => {
    // A rule of the project that the last line of the plan meets only together with the scope
    // that follows a plan in every review request.
    const rule = 'See also\\s+## Review scope';
    const none = undefined;
    const w = await setup(t, false, 2, ['src/'], none, none, false, false, none, false, none, [
      rule,
    ]);
    const meeting = 'finished\nPLAN-MEETING\nSee also';
    w.stub.behave({ billing: 'subscription', answer: meeting, corrected: clean });
    const { exit, line } = await w.invoke('qa');
    assert.equal(exit, 0, JSON.stringify(line));
    assert.equal(line.results[0].plan, clean);
    assert.deepEqual(
      (await w.records()).map((record) => [record.state, record.binding.assignment.round]),
      [['finished', 1]],
    );
    const [, second, ...more] = w.calls();
    assert.deepEqual(more, []);
    assert.match(
      second!.input,
      /its first or last lines together with the fixed lines around a plan in a review request held text that looks like a match of a configured secret pattern/u,
    );
  },
);

test(
  'team mode records QA as schema version 3 with the acting account; single-user records version 1 without reading GitHub user',
  compiledToyOptions(),
  async (t) => {
    const none = undefined;
    const team = await setup(
      t,
      false,
      2,
      ['src/'],
      none,
      none,
      false,
      false,
      none,
      false,
      none,
      none,
      'main',
      [],
      false,
      none,
      true,
    );
    team.stub.behave({ billing: 'subscription', answer: clean });
    const teamRan = await team.invoke('qa');
    assert.equal(teamRan.exit, 0, JSON.stringify(teamRan.line));
    const [teamRecord] = await team.records();
    assert.equal(teamRecord?.schemaVersion, 3);
    assert.deepEqual(teamRecord?.team, { account: 'toy-owner' });

    const single = await setup(t);
    single.stub.behave({ billing: 'subscription', answer: clean });
    const singleRan = await single.invoke('qa');
    assert.equal(singleRan.exit, 0, JSON.stringify(singleRan.line));
    const [singleRecord] = await single.records();
    assert.equal(singleRecord?.schemaVersion, 1);
    assert.equal(singleRecord?.team, null);
    assert.equal(
      single.requests.some((args) => args.some((arg) => arg.includes('viewer { login }'))),
      false,
    );
  },
);
