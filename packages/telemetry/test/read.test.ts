// The reader's contract for any adapter: for a versioned format only a listed version is decoded,
// a structure reading compares none, and every failure is a gap event, never zero and never a block.
import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  StructureTelemetrySource,
  TelemetryContext,
  VersionedTelemetrySource,
} from '@temrax/core/observation';
import { readTelemetryRecord, type ReadingContext } from '../src/index.ts';
import { eventsOf, gapsOf, kindsOf, observedAt, recordOf, session, telemetry } from './support.ts';

const record = recordOf('{"example":true}');

function usageLine(overrides: Record<string, unknown> = {}) {
  const { context = { ...telemetry.context, client: 'example' }, ...rest } = overrides;
  return JSON.stringify({
    schemaVersion: 1,
    kind: 'usage',
    eventId: 'a'.repeat(64),
    occurredAt: null,
    observedAt,
    stream: 'operational',
    source: { adapter: 'example-source', adapterVersion: 3, formatVersion: '7' },
    context,
    payload: {
      provider: 'example',
      model: 'example-model',
      billing: null,
      tokens: { input: 5, cachedInput: null, cacheWrite: null, output: 1, reasoning: null },
    },
    ...rest,
  });
}

function source(
  behaviour: Partial<VersionedTelemetrySource>,
): VersionedTelemetrySource & { decoded: number } {
  const stub = {
    adapter: 'example-source',
    adapterVersion: 3,
    reading: 'versioned' as const,
    formatVersions: ['7'],
    decoded: 0,
    observeVersion: () => '7',
    decode() {
      stub.decoded++;
      return [usageLine()];
    },
    ...behaviour,
  };
  return stub;
}

const gap = (reason: string, formatVersion: string | null) => ({
  dimension: 'source',
  reason,
  records: 1,
  formatVersion,
});

test('a listed version is decoded and its valid lines pass unchanged', () => {
  const lines = readTelemetryRecord(source({}), record, telemetry);
  assert.deepEqual(lines, [usageLine()]);
});

test('an unlisted version is one gap and is never decoded, never a zero usage', () => {
  for (const version of ['8', '7.0', ' 7', '07']) {
    const stub = source({ observeVersion: () => version });
    const lines = readTelemetryRecord(stub, record, telemetry);
    assert.equal(stub.decoded, 0, version);
    assert.deepEqual(kindsOf(lines), ['gap'], version);
    const expected = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/u.test(version) ? version : null;
    assert.deepEqual(gapsOf(lines), [gap('unknown_format_version', expected)], version);
  }
});

test('an unobservable version is a gap without a version', () => {
  const stub = source({ observeVersion: () => null });
  assert.deepEqual(gapsOf(readTelemetryRecord(stub, record, telemetry)), [
    gap('unknown_format_version', null),
  ]);
  assert.equal(stub.decoded, 0);
});

test('a record the adapter refuses or a throwing decoder is an invalid-record gap', () => {
  const unreadable = source({
    observeVersion: () => {
      throw new Error('unreadable');
    },
  });
  assert.deepEqual(gapsOf(readTelemetryRecord(unreadable, record, telemetry)), [
    gap('invalid_record', null),
  ]);
  const throwing = source({
    decode: () => {
      throw new Error('decoder failure');
    },
  });
  assert.deepEqual(gapsOf(readTelemetryRecord(throwing, record, telemetry)), [
    gap('invalid_record', '7'),
  ]);
  const notAList = source({ decode: () => 'not a list' as unknown as string[] });
  assert.deepEqual(gapsOf(readTelemetryRecord(notAList, record, telemetry)), [
    gap('invalid_record', '7'),
  ]);
});

test('each line that is not a valid event of this adapter and read becomes a gap; the others stay', () => {
  const refused = [
    '{"not":"an event"}',
    usageLine({
      payload: { provider: 'example', model: 'example-model', billing: null, tokens: {} },
    }),
    usageLine({ source: { adapter: 'other-source', adapterVersion: 3, formatVersion: '7' } }),
    usageLine({ source: { adapter: 'example-source', adapterVersion: 4, formatVersion: '7' } }),
    usageLine({ source: { adapter: 'example-source', adapterVersion: 3, formatVersion: '8' } }),
    usageLine({ stream: 'evaluation' }),
    usageLine({ observedAt: '2030-01-02T03:04:06.000Z' }),
    usageLine({ context: { ...telemetry.context, delivery: 'other-delivery' } }),
    usageLine({ context: { delivery: 'example-delivery-7', run: 'example-run-7' } }),
    usageLine({ context: { ...telemetry.context, role: 'example-role' } }),
    42,
  ];
  const stub = source({ decode: () => [usageLine(), ...refused] as string[] });
  const lines = readTelemetryRecord(stub, record, telemetry);
  assert.equal(lines.length, 1 + refused.length);
  assert.equal(lines[0], usageLine());
  assert.deepEqual(
    gapsOf(lines.slice(1)),
    refused.map(() => gap('invalid_record', '7')),
  );
  const ids = eventsOf(lines).map((event) => event.eventId);
  assert.equal(new Set(ids).size, ids.length, 'one id per gap place');
});

test('gaps keep the caller attribution and are the same on a second read', () => {
  const stub = source({ observeVersion: () => '9' });
  const first = readTelemetryRecord(stub, record, telemetry);
  assert.deepEqual(first, readTelemetryRecord(stub, record, telemetry));
  const [event] = eventsOf(first);
  assert.deepEqual(event!.context, telemetry.context);
  assert.equal(event!.occurredAt, null);
  assert.equal(event!.observedAt, observedAt);
  assert.notEqual(
    event!.eventId,
    eventsOf(readTelemetryRecord(stub, recordOf('{"example":false}'), telemetry))[0]!.eventId,
  );
});

test('an invalid caller context is refused before the record is read', () => {
  const contexts: TelemetryContext[] = [
    { ...telemetry, context: { session: 'raw-session-id' } },
    { ...telemetry, context: { ...telemetry.context, path: 'example' } as never },
    { ...telemetry, observedAt: 'yesterday' },
    { ...telemetry, stream: 'example' as never },
  ];
  for (const context of contexts) {
    let observed = 0;
    const stub = source({
      observeVersion: () => {
        observed++;
        return '7';
      },
    });
    assert.throws(() => readTelemetryRecord(stub, record, context), TypeError);
    assert.equal(observed, 0);
  }
  assert.throws(
    () => readTelemetryRecord(source({}), { bytes: 'text' } as never, telemetry),
    TypeError,
  );
  assert.throws(
    () => readTelemetryRecord(source({ adapter: 'Not A Key' }), record, telemetry),
    TypeError,
  );
  assert.equal(session.length, 64);
});

test('a decoder cannot change the attribution it is checked against, nor the caller object', () => {
  const caller = {
    stream: 'operational' as const,
    observedAt,
    context: { delivery: 'example-delivery-7', run: 'example-run-7', session },
  };
  const redirected = { ...caller.context, client: 'example', delivery: 'example-delivery-8' };
  const mutating = source({
    decode(_record, _version, given) {
      (given.context as { delivery?: string }).delivery = 'example-delivery-8';
      return [usageLine({ context: redirected })];
    },
  });
  assert.deepEqual(gapsOf(readTelemetryRecord(mutating, record, caller)), [
    gap('invalid_record', '7'),
  ]);
  const rebuilding = source({
    decode(_record, _version, given) {
      Object.assign(given, { context: redirected });
      return [usageLine({ context: redirected })];
    },
  });
  assert.deepEqual(gapsOf(readTelemetryRecord(rebuilding, record, caller)), [
    gap('invalid_record', '7'),
  ]);
  const returning = source({ decode: () => [usageLine({ context: redirected })] });
  assert.deepEqual(gapsOf(readTelemetryRecord(returning, record, caller)), [
    gap('invalid_record', '7'),
  ]);
  assert.equal(caller.context.delivery, 'example-delivery-7');
});

// A structure reading (REQ-OBS-018): the adapter lists no version and the reader compares none.
function structure(
  decode: StructureTelemetrySource['decode'],
): StructureTelemetrySource & { decoded: number } {
  const stub = {
    adapter: 'example-source',
    adapterVersion: 3,
    reading: 'structure' as const,
    decoded: 0,
    decode(...args: Parameters<StructureTelemetrySource['decode']>) {
      stub.decoded++;
      return decode(...args);
    },
  };
  return stub;
}

test('a structure reading admits each line whatever client version it names; no version is compared', () => {
  const lines = [
    usageLine(),
    usageLine({
      eventId: 'b'.repeat(64),
      source: { adapter: 'example-source', adapterVersion: 3, formatVersion: '9.8.7' },
    }),
  ];
  const read = readTelemetryRecord(
    structure(() => lines),
    record,
    telemetry,
  );
  assert.deepEqual(read, lines);
  // Twin: a line of another adapter or adapter version is still a gap, without a version.
  const other = usageLine({
    source: { adapter: 'example-source', adapterVersion: 4, formatVersion: '7' },
  });
  assert.deepEqual(
    gapsOf(
      readTelemetryRecord(
        structure(() => [other]),
        record,
        telemetry,
      ),
    ),
    [gap('invalid_record', null)],
  );
});

test('a structure reading names the old gaps it can read now, only when all of it is admitted', () => {
  const namedWith = (line: string) => {
    const readable = new Set<string>();
    const naming = structure((_, context: ReadingContext) => {
      context.readable?.add('c'.repeat(64));
      return [line];
    });
    readTelemetryRecord(naming, record, { ...telemetry, readable });
    return [...readable];
  };
  assert.deepEqual(namedWith(usageLine()), ['c'.repeat(64)]);
  assert.deepEqual(namedWith('{'), []);
});

test('a structure reading reports the member names of lines outside it, even when it fails', () => {
  const names: (readonly string[])[] = [];
  const outside = (members: readonly string[]) => names.push(members);
  readTelemetryRecord(
    structure((_record, _context, report) => {
      report(['example_member']);
      report(['first', 42 as unknown as string, 'second']);
      return [usageLine()];
    }),
    record,
    telemetry,
    outside,
  );
  assert.deepEqual(names, [['example_member'], ['first', 'second']]);
  // A throwing decoder is one invalid-record gap; what it reported before still reaches the caller.
  names.length = 0;
  const lines = readTelemetryRecord(
    structure((_record, _context, report) => {
      report(['example_member']);
      throw new Error('decoder failure');
    }),
    record,
    telemetry,
    outside,
  );
  assert.deepEqual(gapsOf(lines), [gap('invalid_record', null)]);
  assert.deepEqual(names, [['example_member']]);
  // Without a caller to tell, the reading is the same.
  assert.deepEqual(
    readTelemetryRecord(
      structure((_record, _context, report) => {
        report(['example_member']);
        return [usageLine()];
      }),
      record,
      telemetry,
    ),
    [usageLine()],
  );
});
