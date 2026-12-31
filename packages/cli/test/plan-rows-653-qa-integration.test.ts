// Plan-row B4–B13 CLI integration assertions for #653 (split from plan-rows-653.test.ts).
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { governanceRecordDigest, type RoleResult } from '@temrax/schema/governance';
import { localReport } from '@temrax/vcs-local';
import { EXIT } from '../src/outcome.ts';
import { storeQa } from '../src/qa.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { setup as setupQa } from './support/qa-world.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test(
  'Part B — B4/B5/B6/B7/B8/B10/B11/B12/B13 CLI integration: full QA correction, round 2, report bytes, B8 boundaries, and direct stored-plan review attribution',
  compiledToyOptions(),
  async (t) => {
    const storedReports = (w: Awaited<ReturnType<typeof setupQa>>) => {
      const out = w.local('for-each-ref', '--format=%(refname)', 'refs/temrax/reports/').trim();
      return out === '' ? [] : out.split(/\r?\n/u);
    };
    const readStoredReport = (w: Awaited<ReturnType<typeof setupQa>>, record: RoleResult) =>
      localReport(join(w.work, '.git'), w.row.number, governanceRecordDigest(record));

    // B5 + B7: role text & inventory preserved across both calls, stored report equals clean plan,
    // no named git ref holds the rejected first marker, and a subsequent clean call records round 2.
    {
      const w = await setupQa(t);
      const leaked = ['sk', '9'.repeat(24)].join('-');
      const firstPlan = `finished\nFIRST-PLAN-REJECTED-MARKER\n| ID | Check |\n| B14c | ${leaked} |`;
      const secondPlan = 'finished\nSECOND-PLAN-CLEAN\nDescribe values in words.';
      w.stub.behave({ billing: 'subscription', answer: firstPlan, corrected: secondPlan });
      const firstRun = await w.invoke('qa');
      assert.equal(firstRun.exit, 0);
      assert.equal(w.calls().length, 2);
      const [c1, c2] = w.calls();
      const baseInstr = 'Read only the base tree under base/.';
      const idx1 = c1!.input.indexOf(baseInstr);
      const corrIdx2 = c2!.input.indexOf('Correction\n');
      const idx2 = c2!.input.indexOf(baseInstr);
      assert.ok(idx1 > 0 && corrIdx2 > 0 && idx2 > corrIdx2);
      // Role text, test concept, protected paths, and inventory before Correction are byte-identical;
      // the base-only instruction, order, and state format after Correction are also byte-identical.
      assert.equal(c2!.input.slice(0, corrIdx2), c1!.input.slice(0, idx1));
      assert.equal(c2!.input.slice(idx2), c1!.input.slice(idx1));
      assert.ok(!c2!.input.includes(leaked));
      assert.ok(!JSON.stringify(firstRun.line).includes(leaked));
      const recs = await w.records();
      assert.equal(recs.length, 1);
      assert.equal(recs[0]!.binding.assignment.round, 1);
      assert.equal(await readStoredReport(w, recs[0]!), secondPlan);
      // Reject first plan's marker across every named ref.
      for (const ref of w.local('for-each-ref', '--format=%(refname)').trim().split(/\r?\n/u)) {
        if (!ref) continue;
        assert.ok(!w.local('show', ref).includes('FIRST-PLAN-REJECTED-MARKER'), ref);
      }
      // Subsequent clean call gets round 2.
      const thirdPlan = 'finished\nTHIRD-PLAN-ROUND2\nClean follow-up.';
      w.respond(thirdPlan);
      const secondRun = await w.invoke('qa');
      assert.equal(secondRun.exit, 0);
      assert.equal((await w.records())[0]!.binding.assignment.round, 2);
    }

    // B6 + B10: double refusal leaves 0 reports in refs/temrax/reports/, inspects second input too.
    {
      const w = await setupQa(t);
      const s1 = ['sk', '1'.repeat(24)].join('-');
      const s2 = ['ghp', '2'.repeat(24)].join('_');
      const bad1 = `finished\n| ID | Check |\n|---|---|\n| B14c | ${s1} |`;
      const bad2 = `finished\n| ID | Check |\n|---|---|\n| B14d | ${s2} |`;
      w.stub.behave({ billing: 'subscription', answer: bad1, corrected: bad2 });
      const refused = await w.invoke('qa');
      assert.equal(refused.exit, EXIT.jobBlocked);
      assert.equal(refused.line.results[0].cause, 'plan_refused');
      assert.match(refused.line.results[0].message, /again after one correction \(line 4\)\./u);
      assert.ok(!refused.line.results[0].message.includes('B14d'));
      assert.ok(!w.calls()[1]!.input.includes('B14c'));
      assert.deepEqual(await w.records(), []);
      assert.deepEqual(storedReports(w), []);
      assert.equal(w.calls().length, 2);
      assert.ok(!w.calls()[1]!.input.includes(s1));
      assert.ok(!JSON.stringify(refused.line).includes(s1));
      assert.ok(!JSON.stringify(refused.line).includes(s2));
      // B7: a clean plan in the next call gets round 1 and stores its body.
      const cleanAfter = 'finished\nPLAN-AFTER-B6\nClean follow-up.';
      w.respond(cleanAfter);
      const nextOk = await w.invoke('qa');
      assert.equal(nextOk.exit, 0);
      assert.equal(w.calls().length, 3);
      const afterRecs = await w.records();
      assert.equal(afterRecs.length, 1);
      assert.equal(afterRecs[0]!.binding.assignment.round, 1);
      assert.equal(await readStoredReport(w, afterRecs[0]!), cleanAfter);
    }

    // B10 owner_needed: exact saved report bytes equal received owner_needed answer (including diff header).
    {
      const w = await setupQa(t);
      const diffLine = ['diff', '--git a/x b/x'].join(' ');
      const ownerReport = `owner_needed\n${diffLine}\nNeed owner clarification.`;
      w.respond(ownerReport);
      const res = await w.invoke('qa');
      assert.equal(res.exit, EXIT.domainBlocked);
      assert.equal(w.calls().length, 1);
      const recs = await w.records();
      assert.equal(recs[0]!.state, 'owner_needed');
      assert.equal(await readStoredReport(w, recs[0]!), ownerReport);
    }

    // B8 CLI flow: own heading boundary, changed-ending 1-call control, and fixed-only 1-call control.
    {
      const w = await setupQa(
        t,
        false,
        2,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['evidence only\\)\\n\\nfinished\\nSTART-EDGE'],
      );
      w.stub.behave({
        billing: 'subscription',
        answer: 'finished\nSTART-EDGE\nrest',
        corrected: 'finished\nSAFE-START\nrest',
      });
      const r1 = await w.invoke('qa');
      assert.equal(r1.exit, 0);
      assert.equal(w.calls().length, 2);
      assert.equal(
        await readStoredReport(w, (await w.records())[0]!),
        'finished\nSAFE-START\nrest',
      );

      // Changed-ending / safe line control: stored in 1 call.
      const wSafe = await setupQa(
        t,
        false,
        2,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['See also\\s+## Review scope'],
      );
      wSafe.respond('finished\nClean ending.');
      assert.equal((await wSafe.invoke('qa')).exit, 0);
      assert.equal(wSafe.calls().length, 1);

      // Other role heading boundary (`qa` + `qa-two`) through real CLI + storage.
      const wTwo = await setupQa(
        t,
        false,
        2,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['END-EDGE\\s+QA plan for qa-two \\(evidence only\\)'],
      );
      const twoConfig = {
        ...wTwo.config,
        router: {
          ...wTwo.config.router,
          assignments: [
            ...wTwo.config.router.assignments,
            { role: 'qa-two', profiles: ['claude-review'] },
          ],
        },
        qa: {
          required: [
            { role: 'qa', paths: ['src/'] },
            { role: 'qa-two', paths: ['src/'] },
          ],
        },
      };
      wTwo.local('checkout', '-b', 'two-base', wTwo.row.base);
      writeFileSync(join(wTwo.work, 'temrax.config.json'), JSON.stringify(twoConfig));
      wTwo.local('add', 'temrax.config.json');
      wTwo.local('commit', '-qm', 'two qa roles');
      const newBase = wTwo.local('rev-parse', 'HEAD').trim();
      wTwo.local('checkout', 'feature');
      wTwo.local('merge', '--no-edit', '-X', 'ours', newBase);
      wTwo.row.base = newBase;
      wTwo.row.head = wTwo.local('rev-parse', 'HEAD').trim();
      wTwo.stub.behave({
        billing: 'subscription',
        answer: 'finished\nPLAN-TWO\nEND-EDGE',
        corrected: 'finished\nPLAN-TWO-CLEAN',
      });
      const rTwo = await wTwo.invoke('qa');
      assert.equal(rTwo.exit, 0);
      assert.equal(wTwo.calls().length, 3);
      const twoRecs = await wTwo.records();
      const qaRec = twoRecs.find((r) => r.binding.assignment.role === 'qa')!;
      assert.equal(await readStoredReport(wTwo, qaRec), 'finished\nPLAN-TWO-CLEAN');

      // B6 role isolation in ONE call: `qa` is refused twice (`plan_refused`, 2 calls, 0 records)
      // while `qa-two` stays clean in the same invocation (1 call, stored at round 1).
      const wIso = await setupQa(
        t,
        false,
        2,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['END-EDGE\\s+QA plan for qa-two \\(evidence only\\)'],
      );
      const isoConfig = {
        ...wIso.config,
        router: {
          ...wIso.config.router,
          assignments: [
            ...wIso.config.router.assignments,
            { role: 'qa-two', profiles: ['claude-review'] },
          ],
        },
        qa: {
          required: [
            { role: 'qa', paths: ['src/'] },
            { role: 'qa-two', paths: ['src/'] },
          ],
        },
      };
      wIso.local('checkout', '-b', 'iso-base', wIso.row.base);
      writeFileSync(join(wIso.work, 'temrax.config.json'), JSON.stringify(isoConfig));
      wIso.local('add', 'temrax.config.json');
      wIso.local('commit', '-qm', 'two qa roles for B6 isolation');
      const isoBase = wIso.local('rev-parse', 'HEAD').trim();
      wIso.local('checkout', 'feature');
      wIso.local('merge', '--no-edit', '-X', 'ours', isoBase);
      wIso.row.base = isoBase;
      wIso.row.head = wIso.local('rev-parse', 'HEAD').trim();
      const isoPlan = 'finished\nPLAN-ISO\nEND-EDGE';
      wIso.stub.behave({ billing: 'subscription', answer: isoPlan });
      const rIso = await wIso.invoke('qa');
      assert.equal(rIso.exit, EXIT.jobBlocked);
      assert.equal(wIso.calls().length, 3);
      assert.equal(rIso.line.results.length, 2);
      assert.equal(rIso.line.results[0].role, 'qa');
      assert.equal(rIso.line.results[0].state, 'blocked');
      assert.equal(rIso.line.results[0].cause, 'plan_refused');
      assert.equal(rIso.line.results[1].role, 'qa-two');
      assert.equal(rIso.line.results[1].state, 'finished');
      assert.equal(rIso.line.results[1].plan, isoPlan);
      const isoRecs = await wIso.records();
      assert.deepEqual(
        isoRecs.map((r) => [r.binding.assignment.role, r.binding.assignment.round]),
        [['qa-two', 1]],
      );
      assert.equal(await readStoredReport(wIso, isoRecs[0]!), isoPlan);

      // Fixed-text-only rule: stored in 1 call with 0 corrections.
      const wFixed = await setupQa(
        t,
        false,
        2,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['evidence only\\)\\n\\n'],
      );
      wFixed.respond('finished\nNormal clean plan.');
      assert.equal((await wFixed.invoke('qa')).exit, 0);
      assert.equal(wFixed.calls().length, 1);
    }

    // B11: diff header on line 3 of PR text exits 2 with 0 calls, no leaked header in serialized output.
    {
      const w = await setupQa(t);
      const hdr = ['diff', '--git a/x b/x'].join(' ');
      w.order.body = hdr;
      const refused = await w.invoke('qa');
      assert.equal(refused.exit, EXIT.jobBlocked);
      assert.equal(w.calls().length, 0);
      assert.equal(
        refused.line.results[0].message,
        'Remove diff headers or key-like strings from the pull request text. Found: a diff header, line 3 of that text.',
      );
      assert.ok(!JSON.stringify(refused.line).includes(hdr));
      w.order.body = 'Clean order body.';
      assert.equal((await w.invoke('qa')).exit, 0);
    }

    // B12: directly stored objectionable QA plan (single-line row + multiline) through REAL `review run`.
    {
      const w = await setupQa(t);
      await w.finish();
      const baseRec = (await w.records())[0]!;
      const leaked = ['sk', '7'.repeat(24)].join('-');
      const dirtyPlan = `finished\n| ID | Check |\n|---|---|\n| B14c | uses ${leaked} |`;
      await storeQa(
        { repository: w.work, git: gitPath() },
        {
          ...baseRec,
          binding: {
            ...baseRec.binding,
            diff: createHash('sha256').update(dirtyPlan).digest('hex'),
            assignment: { role: 'qa', round: 2 },
          },
        },
        dirtyPlan,
      );
      const authors = w.world.file(
        'authors-b12.json',
        JSON.stringify({
          candidate: w.row.head,
          entries: [{ kind: 'author', family: 'gpt', model: 'gpt-example-1' }],
        }),
      );
      const beforeCalls = w.stub.calls().length;
      const blocked = await w.invoke(
        'review',
        'run',
        ...w.common,
        '--role',
        'code-review',
        '--authors',
        authors,
        '--prompt-file',
        w.world.file('prompt-b12.txt', 'Clean prompt file.'),
        '--result',
        join(w.world.root, 'result-b12.json'),
        '--claude',
        w.stub.executable,
      );
      assert.equal(blocked.exit, EXIT.jobBlocked);
      assert.equal(blocked.line.cause, 'request_refused');
      assert.equal(w.stub.calls().length, beforeCalls);
      assert.equal(
        blocked.line.message,
        'The QA plan for qa holds text that looks like an API key, line 4 of the plan. Run temrax qa again for a plan without it.',
      );
      assert.ok(!blocked.line.message.includes('B14c'));
      assert.ok(!JSON.stringify(blocked.line).includes(leaked));

      // Multiline-only match wholly inside directly stored QA plan.
      const multiSecret = 'q'.repeat(24);
      const multiPlan = `finished\nBearer\n${multiSecret}`;
      await storeQa(
        { repository: w.work, git: gitPath() },
        {
          ...baseRec,
          binding: {
            ...baseRec.binding,
            diff: createHash('sha256').update(multiPlan).digest('hex'),
            assignment: { role: 'qa', round: 3 },
          },
        },
        multiPlan,
      );
      const blockedMulti = await w.invoke(
        'review',
        'run',
        ...w.common,
        '--role',
        'code-review',
        '--authors',
        authors,
        '--prompt-file',
        w.world.file('prompt-b12-m.txt', 'Clean prompt file.'),
        '--result',
        join(w.world.root, 'result-b12-m.json'),
        '--claude',
        w.stub.executable,
      );
      assert.equal(blockedMulti.exit, EXIT.jobBlocked);
      assert.equal(blockedMulti.line.cause, 'request_refused');
      assert.equal(w.stub.calls().length, beforeCalls);
      assert.equal(
        blockedMulti.line.message,
        'The QA plan for qa holds text that looks like a bearer token, several lines together of the plan. Run temrax qa again for a plan without it.',
      );
      assert.ok(!JSON.stringify(blockedMulti.line).includes(multiSecret));
    }

    // B13 real CLI review integration: regex `Head limit [2]` does NOT match its own text in temrax.config.json!
    // Scope-only refusal (`rounds = 2`) omits `temrax qa` everywhere; control (`rounds = 3`) dispatches cleanly!
    {
      const w = await setupQa(
        t,
        false,
        2,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['Head limit [2]'],
      );
      await w.finish();
      const authors = w.world.file(
        'authors-b13.json',
        JSON.stringify({
          candidate: w.row.head,
          entries: [{ kind: 'author', family: 'gpt', model: 'gpt-example-1' }],
        }),
      );
      const startCalls = w.stub.calls().length;
      const blocked = await w.invoke(
        'review',
        'run',
        ...w.common,
        '--role',
        'code-review',
        '--authors',
        authors,
        '--prompt-file',
        w.world.file('prompt-b13.txt', 'Review this cleanly.'),
        '--result',
        join(w.world.root, 'result-b13.json'),
        '--claude',
        w.stub.executable,
      );
      assert.equal(blocked.exit, EXIT.jobBlocked);
      assert.equal(blocked.line.cause, 'request_refused');
      assert.equal(w.stub.calls().length, startCalls);
      assert.match(blocked.line.message, /in a part that Temrax writes itself/u);
      assert.ok(!JSON.stringify(blocked.line).includes('temrax qa'));

      const w3 = await setupQa(
        t,
        false,
        3,
        ['src/'],
        undefined,
        undefined,
        false,
        false,
        undefined,
        false,
        undefined,
        ['Head limit [2]'],
      );
      await w3.finish();
      const okReview = await w3.reviewCall('Review this cleanly.', 'VERDICT: APPROVE');
      assert.equal(okReview.exit, 0);
    }
  },
);

// ============================================================================
