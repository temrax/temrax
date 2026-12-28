// A handoff from outside: read exactly, stored durably, acknowledged after that and not before.
import { parseExactJson } from '../ci/exact-json.ts';
import type { Journal } from './journal.ts';
import { ControllerRefusal, POLICY_VERSION, type Handoff } from './model.ts';

const COMMIT = /^[0-9a-f]{40}$/;
const BRANCH = /^refs\/heads\/[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
/** Names and references: one short line of printable ASCII. */
const LINE = /^[ -~]{1,200}$/;
const MOST_ENTRIES = 50;

type Fields = Readonly<Record<string, unknown>>;

const isNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const matches =
  (pattern: RegExp) =>
  (value: unknown): boolean =>
    typeof value === 'string' && pattern.test(value);
const listOf =
  (check: (value: unknown) => boolean) =>
  (value: unknown): boolean =>
    Array.isArray(value) && value.length <= MOST_ENTRIES && value.every(check);

function hasExactly(value: unknown, checks: Record<string, (value: unknown) => boolean>): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const fields = value as Fields;
  return (
    Object.keys(fields).every((key) => Object.hasOwn(checks, key)) &&
    Object.entries(checks).every(([key, check]) => check(fields[key]))
  );
}

const CHECKS = {
  target: (value: unknown) => hasExactly(value, { repositoryId: isNumber, ref: matches(BRANCH) }),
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
  attempt: matches(/^[A-Za-z0-9._-]{1,100}$/),
  note: (value: unknown) => value === undefined || matches(LINE)(value),
} satisfies Record<keyof Handoff, (value: unknown) => boolean>;

export function readHandoff(text: string): Handoff {
  let value: unknown;
  try {
    value = parseExactJson(text);
  } catch {
    throw new ControllerRefusal('handoff_unreadable', 'the handoff is not exact JSON');
  }
  if (hasExactly(value, CHECKS)) return value as Handoff;
  const fields = (value ?? {}) as Fields;
  const wrong = Object.entries(CHECKS).find(([key, check]) => !check(fields[key]))?.[0];
  throw new ControllerRefusal(
    'handoff_invalid',
    wrong ? `the handoff field ${wrong} is missing or invalid` : 'the handoff has an unknown field',
  );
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
  if (JSON.stringify(sorted(stored?.handoff)) !== JSON.stringify(sorted(handoff)))
    throw new ControllerRefusal('attempt_reused', 'this attempt ID belongs to another handoff');
  return `handoff ${attempt} of #${pullRequest} was stored before; nothing changed`;
}

function sorted(handoff: Handoff | undefined): unknown {
  return Object.entries(handoff ?? {}).sort(([a], [b]) => (a < b ? -1 : 1));
}
