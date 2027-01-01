// How the last run of `deliver` for a commit ended (V1.487). A run goes on when its window is
// lost, and then nobody gets the answer. The next `deliver` for the same commit says it in one
// sentence. It is no evidence: nothing reads the file to decide anything, and a file that cannot be
// read or speaks of something else is passed over in silence.
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cleanName } from './commands/failure-text.ts';
import type { Host } from './host.ts';
import { placesOf } from './places.ts';
import { verifyPlaces } from './verify-plan.ts';

const LIMIT_BYTES = 16 * 1024;

const folderOf = (home: string) => join(verifyPlaces(placesOf(home).state).root, 'ended');
const fileOf = (home: string, commit: string) => join(folderOf(home), `${commit}.json`);

interface FailedTests {
  readonly failed?: readonly unknown[];
}

/**
 * Keeps how a run ended, and the name of the first test that failed, before the answer goes out.
 * `answer` is the line that verification wrote.
 */
export function rememberRun(
  host: Pick<Host, 'home' | 'now'>,
  commits: readonly string[],
  passed: boolean,
  answer: string,
): void {
  try {
    const { failures = [], commands = [] } = JSON.parse(answer) as {
      failures?: readonly FailedTests[];
      commands?: readonly FailedTests[];
    };
    const names = (passed ? [] : [...failures, ...commands])
      .flatMap(({ failed = [] }) => failed)
      .filter((name) => typeof name === 'string')
      .map(cleanName)
      .filter(Boolean);
    const ended = (host.now?.() ?? new Date()).toISOString();
    const first = names.slice(0, 1);
    mkdirSync(folderOf(host.home), { recursive: true, mode: 0o700 });
    for (const commit of new Set(commits)) {
      const file = fileOf(host.home, commit);
      const record = { commit, ended, passed, failed: first, more: names.length - first.length };
      writeFileSync(`${file}.${process.pid}`, JSON.stringify(record), { mode: 0o600 });
      renameSync(`${file}.${process.pid}`, file);
    }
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

function earlierRun(home: string, commit: string, now: Date): string | null {
  try {
    const file = fileOf(home, commit);
    const stats = lstatSync(file);
    if (!stats.isFile() || stats.size > LIMIT_BYTES) return null;
    const record: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!isWhole(record, commit, now)) return null;
    const { ended, passed, failed, more } = record;
    const others = more > 0 ? `, and ${more} more` : '';
    const how = passed
      ? 'the checks passed'
      : failed.length === 0
        ? 'the checks did not pass'
        : `a test failed (${cleanName(failed[0]!)}${others})`;
    return `An earlier run for this commit ended ${ended.slice(0, 10)} ${ended.slice(11, 16)} UTC: ${how}.`;
  } catch {
    return null;
  }
}

/** Says how the last run for this commit ended, where the progress of `deliver` is said. */
export function sayEarlierRun(
  host: Pick<Host, 'home' | 'now' | 'terminal' | 'output'>,
  commit: string,
): void {
  const sentence = earlierRun(host.home, commit, host.now?.() ?? new Date());
  if (sentence === null) return;
  try {
    const terminal = host.terminal?.();
    if (terminal) terminal.show(sentence);
    else host.output('stderr', Buffer.from(`${sentence}\n`));
  } catch {
    // A broken channel is no reason to stop.
  }
}
