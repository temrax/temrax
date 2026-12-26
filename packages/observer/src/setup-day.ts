// Since when the sessions of a project can say anything about its work with Temrax. What ended before
// belongs to no change that Temrax delivered, and a year of it is most of what a first reading reads.
import type { LandedHead, LineEntry } from './deliveries.ts';
import { blobsAt, commitsOffMain, GitReadFailure, isShallow, knownCommits } from './local-git.ts';

const CONFIGURATION = 'temrax.config.json';
const DAY_MS = 24 * 60 * 60 * 1000;

export interface SetupDay {
  /** When the project got Temrax: its configuration on the main line, or an earlier command. */
  readonly setUpAt: string;
  /** Sessions that ended before this time are of no use. */
  readonly since: string;
}

export interface SetupInput {
  /** The main line, the oldest commit first. */
  readonly line: readonly LineEntry[];
  /** When Temrax commands ran for this project, in ms since the epoch. */
  readonly marks: readonly number[];
  /** The heads of changes. One that names its landing counts only when it landed since the setup. */
  readonly heads: readonly LandedHead[];
  readonly now: number;
}

/**
 * The setup is the earliest sign of Temrax that is there: its first release left no marks, and a command
 * can run before the configuration lands. A change that landed since can be older, so its first commit
 * moves the time back. `null`: nothing shows it, and every session counts as possible work.
 */
export async function readSetupDay(
  repository: string,
  { line, marks, heads, now }: SetupInput,
): Promise<SetupDay | null> {
  try {
    // The visible history may include both sides of a later setup.
    if (await isShallow(repository)) return null;
    const held = await blobsAt(
      repository,
      line.map(({ commit }) => commit),
      CONFIGURATION,
    );
    const index = held.findIndex((blob) => blob !== null);
    // The oldest commit here holds it already. In a shallow clone that says nothing about when it came.
    if (index < 1) return null;
    const setUpAt = marks.reduce(
      (first, at) => (at < first ? at : first),
      Date.parse(line[index]!.mergedAt),
    );
    // A clock was wrong.
    if (!(setUpAt <= now)) return null;
    const landed = new Set(line.slice(index).map(({ commit }) => commit));
    const known = await knownCommits(repository, [
      ...new Set(
        heads
          .filter(({ landing }) => landing === undefined || landed.has(landing))
          .map(({ head }) => head),
      ),
    ]);
    const tips = [line.at(-1)!.commit, ...known];
    let begun = setUpAt;
    // Parts keep the command line below the system's limit.
    for (let start = 0; start < tips.length; start += 400) {
      const part = tips.slice(start, start + 400);
      const commits = await commitsOffMain(repository, part, line[index - 1]!.commit);
      for (const commit of commits.split('\n')) {
        if (commit === '') continue;
        const written = Number(commit.split('\0')[3]) * 1000;
        // Not a number is no proof of a later time.
        if (!(written >= begun)) begun = Number.isFinite(written) ? written : -Infinity;
      }
    }
    if (begun - DAY_MS < 0) return null;
    return {
      setUpAt: new Date(setUpAt).toISOString(),
      since: new Date(begun - DAY_MS).toISOString(),
    };
  } catch (error) {
    if (error instanceof GitReadFailure) return null;
    throw error;
  }
}
