// What a user does next when Temrax stops: one sentence for each stop a new project meets first.
// `temrax init`, `temrax verify` and `temrax deliver` say the same (`docs/design/verify-command.md`,
// "What a stopped run says"). A sentence decides nothing.
import { untrackedAdditions, type GitRepository } from '@temrax/verify';
import type { CommandAnswer } from './commands/answer.ts';

const NAMED = 5;
const AGAIN = 'Repair the cause, commit and run Temrax again.';
const OWN_COMMAND =
  'or delete temrax.config.json and run temrax init again with your own --test-command and --test-reports.';

export const cures = {
  noChange:
    'There is no change against the base: commit your change on a branch of its own and run Temrax there, or give an earlier commit to --base.',
  scriptUnread:
    'Temrax cannot read the "test" script in package.json: use "node --test" without options, "vitest run" or "playwright test", ' +
    OWN_COMMAND,
  testsUnread:
    'Temrax cannot read which tests this project has: check the project file and the configuration of its test tool, ' +
    OWN_COMMAND,
  noNodeTest:
    'Temrax found no test: add a test file and run it with "node --test" without options, "vitest run" or "playwright test" as the "test" script in package.json.',
  noPythonTest:
    'Temrax found no test: add a test file that pytest finds, such as tests/test_example.py.',
  notInstalled: (tools: readonly string[]) =>
    `The test tool ${tools.join(', ')} is not installed in this checkout: install the locked dependencies of the project, such as with "npm ci".`,
  notOnPath: (tool: string) => `Install "${tool}" and make sure that PATH names its folder.`,
  notListed:
    'Temrax could not list the tests: install the dependencies of the project, then run its test command in this checkout to see the error.',
  noReport:
    'A test command ended without a result that counts: "problems" says why. If the command or its "reports" are wrong, correct temrax.config.json on the default branch first, because Temrax checks a change with the configuration of its base.',
  noResult:
    'The run gave no test result: make sure that at least one test runs and is not skipped.',
  untracked: (paths: readonly string[]) => {
    const names = paths.slice(0, NAMED).map((path) => JSON.stringify(path));
    const more = paths.length > NAMED ? ` and ${paths.length - NAMED} more` : '';
    return `The checkout holds what is neither committed nor ignored: ${names.join(', ')}${more}. Remove it, or add it to .gitignore and commit that. Git status does not show an empty folder.`;
  },
  redTest: `A test failed: its name and the file with its message stand under "failures". ${AGAIN}`,
  redTestOfCommand: `A test failed: its name stands under "failed", and the file under "output" holds what the command printed. ${AGAIN}`,
  otherHost: (host: string) =>
    `Temrax works with repositories on github.com. This one is on ${host}.`,
  planHolds:
    'The plan holds for the title and the text of the pull request as they are now. Leave them as they are and put evidence into a comment: a change of the title or the text needs a new plan.',
  planMissing: (role: string) =>
    `This change needs a current QA plan of the role "${role}". Run temrax qa, then temrax deliver again.`,
  reviewMissing: (role: string) =>
    `This change needs a current review of the role "${role}". Run temrax review run, then temrax deliver again.`,
  redCommand: `A test command failed before it reported a failed test, for example because the build does not compile. The end of the file under "output" shows the cause. ${AGAIN}`,
} as const;

/**
 * The line to type when the gate waits for a review or a QA plan, or `null`. The QA plan comes first,
 * because the reviewer reads it. The decision does not say which roles plan, so `planners` names them.
 */
export function gateCure(
  decision: {
    readonly reasons: readonly { readonly code: string; readonly role: string | null }[];
    readonly required: { readonly assignments: readonly { readonly role: string }[] };
  },
  planners: readonly string[],
): string | null {
  const { reasons, required } = decision;
  const waits = (role: string) =>
    reasons.some(
      (reason) =>
        reason.role === role && ['assignment_missing', 'record_stale'].includes(reason.code),
    );
  const open = required.assignments.filter(({ role }) => waits(role));
  const plan = open.find(({ role }) => planners.includes(role));
  if (plan) return cures.planMissing(plan.role);
  const review = open[0];
  return review === undefined ? null : cures.reviewMissing(review.role);
}

/** The sentence for a run that ended without a green result, or `null` when there is none. */
export function runCure(
  reason: string | null,
  uninstalled: readonly string[],
  commands: readonly CommandAnswer[] | undefined,
): string | null {
  switch (reason) {
    case 'inventory_missing':
    case 'runner_unqualified':
      if (uninstalled.length > 0) return cures.notInstalled(uninstalled);
      return reason === 'inventory_missing' ? cures.notListed : null;
    case 'no_results':
      return commands === undefined ? cures.noResult : cures.noReport;
    case 'red_evidence':
      if (commands === undefined) return cures.redTest;
      return commands.some(({ failed }) => failed.length > 0)
        ? cures.redTestOfCommand
        : cures.redCommand;
    default:
      return null;
  }
}

/** Names what lies beside the commit in an unclean checkout; `null` when only tracked files differ. */
export async function untrackedCure(target: GitRepository, commit: string): Promise<string | null> {
  try {
    const paths = await untrackedAdditions(target, commit);
    return paths.length === 0 ? null : cures.untracked(paths);
  } catch {
    // The checkout is refused already; only its names are lost.
    return null;
  }
}
