// The proof's own client of the keeper: start, inspect, cancel, reap and recover for one job
// directory, with the replacement lock of the shared contract. It mirrors the record reading of the
// Linux adapter for this proof only; it is not the supervisor package. Every record is read
// exactly: a record of another form never counts as proof of an end.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { info, plist, probe, system } from './facts.ts';

export type Mode = 'coalition' | 'group';
export interface Tools {
  readonly helper: string;
  readonly keeper: string;
  /** The boot session ID in lower case. */
  readonly boot: string;
  /** The resource coalition of this client; a job's coalition must differ from it. */
  readonly coalition: number;
  /** The launchd domain jobs are started in, `gui/<uid>`. */
  readonly domain: string;
}
export interface Ticket {
  readonly slot: string;
  readonly generation: number;
  readonly token: string;
  readonly mode: Mode;
}
export interface Command {
  readonly program: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
}
export type State =
  | { readonly state: 'confirmed-end'; readonly exitCode: number; readonly output: string }
  | { readonly state: 'crash-cleanup' }
  | { readonly state: 'launch-failed'; readonly reason: string }
  | { readonly state: 'reserved' | 'running' | 'stop-requested' }
  | { readonly state: 'unconfirmed'; readonly reason: string };
/** A start whose launchd reply is treated as lost: before the keeper bound, or after. */
export type LostReply = 'before-bind' | 'after-bind';

export const folderOf = (ticket: Pick<Ticket, 'slot' | 'generation'>) =>
  join(ticket.slot, 'generation-' + ticket.generation);
export const labelOf = (ticket: Ticket) => 'temrax.macos-proof.' + ticket.token;
export const terminal = (state: State) =>
  state.state === 'confirmed-end' ||
  state.state === 'crash-cleanup' ||
  state.state === 'launch-failed';

const uuidText = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const pidText = /^[1-9][0-9]{0,9}$/;
const counterText = /^(?:0|[1-9][0-9]{0,18})$/;
const identityText = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}:[1-9][0-9]{0,19}$/;

interface Identity {
  readonly pid: string;
  readonly identity: string;
}
/** Every record of one generation, each read by its exact grammar. */
interface Records {
  readonly refused?: true;
  readonly coalition?: number;
  readonly keeper?: 'sealed' | Identity;
  readonly deadline?: number;
  readonly root?: Identity;
  readonly receipt?: {
    readonly root: Identity;
    readonly exitCode: number;
    readonly output: 'complete' | 'incomplete';
    readonly started: bigint;
    readonly exited: bigint;
  };
  readonly cleanup?: true;
  readonly cancel?: true;
  readonly readError?: true;
}

/** A record's fields after the token, or `undefined` when it is absent. */
function fieldsOf(folder: string, name: string, token: string): string[] | undefined {
  const file = join(folder, name);
  try {
    if (!lstatSync(file).isFile()) throw new Error('record-unreadable');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const [bound, ...fields] = readFileSync(file, 'utf8').split('\n');
  if (bound !== token) throw new Error('record-unreadable');
  return fields;
}
function exact(fields: string[], ...forms: RegExp[]): string[] {
  if (fields.length !== forms.length || !forms.every((form, index) => form.test(fields[index]!)))
    throw new Error('record-unreadable');
  return fields;
}
function identityOf(fields: string[], tools: Tools): Identity {
  const [pid, identity] = exact(fields, pidText, identityText);
  if (!identity!.startsWith(tools.boot + ':')) throw new Error('record-unreadable');
  return { pid: pid!, identity: identity! };
}

/**
 * Reads the records the keeper and the client write: `refused <coalition>`, `coalition <id>`,
 * `keeper retired` or `keeper <pid> <identity>`, `deadline <wall ms>`, `root <pid> <identity>`,
 * `receipt <pid> <identity> <exit> <output> <tasks started> <tasks exited>`, and the bare
 * `cleanup`, `cancel` and `read-error`. Any other form throws `record-unreadable`.
 */
function readRecords(folder: string, token: string, tools: Tools): Records {
  const read = (name: string) => fieldsOf(folder, name, token);
  const refused = read('refused');
  const coalition = read('coalition');
  const keeper = read('keeper');
  const deadline = read('deadline');
  const root = read('root');
  const receipt = read('receipt');
  const bare = (name: string) => {
    const fields = read(name);
    if (fields === undefined) return undefined;
    exact(fields);
    return true as const;
  };
  let receiptRecord: Records['receipt'];
  if (receipt) {
    const [pid, identity, exit, output, started, exited] = exact(
      receipt,
      pidText,
      identityText,
      /^(?:0|[1-9][0-9]?|1[0-9]{2}|2[0-4][0-9]|25[0-5])$/,
      /^(?:complete|incomplete)$/,
      counterText,
      counterText,
    );
    receiptRecord = {
      root: identityOf([pid!, identity!], tools),
      exitCode: Number(exit),
      output: output as 'complete' | 'incomplete',
      started: BigInt(started!),
      exited: BigInt(exited!),
    };
  }
  return {
    ...(refused ? { refused: (exact(refused, counterText), true) } : {}),
    ...(coalition ? { coalition: Number(exact(coalition, /^[1-9][0-9]{0,15}$/)[0]) } : {}),
    ...(keeper
      ? {
          keeper:
            keeper.length === 1 && keeper[0] === 'retired'
              ? ('sealed' as const)
              : identityOf(keeper, tools),
        }
      : {}),
    ...(deadline ? { deadline: Number(exact(deadline, /^[1-9][0-9]{0,15}$/)[0]) } : {}),
    ...(root ? { root: identityOf(root, tools) } : {}),
    ...(receiptRecord ? { receipt: receiptRecord } : {}),
    ...(bare('cleanup') ? { cleanup: true as const } : {}),
    ...(bare('cancel') ? { cancel: true as const } : {}),
    ...(bare('read-error') ? { readError: true as const } : {}),
  };
}

/** `living`, `ended` or `unknown` for a recorded process of this boot. */
function identityState(tools: Tools, recorded: Identity): 'living' | 'ended' | 'unknown' {
  const unique = recorded.identity.slice(tools.boot.length + 1);
  const facts = info(tools.helper, Number(recorded.pid));
  if (facts.error === 3) return 'ended';
  if (facts.error !== undefined || facts.uniqueid === undefined) return 'unknown';
  // A zombie has exited; another unique ID means the PID now names another process.
  if (facts.status === 5 || String(facts.uniqueid) !== unique) return 'ended';
  return 'living';
}

export function recover(slot: string): Ticket | undefined {
  let names: string[];
  try {
    names = readdirSync(slot).filter((name) => /^generation-[1-9][0-9]*$/.test(name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (names.length === 0) return undefined;
  const generation = Math.max(...names.map((name) => Number(name.slice(11))));
  const request: unknown = JSON.parse(
    readFileSync(join(folderOf({ slot, generation }), 'request'), 'utf8'),
  );
  if (
    !request ||
    typeof request !== 'object' ||
    Object.keys(request).sort().join(',') !== 'mode,token' ||
    !uuidText.test(String((request as { token: unknown }).token)) ||
    !['coalition', 'group'].includes(String((request as { mode: unknown }).mode))
  )
    throw new Error('record-unreadable');
  const { token, mode } = request as { token: string; mode: Mode };
  return { slot, generation, token, mode };
}

const unreadable: State = { state: 'unconfirmed', reason: 'record-unreadable' };

/**
 * The state of one job from its records. A terminal state needs well-formed records that agree:
 * a refusal before any binding, a seal with nothing after it, a receipt for the recorded root with
 * the keeper alone in its coalition, or a cleanup after the keeper ended; never beside a read error.
 * Anything else that contradicts itself is `unconfirmed`.
 */
export function inspect(tools: Tools, ticket: Ticket): State {
  try {
    const before = readRecords(folderOf(ticket), ticket.token, tools);
    const keeper = before.keeper;
    // Liveness first, records second: a keeper that wrote its receipt and exited in between is
    // then read with its receipt, never as lost.
    const living = keeper && keeper !== 'sealed' ? identityState(tools, keeper) : undefined;
    const records = readRecords(folderOf(ticket), ticket.token, tools);
    // Records the keeper writes only after it bound the job and set its deadline.
    const after = Boolean(
      records.root || records.receipt || records.cleanup || records.deadline || records.readError,
    );
    if (records.refused)
      return records.keeper || records.coalition || after
        ? unreadable
        : { state: 'launch-failed', reason: 'refused' };
    if (!records.keeper) return after ? unreadable : { state: 'reserved' };
    if (records.keeper === 'sealed')
      return after ? unreadable : { state: 'launch-failed', reason: 'sealed' };
    if (
      (ticket.mode === 'coalition') !== (records.coalition !== undefined) ||
      records.coalition === tools.coalition ||
      before.keeper === undefined ||
      before.keeper === 'sealed' ||
      before.keeper.pid !== records.keeper.pid ||
      before.keeper.identity !== records.keeper.identity
    )
      return unreadable;
    if (records.receipt) {
      const { root, started, exited, exitCode, output } = records.receipt;
      const alone =
        ticket.mode === 'coalition'
          ? started >= 2n && started - exited === 1n
          : started + exited === 0n;
      if (
        !records.root ||
        records.cleanup ||
        // The keeper publishes a read error instead of a receipt, never beside it.
        records.readError ||
        root.pid !== records.root.pid ||
        root.identity !== records.root.identity ||
        !alone
      )
        return unreadable;
      return { state: 'confirmed-end', exitCode, output };
    }
    // reap records a cleanup only after keeper loss without a read error.
    if (records.cleanup)
      return ticket.mode === 'coalition' && living === 'ended' && !records.readError
        ? { state: 'crash-cleanup' }
        : unreadable;
    if (records.readError) return { state: 'unconfirmed', reason: 'pipe-read-failed' };
    if (living === 'unknown') return { state: 'unconfirmed', reason: 'identity-unknown' };
    if (living === 'ended') return { state: 'unconfirmed', reason: 'keeper-lost' };
    return { state: records.cancel ? 'stop-requested' : 'running' };
  } catch {
    return unreadable;
  }
}

/** The keeper's published deadline in wall-clock milliseconds, once it has bound the job. */
export function deadlineOf(tools: Tools, ticket: Ticket): number | undefined {
  try {
    return readRecords(folderOf(ticket), ticket.token, tools).deadline;
  } catch {
    return undefined;
  }
}

/**
 * Retires an unbound request by winning the keeper's own exclusive binding file: `true` when this
 * client won (the keeper will refuse to start a workload), `false` when the keeper bound first.
 */
export function seal(ticket: Ticket): boolean {
  const folder = folderOf(ticket);
  const staged = join(folder, 'seal-' + randomUUID());
  writeFileSync(staged, ticket.token + '\nretired', { flag: 'wx' });
  try {
    linkSync(staged, join(folder, 'keeper'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    return false;
  } finally {
    unlinkSync(staged);
  }
}

/** Starts a job unless the slot's latest job has no terminal state (the replacement lock). */
export async function start(
  tools: Tools,
  slot: string,
  mode: Mode,
  command: Command,
  lostReply?: LostReply,
): Promise<Ticket> {
  mkdirSync(slot, { recursive: true, mode: 0o700 });
  const previous = recover(slot);
  if (previous) {
    const state = inspect(tools, previous);
    if (!terminal(state)) throw new Error('occupied', { cause: state });
  }
  const ticket: Ticket = {
    slot,
    generation: (previous?.generation ?? 0) + 1,
    token: randomUUID(),
    mode,
  };
  const folder = folderOf(ticket);
  mkdirSync(folder, { mode: 0o700 });
  writeFileSync(join(folder, 'request'), JSON.stringify({ token: ticket.token, mode }), {
    flag: 'wx',
  });
  const args = [
    folder,
    ticket.token,
    mode,
    String(command.timeoutMs),
    String(tools.coalition),
    command.cwd,
    command.program,
    ...command.args,
  ];
  // A lost reply before the keeper bound: the client seals first, and launchd starts the keeper
  // afterwards, which then finds the binding taken.
  if (lostReply === 'before-bind' && !seal(ticket)) throw new Error('seal-lost');
  let launched = true;
  if (mode === 'coalition') {
    const file = join(folder, 'job.plist');
    const log = join(folder, 'keeper.log');
    writeFileSync(file, plist(labelOf(ticket), [tools.keeper, ...args], folder, log));
    const result = system('/bin/launchctl', ['bootstrap', tools.domain, file]);
    if (result.status !== 0) {
      writeFileSync(join(folder, 'launch-error'), String(result.status) + '\n' + result.stderr);
      launched = false;
    }
  } else {
    try {
      const keeper = spawn(tools.keeper, args, { detached: true, stdio: 'ignore' });
      // A failed spawn leaves the request unbound; the seal below settles it.
      keeper.once('error', () => {});
      keeper.unref();
    } catch {
      launched = false;
    }
  }
  if (lostReply === 'before-bind') return ticket;
  // An unknown launch outcome (no reply, an error reply, or no binding in time) is settled by the
  // binding file: a sealed request is a launch that cannot start; a bound one runs.
  const deadline = Date.now() + 15000;
  while (launched && inspect(tools, ticket).state === 'reserved' && Date.now() < deadline)
    await delay(20);
  if (!launched || lostReply === 'after-bind' || inspect(tools, ticket).state === 'reserved')
    seal(ticket);
  return ticket;
}

export function cancel(tools: Tools, ticket: Ticket): State {
  try {
    writeFileSync(join(folderOf(ticket), 'cancel'), ticket.token, { flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  return inspect(tools, ticket);
}

/** Members of a coalition by the kernel's count: `0` when it is gone, `undefined` when unknown. */
function coalitionMembers(tools: Tools, coalition: number): number | undefined {
  const usage = probe(tools.helper, ['usage', String(coalition)])[0] as {
    result?: number;
    error?: number;
    tasksStarted?: number;
    tasksExited?: number;
  };
  if (usage.result === -1 && usage.error === 3) return 0;
  if (usage.result !== 0 || usage.tasksStarted === undefined || usage.tasksExited === undefined)
    return undefined;
  return usage.tasksStarted - usage.tasksExited;
}

/**
 * After keeper loss in coalition mode: kill every member of the job's coalition and record a
 * crash cleanup once the kernel counts no member. Any other state is returned unchanged.
 */
export async function reap(tools: Tools, ticket: Ticket): Promise<State> {
  const state = inspect(tools, ticket);
  if (
    ticket.mode !== 'coalition' ||
    state.state !== 'unconfirmed' ||
    state.reason !== 'keeper-lost'
  )
    return state;
  const folder = folderOf(ticket);
  let coalition: number | undefined;
  try {
    coalition = readRecords(folder, ticket.token, tools).coalition;
  } catch {
    coalition = undefined;
  }
  if (coalition === undefined || coalition === tools.coalition)
    return { state: 'unconfirmed', reason: 'coalition-unknown' };
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const members = probe(tools.helper, ['all']).filter(
      (row) => Array.isArray(row.coalition) && row.coalition[0] === coalition,
    );
    for (const member of members) {
      try {
        process.kill(member.pid as number, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
    if (members.length === 0 && coalitionMembers(tools, coalition) === 0) {
      writeFileSync(join(folder, 'cleanup'), ticket.token, { flag: 'wx' });
      return inspect(tools, ticket);
    }
    await delay(50);
  }
  return { state: 'unconfirmed', reason: 'cleanup-unconfirmed' };
}

/** The keeper of a job is sealed out, never bound, or proven ended. */
export function keeperGone(tools: Tools, ticket: Ticket): boolean {
  try {
    const { keeper } = readRecords(folderOf(ticket), ticket.token, tools);
    if (!keeper || keeper === 'sealed') return true;
    return identityState(tools, keeper) === 'ended';
  } catch {
    return false;
  }
}

/** Removes a coalition job from launchd once its keeper no longer runs; a running keeper stays. */
export function retire(tools: Tools, ticket: Ticket): void {
  if (ticket.mode === 'coalition' && keeperGone(tools, ticket))
    system('/bin/launchctl', ['bootout', tools.domain + '/' + labelOf(ticket)]);
}
