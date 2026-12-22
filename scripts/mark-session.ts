// Notes the calling client session and the commit it just made (.githooks/post-commit). This
// repository delivers with its own scripts, so the mark that `temrax deliver` leaves for a user comes
// from each commit here. Tests point throwaway repositories at these hooks. Their commits are no
// work, so only a worktree of the repository that owns the hooks leaves a mark. Git waits for the
// hook: load only what a mark needs.
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createPrivateFolder, placesOf } from '../packages/cli/src/places.ts';
import { callingSession, keepSessionMark } from '../packages/telemetry/src/session-mark.ts';
import { hookWorktree } from '../packages/telemetry/src/worktree.ts';

const [owner, facts] = process.argv.slice(2);
// The common Git folder, the worktree and the commit, as the hook read them from Git.
const [shared, checkout, head] = facts!.trim().split(/\r?\n/u);
const caller = callingSession(process.env);
const { native } = realpathSync;
if (caller !== null && native(shared!) === native(join(owner!, '.git'))) {
  const { sessionMarks } = placesOf(native(homedir()));
  createPrivateFolder(sessionMarks, process.platform, process.env);
  const worktree = hookWorktree(process.platform, checkout!, native);
  const at = new Date().toISOString();
  const mark = {
    schemaVersion: 1,
    kind: 'session-mark',
    ...caller,
    worktree,
    head: head!,
    at,
  } as const;
  keepSessionMark(sessionMarks, mark);
}
