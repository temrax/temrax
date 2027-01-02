// The deliveries that Temrax refused. `temrax deliver` tells a person why, and this is what `temrax ui`
// shows of it afterwards. A change counts as refused only while a record of this computer shows it: the
// last test run on the head that was delivered, or the gate's own decision.
import {
  checkedOutCommit,
  GitReadFailure,
  mergedTrees,
  openCommits,
  type Attempt,
  type OpenCommits,
  type StoredDecision,
} from '@temrax/observer';
import type { GitHubObservation } from './observe-github.ts';

const GIT_TIMEOUT_MS = 2000;

export interface Refused extends Attempt {
  /** Why, by the codes of the test run or of the gate. */
  readonly reasons: readonly string[];
}

interface MainLine {
  readonly merges: readonly { readonly pullRequest: number | null }[];
  readonly trees: ReadonlySet<string>;
  readonly line?: readonly { readonly commit: string; readonly tree: string }[];
  readonly unregisteredPulls?: ReadonlySet<number>;
}

/** How a test run on the head of an open change ended. `null`: nothing kept it from passing. */
export interface TestRun {
  readonly head: string;
  readonly at: string;
  readonly reason: string | null;
}

/**
 * The delivery that this collection follows: `temrax deliver` starts one in the checkout it delivered and names
 * the pull request, whose head that commit is. Nobody has to ask GitHub for it. A record can name another
 * pull request for the commit, and then the number says nothing.
 */
export async function attemptOf(
  repository: string,
  github: GitHubObservation,
  decisions: readonly StoredDecision[],
  at: string,
): Promise<readonly Attempt[]> {
  if (!github?.pullRequest) return [];
  const { pullRequest, git } = github;
  const head = await checkedOutCommit(repository, git, GIT_TIMEOUT_MS);
  const others = decisions.some((item) => item.head === head && item.pullRequest !== pullRequest);
  return head === null || others ? [] : [{ pullRequest, head, at }];
}

/** The attempts on changes that did not land, with the commits that belong to them. */
export async function openAttempts(
  repository: string,
  main: string,
  { merges, trees, line, unregisteredPulls }: MainLine,
  attempts: readonly Attempt[],
  decisions: readonly StoredDecision[],
): Promise<{ readonly attempts: readonly Attempt[]; readonly commits: OpenCommits }> {
  const landed = new Set<number | null>([
    ...merges.map((merge) => merge.pullRequest),
    ...(unregisteredPulls ?? []),
  ]);
  const decided = decisions.flatMap(({ pullRequest, head, decidedAt }) =>
    decidedAt === null ? [] : [{ pullRequest, head, at: decidedAt }],
  );
  const open = [...attempts, ...decided].filter(({ pullRequest }) => !landed.has(pullRequest));
  const commits = await openCommits(repository, open, main);
  const waits = ({ head }: Attempt) => {
    const node = commits.get(head);
    // Main can hold it after a landing that names no pull request.
    return node !== undefined && !trees.has(node.tree);
  };
  const remaining = open.filter(waits);
  const tip = line?.at(-1);
  if (remaining.length === 0 || !tip) return { attempts: remaining, commits };
  const heads = [...new Set(remaining.map(({ head }) => head))];
  let squashed: readonly (string | null)[];
  try {
    squashed = await mergedTrees(
      repository,
      heads.map((head) => ({ onto: tip.commit, head })),
    );
  } catch (error) {
    if (error instanceof GitReadFailure) return { attempts: remaining, commits };
    throw error;
  }
  const landedHeads = new Set(heads.filter((_, index) => squashed[index] === tip.tree));
  return { attempts: remaining.filter(({ head }) => !landedHeads.has(head)), commits };
}

/** What the last delivery of each open pull request came to, where a record shows that it was refused. */
export function refusedOf(
  attempts: readonly Attempt[],
  decisions: readonly StoredDecision[],
  runs: readonly TestRun[],
): readonly Refused[] {
  /** `undefined`: no record says how it ended. `null`: nothing refused it. */
  const reasonsOf = ({ pullRequest, head, at }: Attempt) => {
    const until = Date.parse(at);
    const said = decisions
      .filter((item) => item.pullRequest === pullRequest && item.head === head)
      .filter(({ decidedAt }) => decidedAt !== null && Date.parse(decidedAt) <= until)
      .toSorted((a, b) => Date.parse(a.decidedAt!) - Date.parse(b.decidedAt!))
      .at(-1);
    const run = runs
      .filter((item) => item.head === head && Date.parse(item.at) <= until)
      .toSorted((a, b) => Date.parse(a.at) - Date.parse(b.at))
      .at(-1);
    // The tests of a delivery run before its gate decides. A red run after a decision is a later delivery.
    if (run?.reason && !(said && Date.parse(said.decidedAt!) > Date.parse(run.at)))
      return [run.reason];
    if (!said?.said) return undefined;
    return said.said.decision === 'block' ? said.said.reasons : null;
  };
  const refused: Refused[] = [];
  for (const own of Map.groupBy(attempts, (item) => item.pullRequest).values())
    for (const attempt of own.toSorted((a, b) => Date.parse(b.at) - Date.parse(a.at))) {
      const reasons = reasonsOf(attempt);
      if (reasons === undefined) continue;
      if (reasons !== null) refused.push({ ...attempt, reasons });
      break;
    }
  return refused;
}
