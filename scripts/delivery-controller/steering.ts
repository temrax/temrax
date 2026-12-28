// Steering by architect sessions, inside what the owner has granted. Pure: a command is judged from
// the journal alone. It changes the order and the amount of work, never whether something is allowed.
import { isDeepStrictEqual } from 'node:util';

import {
  PREPARATION_LIMIT,
  type Command,
  type LastingCommand,
  type Limits,
  type Missing,
} from './model.ts';
import type { TargetState } from './state.ts';

const HOUR_MS = 3_600_000;
/** The owner of a package whose reassignment has ended, until somebody hands it over. */
const ANYONE = 'anyone';

export interface Steering {
  /** What a command must have seen: goes up with every change of anything below but `judged`. */
  revision: number;
  limits: Limits | null;
  sessions: { readonly session: string; readonly role: string }[];
  /** Accepted commands, in order. All of them count; what no longer does is taken out. */
  running: { readonly command: LastingCommand; readonly receivedAt: string }[];
  /** Every command that ever came in, with the reason when it was refused. */
  readonly judged: { readonly command: Command; readonly refused: string | null }[];
}

export function unsteered(): Steering {
  return { revision: 0, limits: null, sessions: [], running: [], judged: [] };
}

/** The same content on a new base keeps the revision, or every landing would outdate all commands. */
export function setLimits(target: TargetState, limits: Limits | null): void {
  const { steering } = target;
  if (!isDeepStrictEqual(steering.limits, limits)) steering.revision += 1;
  steering.limits = limits;
  retire(target);
}

export function setRole(target: TargetState, session: string, role: string | null): void {
  const { steering } = target;
  const known = steering.sessions.find((other) => other.session === session);
  if ((known?.role ?? null) === role) return;
  steering.sessions = steering.sessions.filter((other) => other !== known);
  if (role !== null) steering.sessions.push({ session, role });
  steering.revision += 1;
  retire(target);
}

/** What the grant no longer covers ends for good; the same grant given again brings nothing back. */
function retire(target: TargetState): void {
  for (const { command, receivedAt } of target.steering.running)
    if (uncovered(target.steering, command, receivedAt)) endCommand(target.steering, command.id);
}

export function endCommand(steering: Steering, id: string): void {
  const left = steering.running.filter(({ command }) => command.id !== id);
  if (left.length === steering.running.length) return;
  steering.running = left;
  steering.revision += 1;
}

/** Why the present limits and sessions do not cover a command, or null. */
function uncovered(
  { limits, sessions }: Steering,
  command: Command,
  receivedAt: string,
): string | null {
  if (!limits) return 'limits_missing';
  const role = sessions.find((other) => other.session === command.session)?.role;
  if (role === undefined) return 'session_not_authorised';
  const grant = Object.hasOwn(limits.roles, role) && limits.roles[role];
  if (!grant || !grant.commands.includes(command.kind)) return 'command_not_granted';
  const { first, preparation, owners, hours } = grant;
  if (
    (command.kind === 'put_first' && command.pullRequests.length > first.max) ||
    (command.kind === 'set_preparation_limit' &&
      (command.value < preparation.min || command.value > preparation.max)) ||
    (command.kind === 'reassign' && !owners.includes(command.to))
  )
    return 'outside_limits';
  if (command.kind === 'withdraw') return null;
  const lasts = Date.parse(command.expiresAt) - Date.parse(receivedAt);
  if (!(lasts > 0)) return 'command_expired';
  return lasts > hours * HOUR_MS ? 'lasts_too_long' : null;
}

function judge(target: TargetState, command: Command, receivedAt: string): string | null {
  const { revision, running, judged } = target.steering;
  if (judged.some((earlier) => earlier.command.id === command.id)) return 'command_reused';
  const reason = uncovered(target.steering, command, receivedAt);
  if (reason) return reason;
  if (command.basedOn !== revision) return 'command_stale';
  if (command.kind === 'withdraw' && !running.some((r) => r.command.id === command.command))
    return 'command_unknown';
  if (command.kind !== 'reassign') return null;
  const attempts = attemptsOf(target, command.pullRequest);
  if (!attempts.length) return 'attempt_unknown';
  // An unclear effect stays with the owner who knows it; a landed package needs none.
  const isBusy = attempts.some(
    ({ status, effects }) =>
      status === 'landed' ||
      (status === 'active' && effects.enqueue.outcome === 'present') ||
      Object.values(effects).some(({ outcome }) => outcome === 'open' || outcome === 'unknown'),
  );
  if (isBusy) return 'attempt_not_steerable';
  return ownerOf(target, command.pullRequest) === command.from ? null : 'owner_changed';
}

/** The answer that this very command was given, if it ever came in. */
export function answerTo({ judged }: Steering, command: Command) {
  return judged.find((earlier) => isDeepStrictEqual(earlier.command, command));
}

/** Judges a command, keeps the judgement, and carries the command out when it is accepted. */
export function receive(target: TargetState, command: Command, receivedAt: string): void {
  const { steering } = target;
  if (answerTo(steering, command)) return;
  const refused = judge(target, command, receivedAt);
  steering.judged.push({ command, refused });
  if (refused) return;
  if (command.kind === 'withdraw') return endCommand(steering, command.command);
  if (command.kind === 'reassign') attemptsOf(target, command.pullRequest).at(-1)!.isFree = true;
  steering.revision += 1;
  steering.running.push({ command, receivedAt });
}

/** The running commands of one kind, the latest last. */
function inForce<Kind extends LastingCommand['kind']>({ steering }: TargetState, kind: Kind) {
  return steering.running
    .map(({ command }) => command)
    .filter((c): c is Extract<LastingCommand, { kind: Kind }> => c.kind === kind);
}

/** The place in the order that a command gives, higher first. */
export function placeOf(target: TargetState, pullRequest: number): number {
  const listed = inForce(target, 'put_first').at(-1)?.pullRequests ?? [];
  const index = listed.indexOf(pullRequest);
  return index === -1 ? 0 : listed.length - index;
}

/** What a hold or a gate adds to what the pull request lacks. Every gate must let it through. */
export function heldBack(target: TargetState, pullRequest: number): Missing[] {
  const hold = inForce(target, 'hold').findLast((command) => command.pullRequest === pullRequest);
  const gate = inForce(target, 'gate').findLast(({ through }) => !through.includes(pullRequest));
  const until = ({ expiresAt }: LastingCommand) =>
    ({ owner: 'architect', detail: `until ${expiresAt}` }) as const;
  return [
    ...(hold ? [{ reason: 'held_by_command', ...until(hold) }] : []),
    ...(gate ? [{ reason: 'held_by_gate', ...until(gate) }] : []),
  ];
}

export function preparationLimit(target: TargetState): number {
  return inForce(target, 'set_preparation_limit').at(-1)?.value ?? PREPARATION_LIMIT;
}

/** Who alone may hand a pull request over while a reassignment runs. */
export function reassignedTo(target: TargetState, pullRequest: number): string | undefined {
  return inForce(target, 'reassign').findLast((c) => c.pullRequest === pullRequest)?.to;
}

/** The newest handoff names the owner, unless a reassignment came after it. */
export function ownerOf(target: TargetState, pullRequest: number): string {
  const newest = attemptsOf(target, pullRequest).at(-1);
  const byHandoff = newest && !newest.isFree ? newest.handoff.owner : ANYONE;
  return reassignedTo(target, pullRequest) ?? byHandoff;
}

function attemptsOf({ attempts }: TargetState, pullRequest: number) {
  return attempts.filter(({ handoff }) => handoff.pullRequest === pullRequest);
}

export function describeSteering({ steering, attempts }: TargetState): string[] {
  const { revision, sessions, running } = steering;
  return [
    `steering revision ${revision}`,
    ...sessions.map(({ session, role }) => `session ${session} is ${role}`),
    ...running.map(
      ({ command: { id, session, kind, expiresAt } }) =>
        `command ${id}: ${kind} by ${session} until ${expiresAt}`,
    ),
    ...attempts.flatMap(({ status, handoff: { attempt, priority } }) =>
      priority && status === 'active'
        ? [`wish of ${attempt}: priority ${priority.value} by ${priority.authorisedBy}, no effect`]
        : [],
    ),
  ];
}
