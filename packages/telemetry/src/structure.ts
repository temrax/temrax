// What the structure readings of the client sources share (REQ-OBS-018): the client version as an
// attribute, and the names of members outside a closed reading. A client version never decides
// what is read; a line is read by its members.
import { textOf } from './record.ts';

/** The version attribute of a line that names none, or names one the event schema cannot hold. */
export const NO_CLIENT_VERSION = 'unversioned';

// The event schema's version form; anything else is kept as no version, never refused.
const versionForm = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u;

/** The client version a holder names under `key`, as an event attribute only. */
export function clientVersionOf(holder: unknown, key: string): string {
  const version = textOf(holder, key);
  return version !== null && versionForm.test(version) ? version : NO_CLIENT_VERSION;
}

// A member name of the client's format, never a value: a name of another form is shown as one
// placeholder, so that no identifier a client writes as a key reaches the run facts.
const nameForm = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/u;

/** A member or line type name as the run facts may show it. */
export const memberName = (name: string): string => (nameForm.test(name) ? name : '(other)');

/** The members of `holder` the reading does not name, as `<prefix><name>`. */
export function outsideMembers(
  holder: Record<string, unknown>,
  allowed: ReadonlySet<string>,
  prefix = '',
): string[] {
  return Object.keys(holder)
    .filter((key) => !allowed.has(key))
    .map((key) => `${prefix}${memberName(key)}`);
}
