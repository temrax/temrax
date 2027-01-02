// How the checks of the last `deliver` for a commit ended (V1.487). A run goes on when its window
// is lost, and then nobody gets the answer. The next `deliver` for the same commit says it in one
// sentence. It is no evidence: nothing reads the file to decide anything, and a file that cannot be
// read or speaks of something else is passed over in silence.
import { resolveCommit, type GitRepository } from '@temrax/verify';
import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanName } from './commands/failure-text.ts';
import type { Host } from './host.ts';
import { rootState } from './observe-root.ts';
import { createOwnFolder, placesOf } from './places.ts';
import { verifyPlaces } from './verify-plan.ts';
import type { verifyMerge } from './verify.ts';

const LIMIT_BYTES = 16 * 1024;

/** The folder of the CLI and, below it, the folder of the stored runs. */
function storeOf(home: string) {
  const { root, state } = placesOf(realpathSync.native(home));
  return { root, folder: join(verifyPlaces(state).root, 'ended') };
}

interface FailedTests {
  readonly failed?: readonly unknown[];
}

/**
 * Keeps how the checks of `commit` ended, and the name of the first test that failed, before the
 * answer goes out. Only checks that ran on this commit count, and only while the checkout still
 * stands on it.
 */
export async function rememberChecks(
  host: Pick<Host, 'platform' | 'environment' | 'home' | 'now'>,
  repo: GitRepository,
  commit: string,
  checked: {
    readonly verification: Awaited<ReturnType<typeof verifyMerge>>;
    /** The commit of a green result that was taken over. */
    readonly original: string | null;
    readonly passed: boolean;
    /** The line that verification wrote. */
    readonly line: string;
  },
): Promise<void> {
  const { verification, original, passed, line } = checked;
  try {
    if (!passed && verification?.execution?.outcome !== 'executed') return;
    if ((verification ? verification.result.candidate : original) !== commit) return;
    if ((await resolveCommit(repo, 'HEAD')) !== commit) return;
    const { failures = [], commands = [] } = JSON.parse(line) as {
      failures?: readonly FailedTests[];
      commands?: readonly FailedTests[];
    };
    const names = (passed ? [] : [...failures, ...commands])
      .flatMap(({ failed = [] }) => failed)
      .filter((name) => typeof name === 'string')
      .map((name) => cleanName(name))
      .filter(Boolean);
    const ended = (host.now?.() ?? new Date()).toISOString();
    const first = names.slice(0, 1);
    const record = { commit, ended, passed, failed: first, more: names.length - first.length };
    const { root, folder } = storeOf(host.home);
    // A link on the way or in the place of a file would lead the write to somebody else's file.
    createOwnFolder(root, folder, host.platform, host.environment);
    const draft = join(folder, `.${randomUUID()}.tmp`);
    writeFileSync(draft, JSON.stringify(record), { flag: 'wx', mode: 0o600 });
    renameSync(draft, join(folder, `${commit}.json`));
  } catch {
    // The sentence is a help. Without it the delivery goes on as it does.
  }
}

interface StoredRun {
  readonly commit: string;
  readonly ended: string;
  readonly passed: boolean;
  /** The first test that failed, if a name is known. */
  readonly failed: readonly string[];
  /** How many further tests failed. */
  readonly more: number;
}

/**
 * Whether a stored run is used: all of it is there as this program writes it, it speaks of this
 * commit, of a moment that has passed, and no part of it contradicts another.
 */
function isWhole(value: unknown, commit: string, now: Date): value is StoredRun {
  const { ended, passed, failed, more, ...rest } = value as StoredRun;
  const at = typeof ended === 'string' ? Date.parse(ended) : NaN;
  return (
    rest.commit === commit &&
    at <= now.getTime() &&
    new Date(at).toISOString() === ended &&
    typeof passed === 'boolean' &&
    Array.isArray(failed) &&
    failed.length <= 1 &&
    failed.every((name) => typeof name === 'string' && cleanName(name) !== '') &&
    Number.isSafeInteger(more) &&
    more >= 0 &&
    (failed.length === 1 || more === 0) &&
    !(passed && failed.length > 0)
  );
}

function earlierRun(
  platform: NodeJS.Platform,
  home: string,
  commit: string,
  now: Date,
): string | null {
  try {
    const { folder } = storeOf(home);
    if (rootState(platform, folder) !== 'folder') return null;
    const file = join(folder, `${commit}.json`);
    const stats = lstatSync(file);
    if (!stats.isFile() || stats.size > LIMIT_BYTES) return null;
    const record: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isWhole(record, commit, now)) return null;
    const { ended, passed, failed, more } = record;
    const others = more > 0 ? `, and ${more} more` : '';
    const how = passed
      ? 'they passed'
      : failed.length === 0
        ? 'they did not pass'
        : `a test failed (${cleanName(failed[0]!)}${others})`;
    return `The checks of an earlier run for this commit ended ${ended.slice(0, 10)} ${ended.slice(11, 16)} UTC: ${how}.`;
  } catch {
    return null;
  }
}

/** Says how the checks of the last run for this commit ended, where the progress of `deliver` is said. */
export function sayEarlierRun(
  host: Pick<Host, 'platform' | 'home' | 'now' | 'terminal' | 'output'>,
  commit: string,
): void {
  const now = host.now?.() ?? new Date();
  const sentence = earlierRun(host.platform, host.home, commit, now);
  if (sentence === null) return;
  try {
    const terminal = host.terminal?.();
    if (terminal) terminal.show(sentence);
    else host.output('stderr', Buffer.from(`${sentence}\n`));
  } catch {
    // A broken channel is no reason to stop.
  }
}
