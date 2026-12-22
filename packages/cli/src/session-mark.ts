// Who is at work: the commands that show it leave one small mark with the calling client session and
// the commit it works on. `temrax observe` counts the usage of that session by these marks. A mark is
// never needed: whatever fails here, the command runs as if there were none (REQ-OBS-001).
import { createHash, randomUUID } from 'node:crypto';
import { realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { checkedOutCommit } from '@temrax/observer';
import { callingSession, hookWorktree, type SessionMark } from '@temrax/telemetry';
import type { Host } from './host.ts';
import { checkoutOf, rootState } from './observe-root.ts';
import { parseOptions } from './options.ts';
import { createPrivateFolder, placesOf } from './places.ts';
import { gitExecutable } from './settings.ts';

type MarkHost = Pick<Host, 'platform' | 'environment' | 'home' | 'now'>;

const GIT_TIMEOUT_MS = 2000;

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
