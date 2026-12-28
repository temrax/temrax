// Steering by architect sessions, inside what the owner has granted. Pure: a command is judged from
// the journal alone. It changes the order and the amount of work, never whether something is allowed.
import {
  PREPARATION_LIMIT,
  type Command,
  type Handoff,
  type LastingCommand,
  type Limits,
  type Missing,
} from './model.ts';
import type { TargetState } from './state.ts';

const HOUR_MS = 3_600_000;

export interface Steering {
  /** What a command must have seen: goes up with every change of anything below but `judged`. */
  revision: number;
  limits: { readonly commit: string; readonly limits: Limits } | null;
  sessions: { readonly session: string; readonly role: string }[];
  /** Accepted commands, in order. Whether one counts is asked of the present grant each time. */
  running: { readonly command: LastingCommand; readonly receivedAt: string }[];
  /** The present owner of every pull request that was reassigned. */
  owners: { readonly pullRequest: number; readonly owner: string }[];
  /** Every command that ever came in, with the reason when it was refused. */
  readonly judged: { readonly command: Command; readonly refused: string | null }[];
}

export function unsteered(): Steering {
  return { revision: 0, limits: null, sessions: [], running: [], owners: [], judged: [] };
}

/** The same content on a new base keeps the revision, or every landing would outdate all commands. */
export function setLimits(steering: Steering, commit: string, limits: Limits | null): void {
  const before = steering.limits?.limits ?? null;
  steering.limits = limits && { commit, limits };
  if (JSON.stringify(before) !== JSON.stringify(limits)) steering.revision += 1;
}

export function setRole(steering: Steering, session: string, role: string | null): void {
  const known = steering.sessions.find((other) => other.session === session);
  if ((known?.role ?? null) === role) return;
  steering.sessions = steering.sessions.filter((other) => other !== known);
  if (role !== null) steering.sessions.push({ session, role });
  steering.revision += 1;
}

export function endCommand(steering: Steering, id: string): void {
  const left = steering.running.filter(({ command }) => command.id !== id);
  if (left.length === steering.running.length) return;
  steering.running = left;
  steering.revision += 1;
}

/** What the limits of the present base give the role of this session. */
function grantOf({ base, steering }: TargetState, session: string) {
  if (!steering.limits || steering.limits.commit !== base) return 'limits_missing';
  const role = steering.sessions.find((other) => other.session === session)?.role;
  if (role === undefined) return 'session_not_authorised';
  const { roles } = steering.limits.limits;
  return (Object.hasOwn(roles, role) && roles[role]) || 'command_not_granted';
}

/** Why the present grant does not cover a command, or null. Asked again while the command runs. */
function uncovered(target: TargetState, command: Command, receivedAt: string): string | null {
  const grant = grantOf(target, command.session);
  if (typeof grant === 'string') return grant;
  const { commands, first, preparation, owners, hours } = grant;
  if (!commands.includes(command.kind)) return 'command_not_granted';
  if (
    (command.kind === 'put_first' && command.pullRequests.length > first.max) ||
    (command.kind === 'set_preparation_limit' &&
      (command.value < preparation.min || command.value > preparation.max)) ||
    (command.kind === 'reassign' && !owners.includes(command.to))
  )
    return 'outside_limits';
  if (!('expiresAt' in command)) return null;
  const lasts = Date.parse(command.expiresAt) - Date.parse(receivedAt);
  if (!(lasts > 0)) return 'command_expired';
  return lasts > hours * HOUR_MS ? 'lasts_too_long' : null;
}

export function judge(target: TargetState, command: Command, receivedAt: string): string | null {
  const { revision, running } = target.steering;
  const reason = uncovered(target, command, receivedAt);
  if (reason) return reason;
  if (command.basedOn !== revision) return 'command_stale';
  if (command.kind === 'withdraw' && !running.some((r) => r.command.id === command.command))
    return 'command_unknown';
  if (command.kind !== 'reassign') return null;
  const attempts = target.attempts.filter((a) => a.handoff.pullRequest === command.pullRequest);
  const newest = attempts.at(-1);
  if (!newest) return 'attempt_unknown';
  // An unclear effect stays with the owner who knows it; a landed package needs none.
  const isBusy = attempts.some(
    ({ status, effects }) =>
      status === 'landed' ||
      (status === 'active' && effects.enqueue.outcome === 'present') ||
      Object.values(effects).some(({ outcome }) => outcome === 'open' || outcome === 'unknown'),
  );
  if (isBusy) return 'attempt_not_steerable';
  return ownerOf(target, newest.handoff) === command.from ? null : 'owner_changed';
}

/** Judges a command, keeps the judgement, and carries the command out when it is accepted. */
export function receive(target: TargetState, command: Command, receivedAt: string): void {
  const { steering } = target;
  const refused = judge(target, command, receivedAt);
  steering.judged.push({ command, refused });
  if (refused) return;
  if (command.kind === 'withdraw') return endCommand(steering, command.command);
  steering.revision += 1;
  if (command.kind === 'reassign') {
    const { pullRequest, to } = command;
    steering.owners = steering.owners.filter((other) => other.pullRequest !== pullRequest);
    steering.owners.push({ pullRequest, owner: to });
  } else steering.running.push({ command, receivedAt });
}

/** The running commands of one kind that the present grant covers, the latest last. */
function inForce<Kind extends LastingCommand['kind']>(target: TargetState, kind: Kind) {
  return target.steering.running
    .filter(({ command, receivedAt }) => !uncovered(target, command, receivedAt))
    .map(({ command }) => command)
    .filter((c): c is Extract<LastingCommand, { kind: Kind }> => c.kind === kind);
}

/** The place in the order, higher first: by a command, then by the handoff's own granted claim. */
export function placeOf(target: TargetState, handoff: Handoff): readonly [number, number] {
  const listed = inForce(target, 'put_first').at(-1)?.pullRequests ?? [];
  const index = listed.indexOf(handoff.pullRequest);
  const claim = handoff.priority;
  const grant = claim && grantOf(target, claim.authorisedBy);
  const isGranted = grant && typeof grant === 'object' && grant.commands.includes('put_first');
  return [index === -1 ? 0 : listed.length - index, isGranted ? claim.value : 0];
}

/** What a hold or a gate adds to what the pull request lacks. */
export function heldBack(target: TargetState, pullRequest: number): Missing[] {
  const hold = inForce(target, 'hold').findLast((command) => command.pullRequest === pullRequest);
  const gate = inForce(target, 'gate').at(-1);
  const until = ({ expiresAt }: LastingCommand) =>
    ({ owner: 'architect', detail: `until ${expiresAt}` }) as const;
  return [
    ...(hold ? [{ reason: 'held_by_command', ...until(hold) }] : []),
    ...(gate && !gate.through.includes(pullRequest)
      ? [{ reason: 'held_by_gate', ...until(gate) }]
      : []),
  ];
}

export function preparationLimit(target: TargetState): number {
  return inForce(target, 'set_preparation_limit').at(-1)?.value ?? PREPARATION_LIMIT;
}

export function ownerOf({ steering }: TargetState, { pullRequest, owner }: Handoff): string {
  return steering.owners.find((other) => other.pullRequest === pullRequest)?.owner ?? owner;
}

export function describeSteering(target: TargetState): string[] {
  const { revision, sessions, running } = target.steering;
  return [
    `steering revision ${revision}`,
    ...sessions.map(({ session, role }) => `session ${session} is ${role}`),
    ...running.map(({ command, receivedAt }) => {
      const { id, session, kind, expiresAt } = command;
      const lapsed = uncovered(target, command, receivedAt);
      return `command ${id}: ${kind} by ${session} until ${expiresAt}${lapsed ? `, without effect (${lapsed})` : ''}`;
    }),
  ];
}
