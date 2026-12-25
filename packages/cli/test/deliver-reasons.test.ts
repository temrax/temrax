// What a delivery that stops says: where, why and what to do next.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import test from 'node:test';
import { ownCheckout } from '../src/checkout-owner.ts';
import { run } from '../src/cli.ts';
import { cures, passedOnSecond } from '../src/cures.ts';
import { deliverProject } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { HARMLESS } from '../../verify/test/support/git-settings.ts';

const WINDOWS = process.platform === 'win32';

/** What `temrax verify run` says of the project that a delivery has just stopped in. */
async function verified(world: Awaited<ReturnType<typeof setup>>['world']) {
  const place = ['--repository', world.work, '--base', world.base, '--git', gitPath()];
  await run(['verify', 'run', ...place], world.host);
  return world.last();
}

test('a stopped delivery says where, why and what to do next', async (t) => {
  const stopped = async (mode: 'red' | 'unread' | 'untested') => {
    const { world, service, target, row, hostFor } = await setup(t, mode);
    assert.equal(await deliverProject(hostFor([row]), target), EXIT.domainBlocked);
    // What the answer names stays here: no failed test and no place on this computer goes to GitHub.
    const sent = JSON.stringify(service.calls);
    assert.ok(!sent.includes('fails') && !sent.includes('results'), sent);
    const answer = world.last();
    // A verification of the same project gives the same reason.
    assert.equal((await verified(world)).reason, answer.reason);
    return answer;
  };
  const { failures, ...red } = await stopped('red');
  assert.deepEqual(red, {
    ...{ command: 'deliver', exit: EXIT.domainBlocked, outcome: 'blocked' },
    ...{ stage: 'execution', reason: 'red_evidence', hint: cures.redTest },
  });
  assert.equal(failures.length, 1);
  assert.deepEqual(failures[0].failed, ['fails']);
  assert.ok(isAbsolute(failures[0].details));
  // The stored report holds the message the test gave.
  assert.match(readFileSync(failures[0].details, 'utf8'), /Error: failed/u);

  const unread = await stopped('unread');
  assert.deepEqual([unread.stage, unread.reason], ['plan', 'adapter_refused']);
  assert.deepEqual(unread.detail.runners, [{ runner: 'node', reason: 'script_unread' }]);
  assert.equal(unread.detail.hint, cures.scriptUnread);
  const untested = await stopped('untested');
  assert.deepEqual([untested.stage, untested.reason], ['plan', 'adapter_refused']);
  assert.deepEqual(untested.detail.runners, []);
  assert.equal(untested.detail.hint, cures.noNodeTest);
});

test('a delivery from a checkout with a file of its own names the file', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  writeFileSync(join(world.work, 'foreign-file'), 'untracked');
  assert.equal(await deliverProject(hostFor([row]), target), EXIT.domainBlocked);
  const { stage, reason, hint } = world.last();
  assert.deepEqual([stage, reason], ['admission', 'dirty_tree']);
  assert.equal(hint, cures.untracked(['foreign-file']));
  assert.deepEqual(service.advances(), []);
  // The verification has the more exact reason one place further in.
  assert.equal((await verified(world)).admission.reason, reason);
});

test('a test that passed only on its second attempt is named, and its delivery lands', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'flaky');
  // The settings of an ordinary project stand in its way as little as in the way of Git.
  for (const [key, value] of HARMLESS) git(world.work, ['config', key, value]);
  // A program with the name of Git's signer comes first on PATH and says when it was started.
  const signed = join(world.world.root, 'signed');
  const { PATH } = process.env;
  if (!WINDOWS) {
    const programs = join(world.world.root, 'programs');
    mkdirSync(programs);
    const text = `#!/bin/sh\necho started > '${signed}'\nexit 1\n`;
    writeFileSync(join(programs, 'gpg'), text, { mode: 0o755 });
    process.env.PATH = [programs, PATH].join(delimiter);
    t.after(() => (process.env.PATH = PATH));
  }
  const shown: string[] = [];
  const host = {
    ...hostFor([row]),
    output: (channel: string, bytes: Uint8Array) => shown.push(`${channel}: ${String(bytes)}`),
  };
  assert.equal(await deliverProject(host, target), EXIT.passed, JSON.stringify(world.last()));
  const { outcome, retried } = world.last();
  assert.equal(outcome, 'merged');
  assert.equal(retried.length, 1);
  assert.deepEqual([retried[0].step, retried[0].failed], ['node', ['fails once']]);
  assert.match(readFileSync(retried[0].details, 'utf8'), /Error: failed/u);
  assert.deepEqual(shown, [`stderr: ${passedOnSecond(retried)}\n`]);
  assert.ok(!JSON.stringify(service.calls).includes('fails once'));
  // Another delivery takes that run over. It starts nothing, and the run has said it already.
  const { green } = world.last();
  assert.equal(await deliverProject(host, target), EXIT.passed);
  assert.deepEqual([world.last().green, world.last().retried, shown.length], [green, undefined, 1]);
  assert.equal(existsSync(signed), false);
  // The user's own commit would have started it.
  if (WINDOWS) return;
  git(world.work, ['config', '--unset', 'commit.template']);
  const author = ['-c', 'user.name=Example', '-c', 'user.email=author@example.invalid'];
  const own = ['-C', world.work, ...author, 'commit', '--allow-empty', '--message', 'Signed'];
  assert.throws(() => execFileSync(gitPath(), own, { env: process.env, stdio: 'ignore' }));
  assert.ok(existsSync(signed));
});

test('a delivery that cannot start its tests names the stage and the exact reason', async (t) => {
  const stopped = async (mode: 'reviewed' | 'counted', change: (work: string) => void) => {
    const { world, service, target, row, hostFor } = await setup(t, mode);
    change(world.work);
    git(world.work, ['add', '--all']);
    git(world.work, ['commit', '--quiet', '--message', 'Change']);
    row.head = git(world.work, ['rev-parse', 'HEAD']).trim();
    assert.equal(
      await deliverProject(hostFor([row]), { ...target, head: row.head }),
      EXIT.domainBlocked,
    );
    assert.deepEqual(service.advances(), []);
    const { stage, reason, hint } = world.last();
    return { stage, reason, hint };
  };
  // Rules and product in one change. A run says 'unbound_plan' there and has this one below it.
  const mixed = await stopped('reviewed', (work) => {
    appendFileSync(join(work, 'temrax.config.json'), '\n');
    writeFileSync(join(work, 'src/b.ts'), 'export const b = 1;\n');
  });
  assert.deepEqual([mixed.stage, mixed.reason], ['admission', 'mixed_change']);
  // The tests cannot be listed.
  assert.deepEqual(await stopped('counted', (work) => rmSync(join(work, 'list.mjs'))), {
    ...{ stage: 'inventory', reason: 'inventory_missing', hint: cures.notListed },
  });
});

test('a delivery of an empty commit says that nothing changed and starts nothing', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  git(world.work, ['reset', '--quiet', '--hard', world.base]);
  git(world.work, ['commit', '--allow-empty', '--quiet', '--message', 'Nothing']);
  row.head = git(world.work, ['rev-parse', 'HEAD']).trim();
  const execution = () => assert.fail('nothing may start');
  const host = { ...hostFor([row]), execution };
  assert.equal(await deliverProject(host, { ...target, head: row.head }), EXIT.domainBlocked);
  const { stage, reason, detail, green } = world.last();
  assert.deepEqual([stage, reason, detail], ['plan', 'no_change', { hint: cures.noChange }]);
  assert.equal(green, undefined);
  assert.deepEqual(service.advances(), []);
});

test('a delivery names what holds its checkout, sends nothing, and lands once it is free', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t);
  const deliver = () => deliverProject(hostFor([row]), target);
  const jobs = await ownCheckout(world.host, world.work, async (places) => {
    await assert.rejects(deliver(), { code: 'checkout_busy', message: /Start again when it has/u });
    // A job of this verification leaves records that prove no end.
    mkdirSync(join(places.jobs, 'listing', 'generation-1'), { recursive: true });
    return places.jobs;
  });
  await assert.rejects(deliver(), { code: 'end_unconfirmed', message: /without a confirmed end/u });
  assert.deepEqual(service.advances(), []);
  rmSync(jobs, { recursive: true });
  assert.equal(await deliver(), EXIT.passed);
  assert.equal(service.advances().length, 1);
  // The delivery verified and judged in more than one checkout. Nothing of them stays.
  assert.deepEqual(readdirSync(dirname(jobs)), ['owners']);
});

test('V1.127 Part A: merged delivery starts with message, env hint fires only for env failures, and terminal notice stays quiet for programs', async (t) => {
  // 1. Merged delivery puts `message` first on fresh run and reused green run; terminal notice prints only when a terminal exists.
  const { world, target, row, hostFor } = await setup(t);
  const terminalLines: string[] = [];
  const withTerminal = {
    ...hostFor([row]),
    terminal: () => ({
      show: (text: string) => terminalLines.push(text),
      ask: async () => assert.fail('deliver never prompts'),
    }),
  };
  assert.equal(
    await deliverProject(withTerminal, target),
    EXIT.passed,
    JSON.stringify(world.last()),
  );
  const first = world.last();
  assert.equal(Object.keys(first)[0], 'message');
  assert.equal(
    first.message,
    `1 test passed on commit ${row.head.slice(0, 7)}. Pull request #${row.number} is merged into main.`,
  );
  assert.deepEqual(first.report, {
    status: 'reported',
    where: `local Git ref refs/temrax/reports/${row.number} (not a pull request comment)`,
  });
  assert.deepEqual(terminalLines, [cures.deliveryStartNotice]);

  // Second delivery without a terminal (`terminal: () => null` and `terminal: undefined`): quiet stderr.
  for (const terminal of [() => null, undefined] as const) {
    const silentStderr: string[] = [];
    const silentHost = {
      ...hostFor([row]),
      ...(terminal === undefined ? { terminal: undefined } : { terminal }),
      output: (channel: string, bytes: Uint8Array) => {
        if (channel === 'stderr') silentStderr.push(String(bytes));
      },
    };
    assert.equal(
      await deliverProject(silentHost, target),
      EXIT.passed,
      JSON.stringify(world.last()),
    );
    const second = world.last();
    assert.equal(Object.keys(second)[0], 'message');
    assert.equal(second.message, first.message);
    assert.deepEqual(second.report, {
      status: 'repeated',
      where: `local Git ref refs/temrax/reports/${row.number} (not a pull request comment)`,
    });
    assert.deepEqual(silentStderr, []);
  }

  // 2. Red delivery with an env-dependent failure includes environmentHint in its own field; plain failure omits it.
  const envWorld = await setup(t, 'red');
  writeFileSync(
    join(envWorld.world.work, 'test', 'a.test.mjs'),
    "import test from 'node:test';\ntest('needs env', () => { throw new Error('DATABASE_URL is not set'); });\n",
  );
  git(envWorld.world.work, ['add', '--all']);
  git(envWorld.world.work, ['commit', '--quiet', '--message', 'Env failure']);
  envWorld.row.head = git(envWorld.world.work, ['rev-parse', 'HEAD']).trim();
  assert.equal(
    await deliverProject(envWorld.hostFor([envWorld.row]), {
      ...envWorld.target,
      head: envWorld.row.head,
    }),
    EXIT.domainBlocked,
  );
  const envStopped = envWorld.world.last();
  assert.equal(envStopped.hint, cures.redTest);
  assert.equal(envStopped.environmentHint, cures.redTestEnvironment);
  assert.doesNotMatch(JSON.stringify(envStopped), /is merged into/u);
});

test('V1.127 Part A Row 9: combined two-case non-main delivery puts plural message first on fresh and reused green runs with one interactive notice', async (t) => {
  const { world, target, row, hostFor } = await setup(t, 'pass', 'develop');
  writeFileSync(
    join(world.work, 'test', 'a.test.mjs'),
    [
      "import test from 'node:test';",
      "test('first passing case', () => {});",
      "test('second passing case', () => {});",
    ].join('\n') + '\n',
  );
  git(world.work, ['add', '--all']);
  git(world.work, ['commit', '--quiet', '--message', 'Add two passing cases']);
  row.head = git(world.work, ['rev-parse', 'HEAD']).trim();
  const nextTarget = { ...target, head: row.head };

  const terminalLines: string[] = [];
  const interactiveHost = {
    ...hostFor([row]),
    terminal: () => ({
      show: (text: string) => terminalLines.push(text),
      ask: async () => assert.fail('deliver never prompts'),
    }),
  };
  assert.equal(
    await deliverProject(interactiveHost, nextTarget),
    EXIT.passed,
    JSON.stringify(world.last()),
  );
  const fresh = world.last();
  assert.equal(Object.keys(fresh)[0], 'message');
  assert.equal(
    fresh.message,
    `All 2 tests passed on commit ${row.head.slice(0, 7)}. Pull request #${row.number} is merged into develop.`,
  );
  assert.deepEqual(fresh.report, {
    status: 'reported',
    where: `local Git ref refs/temrax/reports/${row.number} (not a pull request comment)`,
  });
  assert.deepEqual(terminalLines, [cures.deliveryStartNotice]);

  // Reused green delivery without a terminal preserves the exact first-field plural non-main message quietly.
  const silentStderr: string[] = [];
  const quietHost = {
    ...hostFor([row]),
    terminal: () => null,
    output: (channel: string, bytes: Uint8Array) => {
      if (channel === 'stderr') silentStderr.push(String(bytes));
    },
  };
  assert.equal(
    await deliverProject(quietHost, nextTarget),
    EXIT.passed,
    JSON.stringify(world.last()),
  );
  const reused = world.last();
  assert.equal(Object.keys(reused)[0], 'message');
  assert.equal(reused.message, fresh.message);
  assert.deepEqual(reused.report, {
    status: 'repeated',
    where: `local Git ref refs/temrax/reports/${row.number} (not a pull request comment)`,
  });
  assert.deepEqual(silentStderr, []);
});
