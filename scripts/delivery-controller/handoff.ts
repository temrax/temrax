// A handoff from outside: read exactly, stored durably, acknowledged after that and not before.
import { parseExactJson } from '../ci/exact-json.ts';
import type { Journal } from './journal.ts';
import { ControllerRefusal, POLICY_VERSION, type Handoff } from './model.ts';

const COMMIT = /^[0-9a-f]{40}$/;
const BRANCH = /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
/** Names and references: one short line of printable ASCII. */
export const LINE = /^[ -~]{1,200}$/;
const MOST_ENTRIES = 50;

export type Fields = Readonly<Record<string, unknown>>;

export const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
export const matches =
  (pattern: RegExp) =>
  (value: unknown): boolean =>
    typeof value === 'string' && pattern.test(value);
export const listOf =
  (check: (value: unknown) => boolean) =>
  (value: unknown): boolean =>
    Array.isArray(value) && value.length <= MOST_ENTRIES && value.every(check);

export type Checks = Readonly<Record<string, (value: unknown) => boolean>>;

export function hasExactly(value: unknown, checks: Checks): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const fields = value as Fields;
  return (
    Object.keys(fields).every((key) => Object.hasOwn(checks, key)) &&
    Object.entries(checks).every(([key, check]) => check(fields[key]))
  );
}

export const isTarget = (value: unknown): boolean =>
  hasExactly(value, { repositoryId: isNumber, ref: matches(BRANCH) });
/** An ID that somebody chose: it becomes part of an event ID. */
export const isId = matches(/^[A-Za-z0-9._-]{1,100}$/);

const CHECKS = {
  target: isTarget,
  pullRequest: isNumber,
  head: matches(COMMIT),
  observedBase: matches(COMMIT),
  policyVersion: (value: unknown) => value === POLICY_VERSION,
  pinVersion: matches(LINE),
  evidence: listOf(matches(LINE)),
  dependencies: listOf(isNumber),
  priority: (value: unknown) =>
    value === null || hasExactly(value, { value: isNumber, authorisedBy: matches(LINE) }),
  owner: matches(LINE),
  attempt: isId,
  note: (value: unknown) => value === undefined || matches(LINE)(value),
} satisfies Record<keyof Handoff, (value: unknown) => boolean>;

/** Reads a form; `checksFor` may choose the checks by what the form says it is. */
export function readForm(what: string, text: string, checksFor: (fields: Fields) => Checks) {
  let value: unknown;
  try {
    value = parseExactJson(text);
  } catch {
    throw new ControllerRefusal(`${what}_unreadable`, `the ${what} is not exact JSON`);
  }
  const fields = (value ?? {}) as Fields;
  const checks = checksFor(fields);
  if (hasExactly(value, checks)) return value;
  const wrong = Object.entries(checks).find(([key, check]) => !check(fields[key]))?.[0];
  throw new ControllerRefusal(
    `${what}_invalid`,
    wrong ? `the ${what} field ${wrong} is missing or invalid` : `the ${what} has an unknown field`,
  );
}

export function readHandoff(text: string): Handoff {
  return readForm('handoff', text, () => CHECKS) as Handoff;
}

/** Stores the handoff and answers with the acknowledgement; the same one again changes nothing. */
export function handOver(journal: Journal, handoff: Handoff): string {
  const { attempt, pullRequest, target } = handoff;
  const id = `handoff-${attempt}`;
  const sequence = journal.record({ type: 'handoff', id, target, handoff });
  if (sequence !== null)
    return `handoff ${attempt} of #${pullRequest} is stored durably as line ${sequence}; this grants no right of admission`;
  const stored = journal.state.targets
    .flatMap(({ attempts }) => attempts)
    .find((known) => known.handoff.attempt === attempt);
  if (!stored)
    throw new ControllerRefusal('owner_changed', `#${pullRequest} was given to another owner`);
  if (!isSameForm(stored.handoff, handoff))
    throw new ControllerRefusal('attempt_reused', 'this attempt ID belongs to another handoff');
  return `handoff ${attempt} of #${pullRequest} was stored before; nothing changed`;
}

/** The same content, in whatever order the fields were written. */
export function isSameForm(one: object, other: object): boolean {
  const sorted = (form: object): string =>
    JSON.stringify(Object.entries(form).sort(([a], [b]) => (a < b ? -1 : 1)));
  return sorted(one) === sorted(other);
}
