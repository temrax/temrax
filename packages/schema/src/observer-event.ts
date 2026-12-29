import version5 from '../observer-event-v5.schema.json' with { type: 'json' };
import version6 from '../observer-event-v6.schema.json' with { type: 'json' };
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

function compile(document: typeof version1 | typeof version2 | typeof version3 | typeof version5) {
  return {
    event: compileResultSchema(document),
    entry: compileResultSchema({
      $schema: document.$schema,
      $defs: document.$defs,
      $ref: '#/$defs/journalEntry',
    }),
  };
}

const schemas = {
  1: compile(version1),
  2: compile(version2),
  3: compile(version3),
  5: compile(version5),
};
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
    const version = observerVersion(decoded, versions);
    if (isRecord(decoded) && Object.hasOwn(decoded, 'event'))
      observerVersion(decoded.event, versions);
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
export const readObserverEvent: Reader<ObserverEvent> = eventReader([1, 2, 3, 5]);
export const readJournalEntry: Reader<JournalEntry> = journalReader([1, 2, 3, 5]);

// Resolve the external observation reference by exact version before JSON.parse.
function privateValidators(document: typeof version4 | typeof version6) {
  const schema = { ...document, $defs: { ...document.$defs, observation: true } };
  return {
    event: compileResultSchema(schema),
    entry: compileResultSchema({ ...schema, $ref: '#/$defs/journalEntry' }),
  };
}
const wrappers = { 4: privateValidators(version4), 6: privateValidators(version6) };

// Private envelopes and ordinary observations share version numbers. A version
// from the wrong family still fails, but updating cannot fix a mismatched pair.
const knownVersions = [...Object.keys(schemas), ...Object.keys(wrappers)].map(Number);
export class UnknownObserverVersion extends ObserverEventRefusal {}

function observerVersion<V extends number>(document: unknown, allowed: readonly V[]): V {
  try {
    return readSchemaVersion(document, allowed, refuse);
  } catch (error) {
    if (error instanceof ObserverEventRefusal && error.code === 'unsupported_version') {
      readSchemaVersion(document, knownVersions, (code) => new UnknownObserverVersion(code));
    }
    throw error;
  }
}

type PrivateVersion = keyof typeof wrappers;
interface PrivateEvent<V extends PrivateVersion> {
  readonly schemaVersion: V;
  readonly context: { readonly account: string };
  readonly observation: Extract<ObserverEvent, { schemaVersion: V extends 4 ? 1 | 2 | 3 : 5 }>;
}
interface PrivateEntry<V extends PrivateVersion> extends Omit<
  JournalEntry,
  'schemaVersion' | 'event'
> {
  readonly schemaVersion: V;
  readonly event: PrivateEvent<V>;
}
export type ObserverEventV4 = PrivateEvent<4>;
export type JournalEntryV4 = PrivateEntry<4>;
export type ObserverEventV6 = PrivateEvent<6>;
export type JournalEntryV6 = PrivateEntry<6>;

function checkPrivateEvent(decoded: unknown, allowed: readonly PrivateVersion[]) {
  const wrapper = observerVersion(decoded, allowed);
  if (!isRecord(decoded) || !wrappers[wrapper].event(decoded)) throw refuse('invalid_document');
  const version = observerVersion(
    decoded.observation,
    wrapper === 4 ? ([1, 2, 3] as const) : ([5] as const),
  );
  if (!schemas[version].event(decoded.observation)) throw refuse('invalid_document');
}
function privateReader<V extends PrivateVersion>(version: V): Reader<PrivateEvent<V>> {
  return (text, options) => {
    checkPrivateEvent(decodeJsonText(text, maximumRecordLength, refuse), [version]);
    const event: PrivateEvent<V> = JSON.parse(text);
    checkEvent(event.observation, checkOptions(options));
    return event;
  };
}
function privateJournalReader<V extends PrivateVersion>(
  allowed: readonly V[],
): Reader<PrivateEntry<V>> {
  return (text, options) => {
    const decoded = decodeJsonText(text, maximumRecordLength, refuse);
    const version = observerVersion(decoded, allowed);
    if (!isRecord(decoded)) throw refuse('invalid_document');
    checkPrivateEvent(decoded.event, [version]);
    if (!wrappers[version].entry(decoded)) throw refuse('invalid_document');
    const entry: PrivateEntry<V> = JSON.parse(text);
    if (!isUtcTimestamp(entry.recordedAt) || (entry.sequence === 0) !== (entry.previous === null))
      throw refuse('invalid_document');
    checkEvent(entry.event.observation, checkOptions(options));
    return entry;
  };
}
export const readObserverEventV4 = privateReader(4);
export const readObserverEventV6 = privateReader(6);
export const readJournalEntryV4 = privateJournalReader([4]);
export const readJournalEntryV6 = privateJournalReader([6]);
export const readPrivateJournalEntry = privateJournalReader([4, 6]);
