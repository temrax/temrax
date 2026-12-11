// The job record `route`, `review run` and `doctor` write (schema version 2), and the scrubbing of the
// messages it keeps: every probe with its call, the probes that threw, the deny paths, the result.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { bundledCatalog } from '@temrax/pricing';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import {
  jobRecord,
  jobRecordPath,
  jobRecordText,
  probeCall,
  resultDigest,
  writeJobRecord,
} from '../src/job-record.ts';
import { PRICE_CATALOG } from '../src/job-run.ts';
import type { JobProbeEntry } from '../src/qualification.ts';
import { PROBE_MESSAGE_LIMIT } from '@temrax/router';
import { recordedMessage, scrubHome } from '../src/route.ts';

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
  provider: 'openai',
  profile: 'example-profile',
  model: 'example-model',
  effort: 'xhigh',
  passed: false,
  failed: ['attempt'],
  trace: null,
  outcome: null,
  diagnostic: null,
  call: null,
  qualification: 'failed',
  gap: { reason: 'version_call_failed', message: 'UnconfirmedEnd: end-unconfirmed' },
};

const DENY = { leftOut: ['key-file' as const], missing: [] };
const NONE = { leftOut: [], missing: [] };
const DIGEST = 'a'.repeat(64);
const JOB = 'example-job-1';
const THROWN = [
  {
    kind: 'probe_exception' as const,
    adapter: 'codex-cli',
    billing: 'subscription' as const,
    message: 'UnconfirmedEnd: end-unconfirmed',
  },
];

test('the job record is version 2 of its own kind, names its result, and its schema reader takes it', () => {
  const record = jobRecord({
    job: JOB,
    result: DIGEST,
    readConfinement: 'strict',
    probes: [ENTRY],
    probeExceptions: THROWN,
    deny: DENY,
  });
  const text = jobRecordText(record);
  assert.deepEqual(Object.keys(JSON.parse(text)), [
    'schemaVersion',
    'kind',
    'job',
    'result',
    'readConfinement',
    'probes',
    'probeExceptions',
    'deny',
  ]);
  const read = parseRouterJobRecord(text);
  assert.equal(read.schemaVersion, 2);
  assert.equal(read.kind, 'router-job-record');
  assert.equal(read.result, DIGEST);
  assert.deepEqual(read.probeExceptions, THROWN);
  assert.deepEqual(read.deny, DENY);
  assert.deepEqual(read.probes[0]!.gap, ENTRY.gap);
  // A job without a result file (doctor's probes) names none; the record is still read.
  const bare = parseRouterJobRecord(
    jobRecordText(
      jobRecord({
        job: JOB,
        result: null,
        readConfinement: 'non-strict',
        probes: [],
        probeExceptions: [],
        deny: NONE,
      }),
    ),
  );
  assert.equal(bare.result, null);
  assert.equal(bare.readConfinement, 'non-strict');
  assert.ok(text.endsWith('}\n'));
});

test('a probe call is recorded as an attempt is: usage, catalogue, API equivalent, and the paid amount or null', () => {
  // Usage with its cache parts gives an exact amount; without them only an upper bound.
  const usage = {
    input_tokens: 1000,
    output_tokens: 200,
    input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 },
  };
  const call = (billing: 'api' | 'subscription', model: string | null) =>
    probeCall({ call: { usage }, model, billing });
  // A catalogued model on the API: both amounts; on the subscription the paid amount is unknown.
  const model = 'gpt-6.2-sol';
  assert.ok(Object.hasOwn(bundledCatalog.models, model));
  const api = call('api', model)!;
  assert.deepEqual(api.usage, { inputTokens: 1000, outputTokens: 200 });
  assert.equal(api.priceCatalog, PRICE_CATALOG);
  assert.ok(api.apiEquivalentCostUsd !== null && api.apiEquivalentCostUsd > 0);
  assert.equal(api.amountPaidUsd, api.apiEquivalentCostUsd);
  const subscription = call('subscription', model)!;
  assert.equal(subscription.apiEquivalentCostUsd, api.apiEquivalentCostUsd);
  assert.equal(subscription.amountPaidUsd, null);
  const upper = probeCall({
    call: { usage: { input_tokens: 1000, output_tokens: 200 } },
    model,
    billing: 'api',
  })!;
  assert.ok(upper.apiEquivalentCostUsd !== null);
  assert.equal(upper.amountPaidUsd, null);
  // A model the catalogue does not know: no catalogue, no amount; never zero.
  assert.deepEqual(call('api', 'invented-unpriced-model'), {
    usage: { inputTokens: 1000, outputTokens: 200 },
    priceCatalog: null,
    apiEquivalentCostUsd: null,
    amountPaidUsd: null,
  });
  // A call whose usage the client did not report: nothing is known, nothing is zero.
  assert.deepEqual(probeCall({ call: { usage: null }, model, billing: 'api' }), {
    usage: null,
    priceCatalog: PRICE_CATALOG,
    apiEquivalentCostUsd: null,
    amountPaidUsd: null,
  });
  // No call at all: no call in the record.
  assert.equal(probeCall({ call: null, model, billing: 'api' }), null);
});

test('the job record goes beside the result unless --probe-record names a file, and a record that cannot be written is reported, never thrown (claim 7)', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-job-record-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = join(root, 'result.json');
  assert.equal(jobRecordPath(result, null), join(root, 'job-record.json'));
  assert.equal(jobRecordPath(result, join(root, 'named.json')), join(root, 'named.json'));
  const record = jobRecord({
    job: JOB,
    result: resultDigest('{}\n'),
    readConfinement: 'strict',
    probes: [ENTRY],
    probeExceptions: [],
    deny: NONE,
  });
  const file = join(root, 'job-record.json');
  assert.equal(writeJobRecord(file, record), true);
  assert.equal(readFileSync(file, 'utf8'), jobRecordText(record));
  // An existing file is never replaced, and a folder that does not exist takes nothing: both answer
  // false and leave everything as it was.
  writeFileSync(join(root, 'taken.json'), 'another writer\n');
  assert.equal(writeJobRecord(join(root, 'taken.json'), record), false);
  assert.equal(readFileSync(join(root, 'taken.json'), 'utf8'), 'another writer\n');
  assert.equal(writeJobRecord(join(root, 'missing', 'job-record.json'), record), false);
  // The digest is the result text's SHA-256, as the observer computes it over the file's bytes.
  assert.equal(
    resultDigest('{"a":1}\n'),
    createHash('sha256').update(Buffer.from('{"a":1}\n')).digest('hex'),
  );
});
