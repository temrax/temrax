// The edge of the steering: forms read exactly, commands stored with their judgement, and the only
// place that compares an end time with the clock, which the caller brings.
import {
  hasExactly,
  isId,
  isNumber,
  isSameForm,
  isTarget,
  LINE,
  listOf,
  matches,
  readForm,
  type Checks,
  type Fields,
} from './handoff.ts';
import type { Journal } from './journal.ts';
import {
  ControllerRefusal,
  type Command,
  type CommandKind,
  type ControllerEvent,
  type Limits,
} from './model.ts';

const isTime = (value: unknown): boolean =>
  matches(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/)(value) &&
  !Number.isNaN(Date.parse(value as string));
const isVersion = (value: unknown): boolean => value === 1;

const KINDS: Readonly<Record<CommandKind, Checks>> = {
  put_first: { pullRequests: listOf(isNumber), expiresAt: isTime },
  gate: { through: listOf(isNumber), expiresAt: isTime },
  hold: { pullRequest: isNumber, expiresAt: isTime },
  set_preparation_limit: { value: isNumber, expiresAt: isTime },
  reassign: { pullRequest: isNumber, from: matches(LINE), to: matches(LINE) },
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

export function commandEvent(command: Command, receivedAt: string): ControllerEvent {
  const { id, target } = command;
  return { type: 'command', id: `command-${id}`, target, command, receivedAt };
}

/** Stores the command and answers why it was refused, or null; the same one again changes nothing. */
export function giveCommand(journal: Journal, command: Command, receivedAt: string) {
  endDueCommands(journal, receivedAt);
  journal.record(commandEvent(command, receivedAt));
  const steering = journal.state.targets[0]!.steering;
  const stored = steering.judged.find((judged) => judged.command.id === command.id)!;
  if (!isSameForm(stored.command, command))
    throw new ControllerRefusal('command_reused', 'this command ID belongs to another command');
  return { refused: stored.refused, revision: steering.revision };
}

/** The ends that are due now, as events: from here on a replay knows them without a clock. */
export function dueEnds({ state }: Pick<Journal, 'state'>, now: string): ControllerEvent[] {
  return state.targets.flatMap(({ target, steering }) =>
    steering.running
      .filter(({ command }) => Date.parse(command.expiresAt) <= Date.parse(now))
      .map(({ command: { id } }) => ({
        type: 'command_ended' as const,
        id: `ended-${id}`,
        target,
        command: id,
      })),
  );
}

export function endDueCommands(journal: Journal, now: string): void {
  for (const event of dueEnds(journal, now)) journal.record(event);
}
