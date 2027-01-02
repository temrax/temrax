// Who is at work: the commands that show it leave one small mark with the calling client session and
// the commit it works on. `temrax observe` counts the usage of that session by these marks. A mark is
// never needed: whatever fails here, the command runs as if there were none (REQ-OBS-001).
import { readdirSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkedOutPlace, madeIn, reflog } from '@temrax/observer';
import {
  callingSession,
  hookWorktree,
  keepMark,
  MARK_BYTES,
  markedRole,
  parseMark,
  readRecordFile,
  TelemetryRecordRefusal,
  type JobMark,
  type SessionMark,
  workJobPseudonym,
} from '@temrax/telemetry';
import { helperRecordOf } from '@temrax/supervisor/host';
import { folderRefusal } from './adapter-diagnostic.ts';
import type { Host } from './host.ts';
import { checkoutOf, rootState } from './observe-root.ts';
import { parseOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import { projectIdentity } from './project-identity.ts';
import { gitExecutable } from './settings.ts';

type MarkHost = Pick<Host, 'platform' | 'environment' | 'home' | 'now'>;
type Named = Required<Pick<SessionMark, 'role' | 'pullRequest'>>;
const UNNAMED: Named = { role: null, pullRequest: null };

export const MARK_SOURCE = 'session-mark';
/** Matches observer's SETTINGS_MS so head/reflog are never cut short while projectIdentity still runs. */
const REFLOG_TIMEOUT_MS = 10_000;
const MARK_FILE = /^[0-9a-f]{64}\.json$/u;

const marksOf = (host: MarkHost) => placesOf(realpathSync.native(host.home)).sessionMarks;

function keep(host: MarkHost, mark: SessionMark | JobMark): boolean {
  const folder = marksOf(host);
  createPrivateFolder(folder, host.platform, host.environment);
  if (rootState(host.platform, folder) !== 'folder') return false;
  keepMark(folder, mark);
  return true;
}

/**
 * Marks the commit that the checkout around `folder` stands on, with what the session says about
 * itself. It never throws, and answers whether a mark was kept.
 */
export async function markSession(
  host: MarkHost,
  folder: string,
  named = UNNAMED,
  refused?: (advice: string) => void,
): Promise<'marked' | 'no_session' | 'not_marked'> {
  try {
    const caller = callingSession(host.environment);
    if (caller === null) return 'no_session';
    const at = (host.now?.() ?? new Date()).toISOString();
    const checkout = checkoutOf(realpathSync.native(resolve(folder)));
    if (checkout === null) return 'not_marked';
    const git = gitExecutable(host, parseOptions([], {}));
    // Read HEAD and common Git dir in one call first so an unborn repo or loaded Windows host does
    // not race several Git spawns against a shorter timeout than projectIdentity uses.
    const checked = await checkedOutPlace(checkout, git);
    if (checked === null) return 'not_marked';
    const { head, commonDir } = checked;
    const project = await projectIdentity(host.platform, checkout, null, git, undefined, commonDir);
    const history = await reflog(checkout, REFLOG_TIMEOUT_MS, git).catch(() => '');
    const worktree = hookWorktree(host.platform, checkout, realpathSync.native);
    const place = { worktree, head, at, project };
    // An agent removes its worktree after the landing, and the history of the folder goes with it.
    const made = madeIn(history, head);
    const facts = { ...caller, ...place, ...named, made };
    const mark = { schemaVersion: 3, kind: 'session-mark', ...facts } as const;
    return keep(host, mark) ? 'marked' : 'not_marked';
  } catch (error) {
    // Observation is optional. Even a message could disclose where the project is, so only the
    // folder of Temrax itself is named, and only to who asked for the mark.
    const failure = helperRecordOf(error);
    const advice = failure && folderRefusal(failure);
    if (advice) refused?.(advice);
    return 'not_marked';
  }
}

// The commands that only somebody at work on a change starts. The subcommand names one operation.
const MARKED = new Set(['deliver', 'qa', 'review run', 'verify run']);

/** Whether a command shows work on a change. Every other one starts without a delay. */
export const showsWork = ([name = '', operation = '']: readonly string[]) =>
  MARKED.has(name) || MARKED.has(`${name} ${operation}`);

/** Marks the caller of a command that shows work on a change. */
export async function markCaller(host: Host, argv: readonly string[]): Promise<void> {
  if (!showsWork(argv)) return;
  const at = argv.indexOf('--repository');
  await markSession(host, (at === -1 ? undefined : argv[at + 1]) ?? '.');
}

const OBSERVE_SESSION_HELP =
  'temrax observe session --role <name> [--pull-request <n>] [--repository <dir>]\nNote the role of the calling session for this checkout (such as architect, implementer, advisor or helper).';

/** `temrax observe session`: the calling session names its role, which no command could know. */
export async function nameSession(argv: readonly string[], host: Host): Promise<ExitCode> {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    host.write(OBSERVE_SESSION_HELP);
    return EXIT.passed;
  }
  const options = parseOptions(argv, {
    '--role': 'value',
    '--pull-request': 'value',
    '--repository': 'value',
  });
  const role = options.value('--role');
  const number = options.value('--pull-request');
  if (role === undefined || !markedRole.test(role))
    throw new CliRefusal('invalid_option', 'option --role needs a role name, such as architect');
  if (number !== undefined && !/^[1-9][0-9]{0,8}$/u.test(number))
    throw new CliRefusal('invalid_option', 'option --pull-request needs a pull request number');
  const pullRequest = number === undefined ? null : Number(number);
  let unmade: string | undefined;
  const session = await markSession(
    host,
    options.value('--repository') ?? '.',
    { role, pullRequest },
    (advice) => (unmade = advice),
  );
  // A client that runs commands in a sandbox often lets them write to the project only.
  const named = pullRequest === null ? '' : ` --pull-request ${pullRequest}`;
  const again = `temrax observe session --role ${role}${named}`;
  const hint = unmade
    ? `Nothing was noted. ${unmade}`
    : `Nothing was noted. In the checkout of the project, run this one command outside the sandbox: ${again}`;
  const answer = { command: 'observe', operation: 'session', exit: EXIT.passed, role, session };
  host.write(JSON.stringify(session === 'not_marked' ? { ...answer, hint } : answer));
  return EXIT.passed;
}

/** Notes the configured role of a work job. It never throws. */
export function markJob(host: MarkHost, id: string, role: string): void {
  try {
    const job = workJobPseudonym(id);
    if (markedRole.test(role)) keep(host, { schemaVersion: 1, kind: 'job-mark', job, role });
  } catch {
    // The page then says that a routed worker ran, without its key.
  }
}

/** Every mark on this host, and the names of the files that hold none that can be read. */
export function readMarks(host: MarkHost) {
  const sessions: SessionMark[] = [];
  const jobs = new Map<string, string>();
  const refused: { digest: string; reason: 'invalid_record' | 'unknown_format_version' }[] = [];
  let folder: string;
  let names: string[];
  try {
    folder = marksOf(host);
    const state = rootState(host.platform, folder);
    if (state === 'absent') return { sessions, jobs, refused, unreadable: false };
    if (state !== 'folder') return { sessions, jobs, refused, unreadable: true };
    names = readdirSync(folder).sort();
  } catch {
    return { sessions, jobs, refused, unreadable: true };
  }
  for (const name of names) {
    if (!MARK_FILE.test(name)) continue;
    const digest = name.slice(0, -'.json'.length);
    try {
      const mark = parseMark(readRecordFile(folder, join(folder, name), MARK_BYTES));
      if (mark === null) refused.push({ digest, reason: 'unknown_format_version' });
      else if (mark.kind === 'job-mark') jobs.set(mark.job, mark.role);
      else sessions.push(mark);
    } catch (error) {
      if (error instanceof TelemetryRecordRefusal || (error as NodeJS.ErrnoException)?.code)
        refused.push({ digest, reason: 'invalid_record' });
      else throw error;
    }
  }
  return { sessions, jobs, refused, unreadable: false };
}
