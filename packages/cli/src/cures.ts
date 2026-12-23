// What a user does next when Temrax stops: one sentence for each stop a new project meets first.
// `temrax init`, `temrax verify` and `temrax deliver` say the same (`docs/design/verify-command.md`,
// "What a stopped run says"). A sentence decides nothing.
import { untrackedAdditions, type GitRepository } from '@temrax/verify';
import type { CommandAnswer } from './commands/answer.ts';
import type { RedStep } from './red-steps.ts';

const NAMED = 5;
const AGAIN = 'Repair the cause, commit and run Temrax again.';
const OWN_COMMAND =
  'or delete temrax.config.json and run temrax init again with your own --test-command and --test-reports.';

function someOf(paths: readonly string[]): string {
  const names = paths.slice(0, NAMED).map((path) => JSON.stringify(path));
  const more = paths.length > NAMED ? ` and ${paths.length - NAMED} more` : '';
  return names.join(', ') + more;
}

export const cures = {
  noChange:
    'There is no change against the base: commit your change on a branch of its own and run Temrax there. "temrax verify" also takes an earlier commit under --base.',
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
  notFound: (tools: readonly string[]) =>
    `Temrax cannot find the test tool ${tools.join(', ')}: install the dependencies of the project. If it has a package-lock.json or pnpm-lock.yaml, that file has to name the tool as well.`,
  checksUnread: (reason: string, target: string | null) => {
    const what = target === null ? reason : `${reason} at "${target}"`;
    return /_unavailable$|^launcher_unknown$/u.test(reason)
      ? `Temrax cannot tell which tool checks this project (${what}): declare the tool in package.json, such as "typescript" for a tsconfig.json, and commit a package-lock.json or pnpm-lock.yaml that names it.`
      : `Temrax cannot read the checks of this project (${what}): correct what is named there, ${OWN_COMMAND}`;
  },
  notOnPath: (tool: string) => `Install "${tool}" and make sure that PATH names its folder.`,
  notListed:
    'Temrax could not list the tests: install the dependencies of the project, then run its test command in this checkout to see the error.',
  noReport:
    'A test command ended without a result that counts: "problems" says why. If the command or its "reports" are wrong, correct temrax.config.json on the default branch first, because Temrax checks a change with the configuration of its base.',
  noResult:
    'The run gave no test result: make sure that at least one test runs and is not skipped.',
  untracked: (paths: readonly string[]) =>
    `The checkout holds what is neither committed nor ignored: ${someOf(paths)}. Commit what belongs to your change, and add what a command left behind to .gitignore. Git status does not show an empty folder.`,
  unread: (paths: readonly string[]) =>
    `Temrax cannot read what lies in the checkout: ${someOf(paths)}. Give yourself the right to read it, or move it out of the checkout.`,
  queueRequired:
    'The main branch is protected on GitHub and has no merge queue. Temrax moves main itself and cannot do that here. Verify the change with temrax verify run and merge the pull request on GitHub yourself, or set up a merge queue where GitHub offers one.',
  redTest: `A test failed: its name and the file with its message stand under "failures". ${AGAIN}`,
  redStep: (steps: readonly string[]) =>
    `The step ${steps.join(', ')} failed and left no report of a failed test. Run the same tool in this checkout to see why. ${AGAIN}`,
  redTestOfCommand: `A test failed: its name stands under "failed", and the file under "output" holds what the command printed. ${AGAIN}`,
  otherHost: (host: string) =>
    `Temrax works with repositories on github.com. This one is on ${host}.`,
  planHolds:
    'The plan holds for the title and the text of the pull request as they are now. Leave them as they are and put evidence into a comment: a change of the title or the text needs a new plan.',
  planMissing: (role: string) =>
    `This change needs a current QA plan of the role "${role}". Run temrax qa, then temrax deliver again.`,
  planAndReviewMissing: (role: string) =>
    `This change needs a current QA plan and a current review of the role "${role}". Run temrax qa, then temrax review run, then temrax deliver again. What is current costs nothing.`,
  planBlocked: (role: string) =>
    `The QA plan of the role "${role}" is blocked, and its findings say why. Correct what they name, commit, push and run temrax qa, then temrax deliver again.`,
  reviewMissing: (role: string) =>
    `This change needs a current review of the role "${role}". Run temrax review run, then temrax deliver again.`,
  changesRequested: (role: string) =>
    `The review of the role "${role}" asks for changes. Correct the findings, commit, push and run temrax review run, then temrax deliver again.`,
  redCommand: `A test command failed before it reported a failed test, for example because the build does not compile. The end of the file under "output" shows the cause. ${AGAIN}`,
  silentCommand: `A test command failed before it reported a failed test, and it printed nothing. Run it in this checkout to see why. ${AGAIN}`,
} as const;

/** Why the base commit gives no verification, for the stops of `readBase`; `null` for any other. */
export function baseCure(stop: string, detail: Readonly<Record<string, unknown>>): string | null {
  switch (stop) {
    case 'configuration_refused':
      return detail['code'] === 'source_unavailable'
        ? 'The base commit has no temrax.config.json. Run temrax init, commit its files to the default branch and start again.'
        : `Temrax cannot use the temrax.config.json of the base commit (${String(detail['code'])}). Correct it on the default branch first.`;
    case 'base_unresolved':
      return 'This repository has no commit with the ID given to --base. Fetch the base and pass its full ID.';
    case 'unsafe_git_configuration':
      return `The Git configuration of this repository can start other programs. Remove these settings: ${String(detail['keys'])}.`;
    case 'adapter_unknown':
    case 'checks_unsupported':
    case 'commands_unsupported':
    case 'format_unknown':
    case 'store_unsupported':
      return `The temrax.config.json of the base commit asks for something this version of Temrax does not know (${stop}). Correct it on the default branch first, or install the version it was written for.`;
    default:
      return null;
  }
}

/**
 * The line to type when the gate waits for a review or a QA plan, or `null`. The QA plan comes first,
 * because the reviewer reads it. Then come changes that a review asks for, which end its round for
 * every role. An outdated one of these waits for a new review instead: the work goes on already. The
 * decision does not say which roles plan and which review, so `duties` names them.
 */
export function gateCure(
  decision: {
    readonly reasons: readonly { readonly code: string; readonly role: string | null }[];
    readonly required: { readonly assignments: readonly { readonly role: string }[] };
  },
  duties: { readonly planners: readonly string[]; readonly reviewers: readonly string[] },
): string | null {
  const { reasons, required } = decision;
  const has = (role: string, ...codes: string[]) =>
    reasons.some((reason) => reason.role === role && codes.includes(reason.code));
  const isOpen = (role: string) => has(role, 'assignment_missing', 'record_stale');
  const open = required.assignments.filter(({ role }) => isOpen(role));
  const isPlanner = ({ role }: { readonly role: string }) => duties.planners.includes(role);
  const plan = open.find(isPlanner);
  // The reasons do not say which of the two is missing for a role that has both duties.
  if (plan)
    return duties.reviewers.includes(plan.role)
      ? cures.planAndReviewMissing(plan.role)
      : cures.planMissing(plan.role);
  const halted = required.assignments.find(
    (entry) => isPlanner(entry) && has(entry.role, 'result_blocked', 'result_owner_needed'),
  );
  if (halted) return cures.planBlocked(halted.role);
  const red = required.assignments.find(
    ({ role }) => has(role, 'changes_requested') && !isOpen(role),
  );
  if (red) return cures.changesRequested(red.role);
  const review = open[0];
  return review === undefined ? null : cures.reviewMissing(review.role);
}

/** The sentence for a run that ended without a green result, or `null` when there is none. */
export function runCure(
  reason: string | null,
  uninstalled: readonly string[],
  commands: readonly CommandAnswer[] | undefined,
  failures: readonly RedStep[] = [],
  unread: readonly string[] = [],
): string | null {
  switch (reason) {
    case 'inventory_missing':
    case 'runner_unqualified':
      if (uninstalled.length > 0) return cures.notInstalled(uninstalled);
      return reason === 'inventory_missing' ? cures.notListed : null;
    case 'no_results':
      if (unread.length > 0) return cures.unread(unread);
      return commands === undefined ? cures.noResult : cures.noReport;
    case 'red_evidence':
      if (commands === undefined)
        return failures.some(({ details }) => details !== undefined)
          ? cures.redTest
          : cures.redStep(failures.map(({ step }) => step));
      if (commands.some(({ failed }) => failed.length > 0)) return cures.redTestOfCommand;
      return commands.some(({ exit, output }) => exit !== 0 && output !== undefined)
        ? cures.redCommand
        : cures.silentCommand;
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
