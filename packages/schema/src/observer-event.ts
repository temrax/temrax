import version1 from '../observer-event-v1.schema.json' with { type: 'json' };
import version2 from '../observer-event-v2.schema.json' with { type: 'json' };
import { checkVersion2 } from './observer-event-v2.ts';
import { compileResultSchema, isRecord } from './schema.ts';
import { decodeJsonText, isUtcTimestamp, readSchemaVersion } from './json-text.ts';
import {
  ObserverEventRefusal,
  type JournalEntry,
  type ObserverEvent,
  type ObserverEventOptions,
  type ObserverEventV1,
} from './observer-event-types.ts';

export * from './observer-event-types.ts';

function compile(document: typeof version1 | typeof version2) {
  return {
    event: compileResultSchema(document),
    entry: compileResultSchema({
      $schema: document.$schema,
      $defs: document.$defs,
      $ref: '#/$defs/journalEntry',
    }),
  };
}

const schemas = { 1: compile(version1), 2: compile(version2) };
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

// Rules the JSON Schema cannot state. Both versions share the original checks.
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

/** The current reader selects the closed schema of the exact version on each line. */
export const readObserverEvent: Reader<ObserverEvent> = eventReader([1, 2]);
export const readJournalEntry: Reader<JournalEntry> = journalReader([1, 2]);
