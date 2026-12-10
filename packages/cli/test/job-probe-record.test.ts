// The probe record `route` writes: the probe record of every job, with each probe that threw
// recorded after the probes, with its message.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { probeRecordText } from '../src/probe.ts';
import type { JobProbeEntry } from '../src/qualification.ts';
import { PROBE_MESSAGE_LIMIT } from '@temrax/router';
import {
  jobProbeRecordText,
  recordedMessage,
  scrubHome,
  writeJobProbeRecord,
} from '../src/route.ts';
import { denyLeftOutRoles } from '../src/job-run.ts';

const KEY = ['invented', 'route', 'key', 'value', '0042'].join('-');
// Invented home folders, built at run time from their parts.
const PROFILES = ['Us', 'ers'].join('');
const path = (separator: string, ...parts: string[]) => parts.join(separator);
const WINDOWS_HOME = path('\\', 'C:', PROFILES, 'example');
const POSIX_HOME = path('/', '', 'home', 'example');

test('the home folder is written as ~ on Windows in any letter case and with either separator', () => {
  for (const spelled of [
    WINDOWS_HOME,
    path('/', 'C:', PROFILES, 'example'),
    path('\\', 'c:', PROFILES.toLowerCase(), 'EXAMPLE'),
    `${path('\\', 'C:', PROFILES)}/example`,
  ])
    assert.equal(
      scrubHome(`spawn ${spelled}\\private\\codex.exe ENOENT`, WINDOWS_HOME, 'win32'),
      'spawn ~\\private\\codex.exe ENOENT',
    );
  // Regular-expression characters in the home folder are taken literally.
  const dotted = path('\\', 'C:', PROFILES, 'a.b+c');
  assert.equal(scrubHome(`at ${dotted}\\x`, dotted, 'win32'), 'at ~\\x');
  const other = `at ${path('\\', 'C:', PROFILES, 'aXb+c')}\\x`;
  assert.equal(scrubHome(other, dotted, 'win32'), other);
  // On POSIX the letter case counts, as it does for the file system.
  const upper = POSIX_HOME.toUpperCase();
  assert.equal(scrubHome(`${POSIX_HOME}/a ${upper}/b`, POSIX_HOME, 'linux'), `~/a ${upper}/b`);
  assert.equal(scrubHome('text', '', 'linux'), 'text');
});

test('a recorded message is redacted before it is cut, and withheld when the keys cannot be read', () => {
  const shouted = path('/', 'C:', PROFILES.toUpperCase(), 'example');
  // A key that straddles the cut is still redacted whole.
  const straddling = `${'x'.repeat(PROBE_MESSAGE_LIMIT - 5)}${KEY} at ${shouted}/y`;
  const recorded = recordedMessage(straddling, () => [KEY], WINDOWS_HOME, 'win32');
  assert.equal(recorded.length, PROBE_MESSAGE_LIMIT);
  assert.ok(!recorded.includes(KEY.slice(0, 5)));
  assert.equal(
    recordedMessage(`Error: ${KEY} in ${shouted}/y`, () => [KEY, ''], WINDOWS_HOME, 'win32'),
    'Error: [REDACTED] in ~/y',
  );
  assert.equal(
    recordedMessage(
      `Error: ${KEY}`,
      () => {
        throw new Error('key file refused');
      },
      WINDOWS_HOME,
      'win32',
    ),
    'message withheld: the keys for its redaction could not be read',
  );
});

const ENTRY: JobProbeEntry = {
  channel: 'codex-cli',
  billing: 'subscription',
  model: 'example-model',
  effort: 'xhigh',
  passed: false,
  failed: ['attempt'],
  trace: null,
  qualification: 'failed',
  gap: { reason: 'version_call_failed', message: 'UnconfirmedEnd: end-unconfirmed' },
};

const LEFT_OUT = [
  { channel: 'codex-cli', billing: 'subscription' as const, roles: ['key-file' as const] },
];

test('the job probe record keeps the probe record and adds the probes that threw and the deny rules left out, in order', () => {
  const thrown = [
    {
      kind: 'probe_exception' as const,
      adapter: 'codex-cli',
      billing: 'subscription' as const,
      message: 'UnconfirmedEnd: end-unconfirmed',
    },
  ];
  const record = JSON.parse(jobProbeRecordText([ENTRY], 'strict', thrown, LEFT_OUT)) as Record<
    string,
    unknown
  >;
  assert.deepEqual(Object.keys(record), [
    'schemaVersion',
    'readConfinement',
    'probes',
    'probeExceptions',
    'denyLeftOut',
  ]);
  const { probeExceptions, denyLeftOut, ...rest } = record;
  assert.deepEqual(rest, JSON.parse(probeRecordText([ENTRY], 'strict')));
  assert.deepEqual(probeExceptions, thrown);
  assert.deepEqual(denyLeftOut, LEFT_OUT);
  assert.deepEqual((record.probes as JobProbeEntry[])[0]!.gap, ENTRY.gap);
  assert.deepEqual(JSON.parse(jobProbeRecordText([], 'non-strict', [], [])), {
    schemaVersion: 1,
    readConfinement: 'non-strict',
    probes: [],
    probeExceptions: [],
    denyLeftOut: [],
  });
  assert.ok(jobProbeRecordText([], 'strict', [], []).endsWith('}\n'));
});

test('the probe record writer of route and review run writes the job record to a new file only', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-job-probe-record-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const thrown = [
    {
      kind: 'probe_exception' as const,
      adapter: 'claude-cli',
      billing: 'subscription' as const,
      message: 'Error: [REDACTED] in ~/y',
    },
  ];
  // Every part of the job reaches the file: the read confinement as given, the probes and the
  // probes that threw, with their messages as the job recorded them.
  for (const [confinement, probes, exceptions, leftOut] of [
    ['non-strict', [ENTRY], thrown, LEFT_OUT],
    ['strict', [], [], []],
  ] as const) {
    const file = join(root, `record-${confinement}.json`);
    writeJobProbeRecord(
      file,
      { probes, probeExceptions: exceptions, denyLeftOut: leftOut },
      confinement,
    );
    assert.equal(
      readFileSync(file, 'utf8'),
      jobProbeRecordText(probes, confinement, exceptions, leftOut),
    );
    const record = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    assert.equal(record.readConfinement, confinement);
    assert.deepEqual(record.probeExceptions, exceptions);
    assert.deepEqual(record.denyLeftOut, leftOut);
  }
  // A file that exists by the time of the write is never replaced: the write throws.
  const taken = join(root, 'taken.json');
  writeFileSync(taken, 'another writer\n');
  assert.throws(
    () =>
      writeJobProbeRecord(
        taken,
        { probes: [ENTRY], probeExceptions: thrown, denyLeftOut: [] },
        'strict',
      ),
    (error: NodeJS.ErrnoException) => error.code === 'EEXIST',
  );
  assert.equal(readFileSync(taken, 'utf8'), 'another writer\n');
});

test('a left-out deny path is recorded by its role in the job, never by its path', () => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const at = (...parts: string[]) => [sep === '\\' ? 'C:' : '', 'job', ...parts].join(sep);
  const named = [
    [at('repository'), 'repository'],
    [at('keys.env'), 'key-file'],
    [at('probe-x', 'b'), 'probe-folder'],
    [at('config'), 'config-folder'],
    // The key file again as a credential file: its first role holds.
    [at('keys.env'), 'credential'],
    [at('auth.json'), 'credential'],
    [at('configured'), 'configured'],
  ] as const;
  const entries = denyLeftOutRoles(
    [
      {
        channel: 'codex-cli',
        billing: 'subscription',
        // As the read profile writes a path: without a trailing separator.
        paths: [at('keys.env'), at('probe-x', 'b'), at('configured'), at('unnamed')],
      },
      { channel: 'codex-cli', billing: 'subscription', paths: [at('auth.json')] },
    ],
    [...named, [`${at('config')}${sep}`, 'configured']],
  );
  assert.deepEqual(entries, [
    {
      channel: 'codex-cli',
      billing: 'subscription',
      roles: ['key-file', 'probe-folder', 'configured', 'other'],
    },
    { channel: 'codex-cli', billing: 'subscription', roles: ['credential'] },
  ]);
  assert.ok(!JSON.stringify(entries).includes('job'));
  assert.deepEqual(denyLeftOutRoles([], named), []);
  // A configured path written with a trailing separator is the same path.
  assert.deepEqual(
    denyLeftOutRoles(
      [{ channel: 'codex-cli', billing: 'subscription', paths: [at('extra')] }],
      [[`${at('extra')}${sep}${sep}`, 'configured']],
    )[0]!.roles,
    ['configured'],
  );
});
