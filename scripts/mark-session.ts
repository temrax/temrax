// Notes the calling client session and the commit it just made (.githooks/post-commit). This
// repository delivers with its own scripts, so the mark that `temrax deliver` leaves for a user comes
// from each commit here. Tests point throwaway repositories at these hooks. Their commits are no
// work, so only a worktree of the repository that owns the hooks leaves a mark.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { markSession } from '../packages/cli/src/session-mark.ts';

const owner = realpathSync.native(join(process.argv[2]!, '.git'));
const shared = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
  encoding: 'utf8',
  windowsHide: true,
}).trim();
const { platform, env: environment } = process;
if (realpathSync.native(shared) === owner)
  await markSession({ platform, environment, home: homedir() }, process.cwd());
