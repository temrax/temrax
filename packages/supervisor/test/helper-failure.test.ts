// Helper failures: the three outcome classes, the policy-block signal and the release rule of
// claim 9 (record 0007 decision 3). Every path and value below is invented for the test.
import './support/helper-store.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { executionWith, UnconfirmedEnd } from '../src/execution.ts';
import {
  callCause,
  classifyHelper,
  HelperFailure,
  firstCause,
  LaunchUnconfirmed,
  recordFirstCause,
  withFirstCause,
  type HelperFailureRecord,
} from '../src/helper.ts';
import { blockRecords, codeIntegrityBlock } from '../src/windows/policy.ts';
import type { Command, State, Ticket } from '../src/windows/index.ts';
import { devicePath } from './support/inject.ts';
import { temporary } from './support/temporary.ts';

const fixtureCause = {
  call: 'birth',
  executable: 'fixture-helper.exe',
  code: 'UNKNOWN',
  errno: -4094,
  status: null,
  signal: null,
  detail: null,
} as const;
const failure = (outcome: HelperFailureRecord['outcome'] = 'helper_start_failed') =>
  new HelperFailure({ outcome, cause: fixtureCause, evidence: 'no_record', policy: null });

// One 3077 record as `wevtutil qe … /f:xml` prints it, with invented values.
function blockEvent(fields: {
  id?: number;
  record?: number;
  time: string;
  file: string;
  flat: string;
  extra?: string;
}): string {
  return (
    `<Event xmlns='http://schemas.microsoft.com/win/2004/08/events/event'><System>` +
    `<Provider Name='Microsoft-Windows-CodeIntegrity'/><EventID>${fields.id ?? 3077}</EventID>` +
    `<TimeCreated SystemTime='${fields.time}'/><EventRecordID>${fields.record ?? 7}</EventRecordID>` +
    `<Channel>Microsoft-Windows-CodeIntegrity/Operational</Channel>` +
    `</System><EventData><Data Name='File Name'>${fields.file}</Data>` +
    `<Data Name='Status'>0xc0e90002</Data><Data Name='SHA256 Flat Hash'>${fields.flat}</Data>` +
    `<Data Name='PolicyName'>FixturePolicy</Data><Data Name='PolicyGUID'>{fixture-guid}</Data>` +
    `${fields.extra ?? ''}</EventData></Event>`
  );
}

test('the Code Integrity reader takes only exactly readable enforced-block records', () => {
  const flat = 'AB'.repeat(32);
  const time = '2026-01-02T03:04:05.0000000Z';
  const good = blockEvent({ time, file: '\\Device\\HarddiskVolume9\\fixture\\a&amp;b.exe', flat });
  const records = blockRecords(
    [
      good,
      blockEvent({ id: 3076, time, file: '\\Device\\X\\audit.exe', flat }),
      blockEvent({
        time,
        file: '\\Device\\X\\twice.exe',
        flat,
        extra: `<Data Name='PolicyName'>x</Data>`,
      }),
      blockEvent({ time, file: '\\Device\\X\\bad&unknown;.exe', flat }),
      blockEvent({ time, file: '\\Device\\X\\short.exe', flat: 'AB' }),
      blockEvent({ time: 'not a time', file: '\\Device\\X\\late.exe', flat }),
      // Structure: an element that is no `Data` inside the data, a value outside it.
      blockEvent({ time, file: '\\Device\\X\\other.exe', flat, extra: '<Binary>00</Binary>' }),
      blockEvent({ time, file: '\\Device\\X\\outside.exe', flat }).replace(
        '</EventData>',
        "</EventData><Data Name='PolicyName'>moved</Data>",
      ),
      // An event cut off before its end proves nothing, even when every field is there.
      blockEvent({ time, file: '\\Device\\X\\cut.exe', flat }).replace('</Event>', ''),
      // A field name spelt with a reference names a field twice; a comment can hide a field.
      blockEvent({
        time,
        file: '\\Device\\X\\spelt.exe',
        flat,
        extra: `<Data Name='Policy&#78;ame'>x</Data>`,
      }),
      // Only the fixed form proves: another provider, another field name, a nested element.
      blockEvent({ time, file: '\\Device\\X\\provider.exe', flat }).replace(
        "Name='Microsoft-Windows-CodeIntegrity'",
        "Name='Fixture-Provider'",
      ),
      blockEvent({
        time,
        file: '\\Device\\X\\field.exe',
        flat,
        extra: `<Data Name='Surprise'>x</Data>`,
      }),
      blockEvent({ time, file: '\\Device\\X\\nested.exe', flat }).replace(
        '<EventID>3077</EventID>',
        '<EventID><EventID>3077</EventID></EventID>',
      ),
    ].join('\r\n'),
  );
  assert.deepEqual(records, [
    {
      record: 7,
      time: Date.parse(time),
      systemTime: time,
      file: '\\Device\\HarddiskVolume9\\fixture\\a&b.exe',
      flatSha256: flat.toLowerCase(),
      policyName: 'FixturePolicy',
      policyId: '{fixture-guid}',
      status: '0xc0e90002',
    },
  ]);
  assert.deepEqual(blockRecords(''), []);
  // Two matching events inside a comment prove nothing; the same two outside it are read (twin).
  const two = good + good;
  assert.equal(blockRecords(two).length, 2);
  assert.deepEqual(blockRecords(`<!-- ${two} -->`), []);
  assert.deepEqual(blockRecords(`${good}<!-- note -->`), []);
  assert.deepEqual(
    blockRecords(good.replace('<System>', '<System><!-- <EventID>3077</EventID> -->')),
    [],
  );
  // A duplicated attribute or an attribute on a text element is no fixed form.
  assert.deepEqual(
    blockRecords(
      good.replace(
        "<Provider Name='Microsoft-Windows-CodeIntegrity'/>",
        "<Provider Name='Microsoft-Windows-CodeIntegrity' Name='Fixture'/>",
      ),
    ),
    [],
  );
  assert.deepEqual(
    blockRecords(good.replace('<EventID>3077</EventID>', "<EventID Qualifiers='0'>3077</EventID>")),
    [],
  );
});

test(
  'the state of Windows is read without a line of its programs on the terminal',
  { skip: process.platform === 'win32' ? false : 'only Windows has these programs' },
  (t) => {
    const windows = mkdtempSync(join(temporary(), 'temrax-policy-'));
    t.after(() => rmSync(windows, { recursive: true, force: true }));
    mkdirSync(join(windows, 'System32'));
    // Node in their place finds no program with the name of the first argument and says so.
    for (const name of ['reg.exe', 'wevtutil.exe'])
      copyFileSync(process.execPath, join(windows, 'System32', name));
    const source = new URL('../src/windows/policy.ts', import.meta.url).href;
    const node = (program: string, ...args: string[]) =>
      childProcess.spawnSync(program, args, { encoding: 'utf8', windowsHide: true });
    assert.match(node(join(windows, 'System32', 'reg.exe'), 'query').stderr, /Cannot find module/u);
    const read = (place: string) =>
      node(
        process.execPath,
        ...['--input-type=module', '--eval'],
        `const { policyContext } = await import(${JSON.stringify(source)});
        process.env.SystemRoot = ${JSON.stringify(place)};
        console.log(JSON.stringify(policyContext()));`,
      );
    const { stdout, stderr } = read(windows);
    assert.deepEqual(JSON.parse(stdout), {
      ...{ smartAppControl: 'unknown', codeIntegrityLog: 'unreadable' },
    });
    assert.equal(stderr, '');
    // The real programs, whether this Windows has the value or not.
    assert.equal(read(process.env.SystemRoot!).stderr, '');
  },
);

test('a helper that ran is never a policy block; its status is the cause', () => {
  const ran = classifyHelper(callCause('identity', 'fixture-helper.exe', { status: 4 }), 0);
  assert.equal(ran.record.outcome, 'helper_start_failed');
  assert.equal(ran.record.evidence, 'not_queried');
  assert.deepEqual(ran.record.cause, {
    ...fixtureCause,
    call: 'identity',
    code: null,
    errno: null,
    status: 4,
  });
  const stopped = classifyHelper(
    callCause('birth', 'fixture-helper.exe', {
      error: Object.assign(new Error('fixture timeout'), { code: 'ETIMEDOUT', errno: -4039 }),
      status: null,
      signal: 'SIGTERM',
      stderr: '\n  fixture first line  \nsecond\n',
    }),
    0,
  );
  assert.equal(stopped.record.evidence, 'not_queried');
  assert.equal(stopped.record.cause.detail, 'fixture first line');
  assert.equal(stopped.record.cause.signal, 'SIGTERM');
  // A diagnostic in any language, with any path, is kept as it was written.
  const localized = callCause('compile', 'fixture-cc', {
    status: 1,
    stderr: 'Fehler: Datei „C:\\Prüfung\\ä.cs“ nicht gefunden\n',
  });
  assert.equal(localized.detail, 'Fehler: Datei „C:\\Prüfung\\ä.cs“ nicht gefunden');
  // Control characters stay as escaped text, never drop the line.
  assert.equal(
    callCause('compile', 'fixture-cc', { status: 1, stderr: 'a\tb\u0007c' }).detail,
    'a\\u0009b\\u0007c',
  );
});

test('a job keeps its first helper failure in one record; later ones never replace it', (t) => {
  const folder = mkdtempSync(join(temporary(), 'temrax-first-cause-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const first = failure().record;
  const later = failure('policy_blocked').record;
  assert.equal(firstCause(folder), undefined);
  recordFirstCause(folder, first);
  recordFirstCause(folder, later);
  assert.deepEqual(firstCause(folder), first);
  // An unproven answer carries the recorded first failure, whatever failed in it.
  const unproven = withFirstCause(folder, {
    state: 'unconfirmed',
    reason: 'identity-unavailable',
    helper: later,
  } as State);
  assert.deepEqual(unproven.state === 'unconfirmed' && unproven.helper, first);
  assert.equal(unproven.state === 'unconfirmed' && unproven.policyBlocked, true);
  // An ending answer stays as it is; the record never decides a release.
  assert.deepEqual(withFirstCause(folder, { state: 'launch-failed' } as State), {
    state: 'launch-failed',
  });
  // A record not in its exact form proves nothing.
  const other = mkdtempSync(join(temporary(), 'temrax-first-cause-'));
  t.after(() => rmSync(other, { recursive: true, force: true }));
  writeFileSync(join(other, 'helper-failure'), JSON.stringify({ ...first, extra: 1 }));
  assert.equal(firstCause(other), undefined);
  const fresh = withFirstCause(other, { state: 'unconfirmed', reason: 'starting' } as State);
  assert.deepEqual(fresh, { state: 'unconfirmed', reason: 'starting' });
});

test(
  'Linux keeps no policy record: a helper that never started is helper_start_failed',
  { skip: process.platform === 'win32' },
  () => {
    const never = classifyHelper(
      callCause('compile', 'cc', {
        error: Object.assign(new Error('fixture'), { code: 'ENOENT', errno: -2 }),
      }),
      Date.now(),
    );
    assert.deepEqual(never.record, {
      outcome: 'helper_start_failed',
      cause: { ...fixtureCause, call: 'compile', executable: 'cc', code: 'ENOENT', errno: -2 },
      evidence: 'not_offered',
      policy: null,
    });
  },
);

// Runs `body` while `wevtutil.exe` answers with the given output or failure; every other program
// runs as it is.
function answeringLog<T>(answer: string | Error, body: () => T): T {
  const original = childProcess.execFileSync;
  childProcess.execFileSync = ((file: string, ...rest: unknown[]) => {
    if (!String(file).toLowerCase().endsWith('\\wevtutil.exe'))
      return (original as (...args: unknown[]) => unknown)(file, ...rest);
    if (answer instanceof Error) throw answer;
    return answer;
  }) as typeof original;
  syncBuiltinESMExports();
  try {
    return body();
  } finally {
    childProcess.execFileSync = original;
    syncBuiltinESMExports();
  }
}

test(
  'Windows names a policy block only on a record of exactly this file in the attempt',
  { skip: process.platform !== 'win32' },
  (t) => {
    const folder = mkdtempSync(join(temporary(), 'temrax-policy-'));
    t.after(() => rmSync(folder, { recursive: true, force: true }));
    const helper = join(folder, 'keeper.exe');
    writeFileSync(helper, 'fixture helper bytes');
    const flat = createHash('sha256').update('fixture helper bytes').digest('hex').toUpperCase();
    // The device path the operating system shows for the helper, and the same path on a volume
    // that does not hold it (the same file name and content elsewhere prove nothing).
    const device = devicePath(helper);
    const elsewhere = device.replace(/^\\Device\\[^\\]+/u, '\\Device\\HarddiskVolume64');
    const since = Date.now();
    const time = new Date(since + 10).toISOString();
    const never = callCause('birth', helper, {
      error: Object.assign(new Error('spawnSync fixture UNKNOWN'), {
        code: 'UNKNOWN',
        errno: -4094,
      }),
      status: null,
    });
    const cases: [string | Error, HelperFailureRecord['evidence'], number | null][] = [
      [blockEvent({ record: 41, time, file: device, flat }), 'recorded', 41],
      [blockEvent({ time, file: device.toUpperCase(), flat: flat.toLowerCase() }), 'recorded', 7],
      [
        blockEvent({ time, file: device.replace(/keeper\.exe$/u, 'other.exe'), flat }),
        'no_record',
        null,
      ],
      [blockEvent({ time, file: elsewhere, flat }), 'no_record', null],
      [blockEvent({ time, file: device, flat: 'CD'.repeat(32) }), 'no_record', null],
      // A record of the same file from just before the call proves nothing about this call.
      [
        blockEvent({ time: new Date(since - 1).toISOString(), file: device, flat }),
        'no_record',
        null,
      ],
      [blockEvent({ id: 3076, time, file: device, flat }), 'no_record', null],
      ['', 'no_record', null],
      [new Error('fixture: access denied'), 'unreadable', null],
    ];
    for (const [answer, evidence, record] of cases) {
      const classified = answeringLog(answer, () => classifyHelper(never, since).record);
      assert.equal(classified.evidence, evidence);
      assert.equal(
        classified.outcome,
        evidence === 'recorded' ? 'policy_blocked' : 'helper_start_failed',
      );
      assert.equal(classified.policy?.record ?? null, record);
      assert.deepEqual(classified.cause, never);
    }
    // A helper file that cannot be read proves nothing.
    assert.deepEqual(
      answeringLog(blockEvent({ time, file: device, flat }), () =>
        codeIntegrityBlock(join(folder, 'gone.exe'), since),
      ),
      { evidence: 'unreadable' },
    );
  },
);

// A fake supervisor for the release rule: `start` and the states it reports, counting cancels.
function fakeSupervisor(
  start: (slot: string, command: Command) => Promise<Ticket>,
  states: State[],
) {
  let cancels = 0;
  return {
    get cancels() {
      return cancels;
    },
    supervisor: {
      start,
      inspect(): State {
        return states.shift() ?? { state: 'unconfirmed', reason: 'fixture-exhausted' };
      },
      cancel(): State {
        cancels++;
        return states.shift() ?? { state: 'unconfirmed', reason: 'fixture-exhausted' };
      },
    },
  };
}

function slotFolder(t: import('node:test').TestContext) {
  const slot = mkdtempSync(join(temporary(), 'temrax-helper-release-'));
  t.after(() => rmSync(slot, { recursive: true, force: true }));
  return slot;
}
const command = (slot: string) => ({
  executable: process.execPath,
  cwd: slot,
  args: [],
  env: {},
  input: '',
});

test('release rule: a helper failure before any reservation is the failure; nothing is cancelled', async (t) => {
  const slot = slotFolder(t);
  for (const outcome of ['helper_start_failed', 'policy_blocked'] as const) {
    const thrown = failure(outcome);
    const fake = fakeSupervisor(async () => {
      throw thrown;
    }, []);
    await assert.rejects(executionWith(fake.supervisor, slot)(command(slot)), (error) => {
      assert.equal(error, thrown);
      assert.equal((error as HelperFailure).record.outcome, outcome);
      return true;
    });
    assert.equal(fake.cancels, 0);
  }
});

test('release rule: a reserved launch whose reservation is retired is the helper failure', async (t) => {
  const slot = slotFolder(t);
  const ticket = { slot, generation: 1, token: randomUUID() };
  const thrown = failure();
  for (const terminal of [{ state: 'launch-failed' }, { state: 'crash-cleanup' }] as State[]) {
    const fake = fakeSupervisor(async () => {
      throw new LaunchUnconfirmed(ticket, thrown);
    }, [terminal, terminal]);
    await assert.rejects(
      executionWith(fake.supervisor, slot)(command(slot)),
      (error) => error === thrown,
    );
  }
});

test('release rule: a reserved launch that may have started stays an unconfirmed end and is not waited out', async (t) => {
  const slot = slotFolder(t);
  const ticket = { slot, generation: 1, token: randomUUID() };
  const thrown = failure('policy_blocked');
  // A later call of the same helper failing too (for example its identity question).
  const later = new HelperFailure({
    ...thrown.record,
    outcome: 'helper_start_failed',
    cause: { ...fixtureCause, call: 'identity' },
  }).record;
  for (const pending of [
    { state: 'unconfirmed', reason: 'starting' },
    { state: 'stop-requested' },
    { state: 'reserved' },
    { state: 'unconfirmed', reason: 'identity-unavailable', helper: later },
  ] as State[]) {
    const fake = fakeSupervisor(async () => {
      throw new LaunchUnconfirmed(ticket, thrown);
    }, [pending, pending, pending]);
    await assert.rejects(executionWith(fake.supervisor, slot)(command(slot)), (error) => {
      assert.ok(error instanceof UnconfirmedEnd);
      // The launch's own failure, never the later call's.
      assert.deepEqual(error.helper, thrown.record);
      return true;
    });
    // Exactly one cancellation decides; no polling and no second request on the way out.
    assert.equal(fake.cancels, 1);
  }
});

test('release rule: a proven helper failure or an unconfirmed end is never replaced on the way out', async (t) => {
  const slot = slotFolder(t);
  const ticket = { slot, generation: 1, token: randomUUID() };
  const thrown = failure();
  const other = failure('policy_blocked').record;
  // The first cancellation proves the job cleaned up; a second one would answer otherwise.
  const proven = fakeSupervisor(async () => {
    throw new LaunchUnconfirmed(ticket, thrown);
  }, [
    { state: 'crash-cleanup' },
    { state: 'unconfirmed', reason: 'cleanup-pending', helper: other },
  ]);
  await assert.rejects(
    executionWith(proven.supervisor, slot)(command(slot)),
    (error) => error === thrown,
  );
  assert.equal(proven.cancels, 1);
  // An unconfirmed end keeps the cause it was raised with, whatever the closing cancel answers.
  const first = failure().record;
  const unproven = fakeSupervisor(
    async () => ticket,
    [
      { state: 'unconfirmed', reason: 'identity-unavailable', helper: first },
      { state: 'unconfirmed', reason: 'cleanup-pending', helper: other },
    ],
  );
  await assert.rejects(executionWith(unproven.supervisor, slot)(command(slot)), (error) => {
    assert.ok(error instanceof UnconfirmedEnd);
    assert.equal(error.helper, first);
    return true;
  });
});

test('release rule: an unconfirmed state the helper caused carries its cause', async (t) => {
  const slot = slotFolder(t);
  const ticket = { slot, generation: 1, token: randomUUID() };
  const record = failure().record;
  const unproven: State = { state: 'unconfirmed', reason: 'identity-unavailable', helper: record };
  const fake = fakeSupervisor(async () => ticket, [unproven, unproven, unproven]);
  await assert.rejects(executionWith(fake.supervisor, slot)(command(slot)), (error) => {
    assert.ok(error instanceof UnconfirmedEnd);
    assert.deepEqual(error.helper, record);
    return true;
  });
  // An earlier job the helper cannot judge refuses the start as occupied: unconfirmed, uncancelled.
  const occupied = fakeSupervisor(async () => {
    throw Object.assign(new Error('occupied'), { helper: record });
  }, []);
  await assert.rejects(executionWith(occupied.supervisor, slot)(command(slot)), (error) => {
    assert.ok(error instanceof UnconfirmedEnd);
    assert.deepEqual(error.helper, record);
    return true;
  });
  assert.equal(occupied.cancels, 0);
});

test('a confirmed end stays confirmed: an output fault after it cancels nothing; without it the end is requested', async (t) => {
  const slot = slotFolder(t);
  const ticket = { slot, generation: 1, token: randomUUID() };
  const incomplete: State = {
    state: 'confirmed-end',
    root: { pid: 17, created: 'fixture-birth' },
    exitCode: 0,
    output: 'incomplete',
    lostBytes: 3,
  };
  const confirmed = fakeSupervisor(
    async (_slot, input) => {
      input.capture!.closed();
      return ticket;
    },
    [incomplete, { state: 'unconfirmed', reason: 'identity-unavailable' }],
  );
  await assert.rejects(
    executionWith(confirmed.supervisor, slot)(command(slot)),
    (error) =>
      !(error instanceof UnconfirmedEnd) && (error as Error).message === 'output-incomplete',
  );
  assert.equal(confirmed.cancels, 0);
  // Twin: the state read fails before any end was confirmed: the end is requested once and stays
  // unconfirmed.
  const unread = fakeSupervisor(
    async () => ticket,
    [{ state: 'unconfirmed', reason: 'identity-unavailable' }],
  );
  unread.supervisor.inspect = () => {
    throw new Error('fixture: record read failed');
  };
  await assert.rejects(executionWith(unread.supervisor, slot)(command(slot)), UnconfirmedEnd);
  assert.equal(unread.cancels, 1);
});

test('release rule: an output failure after a settled launch never cancels again', async (t) => {
  const slot = slotFolder(t);
  const ticket = { slot, generation: 1, token: randomUUID() };
  const confirmed: State = {
    state: 'confirmed-end',
    root: { pid: 17, created: 'fixture-birth' },
    exitCode: 0,
    output: 'incomplete',
    lostBytes: 3,
  };
  const fake = fakeSupervisor(
    async (_slot, input) => {
      input.capture!.closed();
      throw new LaunchUnconfirmed(ticket, failure());
    },
    [confirmed, { state: 'unconfirmed', reason: 'identity-unavailable' }],
  );
  await assert.rejects(
    executionWith(fake.supervisor, slot)(command(slot)),
    (error) =>
      !(error instanceof UnconfirmedEnd) && (error as Error).message === 'output-incomplete',
  );
  assert.equal(fake.cancels, 1);
});

test('release rule: a confirmed end after a failed launch report is the job result', async (t) => {
  const slot = slotFolder(t);
  const ticket = { slot, generation: 1, token: randomUUID() };
  const terminal: State = {
    state: 'confirmed-end',
    root: { pid: 17, created: 'fixture-birth' },
    exitCode: 0,
    output: 'complete',
    lostBytes: 0,
  };
  const fake = fakeSupervisor(
    async (_slot, input) => {
      input.capture!.closed();
      throw new LaunchUnconfirmed(ticket, failure());
    },
    [terminal],
  );
  const result = await executionWith(fake.supervisor, slot)(command(slot));
  assert.equal(result.confirmedEnd, true);
  assert.equal(result.code, 0);
});
