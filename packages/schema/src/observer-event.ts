import version1 from '../observer-event-v1.schema.json' with { type: 'json' };
import version2 from '../observer-event-v2.schema.json' with { type: 'json' };
import version4 from '../observer-event-v4.schema.json' with { type: 'json' };
import version3 from '../observer-event-v3.schema.json' with { type: 'json' };
import { checkVersion2 } from './observer-event-v2.ts';
import { compileResultSchema, isRecord } from './schema.ts';
import { decodeJsonText, isUtcTimestamp, readSchemaVersion } from './json-text.ts';
import {
  ObserverEventRefusal,
  type HookRecordV2,
  type JournalEntry,
  type ObserverEvent,
  type ObserverEventOptions,
  type ObserverEventV1,
} from './observer-event-types.ts';

export * from './observer-event-types.ts';
export * from './observer-team.ts';
export * from './observation-timing.ts';

function compile(document: typeof version1 | typeof version2 | typeof version3) {
  return {
    event: compileResultSchema(document),
    entry: compileResultSchema({
      $schema: document.$schema,
      $defs: document.$defs,
      $ref: '#/$defs/journalEntry',
    }),
  };
}

const schemas = { 1: compile(version1), 2: compile(version2), 3: compile(version3) };
const hookRecord = compileResultSchema({
  $schema: version3.$schema,
  $defs: version3.$defs,
  $ref: '#/$defs/hookRecordV2',
});
type Version = keyof typeof schemas;
type Reader<T> = (text: string, options?: ObserverEventOptions) => T;
// One line of the inbox or journal; anything larger is not an observer record.
const maximumRecordLength = 64 * 1024;
const refuse = (code: ObserverEventRefusal['code']) => new ObserverEventRefusal(code);

function checkOptions(options: unknown): boolean {
  if (options === undefined) return false;
  if (
    !isRecord(options) ||
    Object.keys(options).some((key) => key !== 'freeText') ||
    (options.freeText !== undefined && typeof options.freeText !== 'boolean')
  )
    throw new TypeError('Unsupported observer event options');
  return options.freeText === true;
}

/** A staged marker has its own version, independent of the journal envelope. */
export function parseHookRecordV2(text: string): HookRecordV2 {
  const decoded = decodeJsonText(text, 4096, refuse);
  if (Buffer.byteLength(text) > 4096) throw refuse('invalid_document');
  readSchemaVersion(decoded, [2], refuse);
  if (!hookRecord(decoded)) throw refuse('invalid_document');
  const marker: HookRecordV2 = JSON.parse(text);
  if (!isUtcTimestamp(marker.at)) throw refuse('invalid_document');
  return marker;
}

// Rules the JSON Schema cannot state. All versions share the original clock checks.
function checkEvent(event: ObserverEvent, freeText: boolean): void {
  for (const time of [event.occurredAt, event.observedAt])
    if (time !== null && !isUtcTimestamp(time)) throw new ObserverEventRefusal('invalid_document');
  if (
    event.kind === 'usage' &&
    Object.values(event.payload.tokens).every((count) => count === null)
  )
    throw new ObserverEventRefusal('invalid_document');
  if (event.schemaVersion === 2) checkVersion2(event);
  if (Object.hasOwn(event.payload, 'note') && !freeText)
    throw new ObserverEventRefusal('free_text_refused');
}

function eventReader<V extends Version>(versions: readonly V[]) {
  return (text: string, options?: ObserverEventOptions) => {
    const freeText = checkOptions(options);
    const decoded = decodeJsonText(text, maximumRecordLength, refuse);
    const version = readSchemaVersion(decoded, versions, refuse);
    if (!schemas[version].event(decoded)) throw refuse('invalid_document');
    const event: Extract<ObserverEvent, { schemaVersion: V }> = JSON.parse(text);
    checkEvent(event, freeText);
    return event;
  };
}

function journalReader<V extends Version>(versions: readonly V[]) {
  return (text: string, options?: ObserverEventOptions) => {
    const freeText = checkOptions(options);
    const decoded = decodeJsonText(text, maximumRecordLength, refuse);
    const version = readSchemaVersion(decoded, versions, refuse);
    if (isRecord(decoded) && Object.hasOwn(decoded, 'event'))
      readSchemaVersion(decoded.event, versions, refuse);
    if (!schemas[version].entry(decoded)) throw refuse('invalid_document');
    const entry: Extract<JournalEntry, { schemaVersion: V }> = JSON.parse(text);
    if (!isUtcTimestamp(entry.recordedAt) || (entry.sequence === 0) !== (entry.previous === null))
      throw refuse('invalid_document');
    checkEvent(entry.event, freeText);
    return entry;
  };
}

// Keep the version 1 entry points for consumers that only understand the original kinds.
export const parseObserverEvent: Reader<ObserverEventV1> = eventReader([1]);
export const parseJournalEntry: Reader<Extract<JournalEntry, { schemaVersion: 1 }>> = journalReader(
  [1],
);

/** The previous mixed readers still flag a newer line as an unsupported version. */
export const readObserverEventThroughV2 = eventReader([1, 2]);
export const readJournalEntryThroughV2 = journalReader([1, 2]);

/** The current reader selects the closed schema of the exact version on each line. */
export const readObserverEvent: Reader<ObserverEvent> = eventReader([1, 2, 3]);
export const readJournalEntry: Reader<JournalEntry> = journalReader([1, 2, 3]);

// The only external references are the three frozen event documents. Dispatch on the
// exact nested version below, before JSON.parse can round a version or token count.
const privateSchema = {
  ...version4,
  $defs: { ...version4.$defs, observation: true },
};
const privateEvent = compileResultSchema(privateSchema);
const privateEntry = compileResultSchema({ ...privateSchema, $ref: '#/$defs/journalEntry' });

export interface ObserverEventV4 {
  readonly schemaVersion: 4;
  readonly context: { readonly account: string };
  readonly observation: ObserverEvent;
}
export interface JournalEntryV4 extends Omit<JournalEntry, 'schemaVersion' | 'event'> {
  readonly schemaVersion: 4;
  readonly event: ObserverEventV4;
}

function checkPrivateEvent(decoded: unknown): void {
  readSchemaVersion(decoded, [4], refuse);
  if (!isRecord(decoded) || !privateEvent(decoded)) throw refuse('invalid_document');
  const version = readSchemaVersion(decoded.observation, [1, 2, 3], refuse);
  if (!schemas[version].event(decoded.observation)) throw refuse('invalid_document');
}

export const readObserverEventV4: Reader<ObserverEventV4> = (text, options) => {
  checkPrivateEvent(decodeJsonText(text, maximumRecordLength, refuse));
  const event: ObserverEventV4 = JSON.parse(text);
  checkEvent(event.observation, checkOptions(options));
  return event;
};

export const readJournalEntryV4: Reader<JournalEntryV4> = (text, options) => {
  const decoded = decodeJsonText(text, maximumRecordLength, refuse);
  readSchemaVersion(decoded, [4], refuse);
  if (!isRecord(decoded)) throw refuse('invalid_document');
  checkPrivateEvent(decoded.event);
  if (!privateEntry(decoded)) throw refuse('invalid_document');
  const entry: JournalEntryV4 = JSON.parse(text);
  if (!isUtcTimestamp(entry.recordedAt) || (entry.sequence === 0) !== (entry.previous === null))
    throw refuse('invalid_document');
  checkEvent(entry.event.observation, checkOptions(options));
  return entry;
};
