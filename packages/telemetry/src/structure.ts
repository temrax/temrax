// What the structure readings of the client sources share (REQ-OBS-018): the client version as an
// attribute, the closed reading of a holder's members, the names of members outside it, and a
// record identity that no version decides. A client version never decides what is read.
import { ObserverEventRefusal, parseObserverEvent } from '@temrax/schema/observer-event';
import { sha256, textOf } from './record.ts';

/** The version attribute of a line that names none, or names one the event schema cannot hold. */
export const NO_CLIENT_VERSION = 'unversioned';

// A version the event reader accepts as `source.formatVersion`: its form and its secret checks.
const accepted = new Map<string, boolean>();
function isAcceptedVersion(version: string): boolean {
  let known = accepted.get(version);
  if (known === undefined) {
    try {
      parseObserverEvent(
        JSON.stringify({
          schemaVersion: 1,
          kind: 'gap',
          eventId: '0'.repeat(64),
          occurredAt: null,
          observedAt: '2000-01-01T00:00:00Z',
          stream: 'operational',
          source: { adapter: 'version-check', adapterVersion: 1, formatVersion: version },
          context: {},
          payload: { dimension: 'source', reason: 'invalid_record', records: 1 },
        }),
      );
      known = true;
    } catch (error) {
      if (!(error instanceof ObserverEventRefusal)) throw error;
      known = false;
    }
    if (accepted.size < 1024) accepted.set(version, known);
  }
  return known;
}

/** The client version a holder names under `key`, as an event attribute only. */
export function clientVersionOf(holder: unknown, key: string): string {
  const version = textOf(holder, key);
  return version !== null && isAcceptedVersion(version) ? version : NO_CLIENT_VERSION;
}

// A member or line type name as the run facts may show it, never a value: a key of a plain name
// form is a name of the client's format; anything else is shown as one placeholder.
const nameForm = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;
const memberName = (name: string): string => (nameForm.test(name) ? name : OTHER);

/** The placeholder for a name that is no plain member name, and for every line type value. */
export const OTHER = '(other)';

/** Whether a value holds no number at any depth: it can carry no count. */
export function isNumberFree(value: unknown): boolean {
  if (typeof value === 'number') return false;
  if (Array.isArray(value)) return value.every(isNumberFree);
  if (typeof value === 'object' && value !== null) return Object.values(value).every(isNumberFree);
  return true;
}

/**
 * The members of `holder` outside a closed reading, as `<prefix><name>`: a member the reading does
 * not name, and a member it names as free of counts (`countFree`) that holds a number.
 */
export function outsideMembers(
  holder: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix = '',
  countFree: ReadonlySet<string> = new Set(),
): string[] {
  return Object.keys(holder)
    .filter((key) => !allowed.has(key) || (countFree.has(key) && !isNumberFree(holder[key])))
    .map((key) => `${prefix}${memberName(key)}`);
}

/** Whether `holder` lies inside the closed reading `outsideMembers` describes. */
export const isInside = (
  holder: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  countFree: ReadonlySet<string> = new Set(),
): boolean => outsideMembers(holder, allowed, '', countFree).length === 0;

/**
 * The identity of a record whose reading failed: the SHA-256 of its documents with the version
 * members the source names taken out, so that a record differing only in a client version keeps
 * the identity, and so the id, of its gap.
 */
export function versionFreeIdentity(
  documents: readonly (Record<string, unknown> | null)[],
  withoutVersion: (document: Record<string, unknown>) => Record<string, unknown>,
): string {
  return sha256(
    documents
      .map((document) => (document === null ? 'null' : JSON.stringify(withoutVersion(document))))
      .join('\n'),
  );
}
