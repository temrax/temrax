// What other computers reported about the landed changes of this project. Everybody who may push can
// write such a result, so it is matched against the main line that Git shows here, and the verdict is
// worked out from its counts. It never enters a count, a cost or a gate.
import type { LineEntry } from './deliveries.ts';
import { openBecause } from './landing-proof.ts';

/** Only the facts the observer needs. The caller reads the exact record. */
export interface SharedRecord {
  /** The commit on the main line that the report is about. */
  readonly landed: string;
  readonly base: string;
  readonly tree: string;
  readonly request: boolean | null;
  readonly criteria: {
    readonly test: number;
    readonly check: number;
    readonly file: number;
    readonly open: number;
    readonly unreadable: number;
  };
}

export type SharedAnswer<R extends SharedRecord = SharedRecord> =
  | { readonly commit: string; readonly state: 'verified' | 'open'; readonly result: R }
  | { readonly commit: string; readonly state: 'none' };

/** The verdict is never sent. Whoever reads works it out by the rule for a proof of this computer. */
export function sharedState({ criteria, request }: SharedRecord): 'verified' | 'open' {
  const proven = criteria.test + criteria.check + criteria.file;
  return openBecause({ ...criteria, proven, request }) === null ? 'verified' : 'open';
}

/** Two computers can have reported one change. What one of them left open stays open. */
function byLanding<R extends SharedRecord>(results: readonly R[]): ReadonlyMap<string, R> {
  const found = new Map<string, R>();
  for (const result of results) {
    const other = found.get(result.landed);
    if (!other || (sharedState(other) === 'verified' && sharedState(result) === 'open'))
      found.set(result.landed, result);
  }
  return found;
}

/**
 * The changes on the main line, newest first, each with its shared result. A result counts only for
 * the landed commit it names, with the files that commit has, on a base that main held before it. The
 * commits between that base and the landing belong to the same change.
 */
export function sharedAnswers<R extends SharedRecord>(
  line: readonly Pick<LineEntry, 'commit' | 'tree'>[],
  results: readonly R[],
  limit = 50,
): SharedAnswer<R>[] {
  const places = new Map(line.map(({ commit }, index) => [commit, index]));
  const shared = byLanding(results);
  const answers: SharedAnswer<R>[] = [];
  for (let index = line.length - 1; index >= 0 && answers.length < limit;) {
    const { commit, tree } = line[index]!;
    const result = shared.get(commit);
    const base = result === undefined ? undefined : places.get(result.base);
    if (result !== undefined && result.tree === tree && base !== undefined && base < index) {
      answers.push({ commit, state: sharedState(result), result });
      index = base;
    } else {
      answers.push({ commit, state: 'none' });
      index--;
    }
  }
  return answers;
}
