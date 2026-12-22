// Who is at work: the commands that show it leave one small mark with the calling client session and
// the commit it works on. `temrax observe` counts the usage of that session by these marks. A mark is
// never needed: whatever fails here, the command runs as if there were none (REQ-OBS-001).
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkedOutCommit } from '@temrax/observer';
import {
  callingSession,
  hookWorktree,
  MARK_BYTES,
  parseSessionMark,
  readRecordFile,
  TelemetryRecordRefusal,
  type SessionMark,
} from '@temrax/telemetry';
import type { Host } from './host.ts';
import { checkoutOf, rootState } from './observe-root.ts';
import { parseOptions } from './options.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import { gitExecutable } from './settings.ts';

type MarkHost = Pick<Host, 'platform' | 'environment' | 'home' | 'now'>;

export const MARK_SOURCE = 'session-mark';
const GIT_TIMEOUT_MS = 2000;
const MARK_FILE = /^[0-9a-f]{64}\.json$/u;

const marksOf = (host: MarkHost) => placesOf(realpathSync.native(host.home)).sessionMarks;

/** Marks the commit that the checkout around `folder` stands on. It never throws. */
export async function markSession(host: MarkHost, folder: string): Promise<void> {
  try {
    const caller = callingSession(host.environment);
    if (caller === null) return;
    const at = (host.now?.() ?? new Date()).toISOString();
    const checkout = checkoutOf(realpathSync.native(resolve(folder)));
    if (checkout === null) return;
    const git = gitExecutable(host, parseOptions([], {}));
    const head = await checkedOutCommit(checkout, git, GIT_TIMEOUT_MS);
    if (head === null) return;
    const worktree = hookWorktree(host.platform, checkout, realpathSync.native);
    const mark: SessionMark = {
      schemaVersion: 1,
      kind: 'session-mark',
      ...caller,
      worktree,
      head,
      at,
    };
    const text = JSON.stringify(mark);
    const folderOfMarks = marksOf(host);
    createPrivateFolder(folderOfMarks, host.platform, host.environment);
    if (rootState(host.platform, folderOfMarks) !== 'folder') return;
    const draft = join(folderOfMarks, `.${randomUUID()}.tmp`);
    writeFileSync(draft, text, { flag: 'wx', mode: 0o600 });
    renameSync(draft, join(folderOfMarks, `${sha256(text)}.json`));
  } catch {
    // Observation is optional. Even a message could disclose where the project is.
  }
}

const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

// The commands that only somebody at work on a change starts. The subcommand names one operation.
const MARKED = new Set(['deliver', 'qa', 'review run', 'verify run']);

/** Marks the caller of a command that shows work on a change. */
export async function markCaller(host: Host, argv: readonly string[]): Promise<void> {
  const [name = '', operation = ''] = argv;
  if (!MARKED.has(name) && !MARKED.has(`${name} ${operation}`)) return;
  const at = argv.indexOf('--repository');
  await markSession(host, (at === -1 ? undefined : argv[at + 1]) ?? '.');
}

/** Every mark on this host, and the names of the files that hold none. */
export function readSessionMarks(host: MarkHost) {
  const marks: SessionMark[] = [];
  const refused: string[] = [];
  let sessionMarks: string;
  let names: string[];
  try {
    sessionMarks = marksOf(host);
    if (rootState(host.platform, sessionMarks) !== 'folder') return { marks, refused };
    names = readdirSync(sessionMarks).sort();
  } catch {
    return { marks, refused };
  }
  for (const name of names) {
    if (!MARK_FILE.test(name)) continue;
    try {
      marks.push(
        parseSessionMark(readRecordFile(sessionMarks, join(sessionMarks, name), MARK_BYTES)),
      );
    } catch (error) {
      if (!(error instanceof TelemetryRecordRefusal)) throw error;
      refused.push(name.slice(0, -'.json'.length));
    }
  }
  return { marks, refused };
}
