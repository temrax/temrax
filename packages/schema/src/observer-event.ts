import document from '../observer-event-v1.schema.json' with { type: 'json' };
import { compileResultSchema, isRecord } from './schema.ts';
import { decodeJsonText, isUtcTimestamp, readSchemaVersion } from './json-text.ts';
import {
  ObserverEventRefusal,
  type JournalEntry,
  type ObserverEvent,
  type ObserverEventOptions,
} from './observer-event-types.ts';

export * from './observer-event-types.ts';

const matchesEvent = compileResultSchema(document);
const matchesJournalEntry = compileResultSchema({
  $schema: document.$schema,
  $defs: document.$defs,
  $ref: '#/$defs/journalEntry',
});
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

// Rules the JSON Schema cannot state. They apply to every reader of version 1.
function checkEvent(event: ObserverEvent, freeText: boolean): void {
  for (const time of [event.occurredAt, event.observedAt])
    if (time !== null && !isUtcTimestamp(time)) throw new ObserverEventRefusal('invalid_document');
  if (
    event.kind === 'usage' &&
    Object.values(event.payload.tokens).every((count) => count === null)
  )
    throw new ObserverEventRefusal('invalid_document');
  if (Object.hasOwn(event.payload, 'note') && !freeText)
    throw new ObserverEventRefusal('free_text_refused');
}

/** Reads one observer event. The observer excludes a refused record and reports a gap. */
export function parseObserverEvent(text: string, options?: ObserverEventOptions): ObserverEvent {
  const freeText = checkOptions(options);
  const decoded = decodeJsonText(text, maximumRecordLength, refuse);
  readSchemaVersion(decoded, [1], refuse);
  if (!matchesEvent(decoded)) throw new ObserverEventRefusal('invalid_document');
  const event: ObserverEvent = JSON.parse(text);
  checkEvent(event, freeText);
  return event;
}

/** Reads one journal entry, including the event it wraps. */
export function parseJournalEntry(text: string, options?: ObserverEventOptions): JournalEntry {
  const freeText = checkOptions(options);
  const decoded = decodeJsonText(text, maximumRecordLength, refuse);
  readSchemaVersion(decoded, [1], refuse);
  if (isRecord(decoded) && Object.hasOwn(decoded, 'event'))
    readSchemaVersion(decoded.event, [1], refuse);
  if (!matchesJournalEntry(decoded)) throw new ObserverEventRefusal('invalid_document');
  const entry: JournalEntry = JSON.parse(text);
  if (!isUtcTimestamp(entry.recordedAt) || (entry.sequence === 0) !== (entry.previous === null))
    throw new ObserverEventRefusal('invalid_document');
  checkEvent(entry.event, freeText);
  return entry;
}
