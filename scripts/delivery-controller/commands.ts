// The edge of the steering: forms read exactly, commands stored with their judgement, and the only
// place that compares an end time with the clock, which the caller brings.
import {
  hasExactly,
  isId,
  isNumber,
  isTarget,
  LINE,
  listOf,
  matches,
  readForm,
  type Checks,
  type Fields,
} from './handoff.ts';
import { recordNext, type Journal } from './journal.ts';
import type { Command, CommandKind, Limits } from './model.ts';
import { answerTo } from './steering.ts';

const isTime = (value: unknown): boolean =>
  matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/)(value) &&
  !Number.isNaN(Date.parse(value as string));
const isVersion = (value: unknown): boolean => value === 1;

const KINDS: Readonly<Record<CommandKind, Checks>> = {
  put_first: { pullRequests: listOf(isNumber), expiresAt: isTime },
  gate: { through: listOf(isNumber), expiresAt: isTime },
  hold: { pullRequest: isNumber, expiresAt: isTime },
  set_preparation_limit: { value: isNumber, expiresAt: isTime },
  reassign: {
    pullRequest: isNumber,
    from: matches(LINE),
    to: matches(LINE),
    expiresAt: isTime,
  },
  withdraw: { command: isId },
};
const isKind = (value: unknown): value is CommandKind =>
  typeof value === 'string' && Object.hasOwn(KINDS, value);

export function readCommand(text: string): Command {
  return readForm('command', text, ({ kind }) => ({
    version: isVersion,
    target: isTarget,
    id: isId,
    session: matches(LINE),
    basedOn: (value) => value === 0 || isNumber(value),
    kind: isKind,
    reason: matches(LINE),
    ...(isKind(kind) ? KINDS[kind] : {}),
  })) as Command;
}

const isRole = (value: unknown): boolean => {
  const { min, max } = ((value as Fields | null)?.preparation ?? {}) as Fields;
  return (
    hasExactly(value, {
      commands: listOf(isKind),
      first: (first) => hasExactly(first, { max: isNumber }),
      preparation: (range) => hasExactly(range, { min: isNumber, max: isNumber }),
      owners: listOf(matches(LINE)),
      hours: isNumber,
    }) && Number(min) <= Number(max)
  );
};

export function readLimits(text: string): Limits {
  return readForm('limits', text, () => ({
    version: isVersion,
    roles: (roles) =>
      typeof roles === 'object' &&
      roles !== null &&
      !Array.isArray(roles) &&
      Object.values(roles).every(isRole),
  })) as Limits;
}

/** Stores the command and answers why it was refused, or null; the same one again changes nothing. */
export function giveCommand(journal: Journal, command: Command, receivedAt: string) {
  endDueCommands(journal, receivedAt);
  recordNext(journal, command.target, { type: 'command', command, receivedAt });
  const { steering } = journal.state.targets[0]!;
  return { refused: answerTo(steering, command)!.refused, revision: steering.revision };
}

/** Stores the ends that are due now: from here on a replay knows them without a clock. */
export function endDueCommands(journal: Journal, now: string): void {
  for (const { target, steering } of journal.state.targets)
    for (const { command } of steering.running)
      if (Date.parse(command.expiresAt) <= Date.parse(now))
        recordNext(journal, target, { type: 'command_ended', command: command.id });
}
