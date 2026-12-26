// What a user does next when Temrax stops: one sentence for each stop a new project meets first.
// `temrax init`, `temrax verify` and `temrax deliver` say the same (`docs/design/verify-command.md`,
// "What a stopped run says"). A sentence decides nothing.
import { untrackedAdditions, type GitRepository } from '@temrax/verify';
import type { CommandAnswer } from './commands/answer.ts';
import type { RedStep } from './red-steps.ts';

const NAMED = 5;
const AGAIN = 'Repair the cause, commit, push and run Temrax again.';
const OWN_COMMAND =
  'or configure your test commands and reports in evidence.stack on the default branch. Use schemaVersion 10 and the command adapter. Keep all review rules and other settings.';

/** What an operating system writes into a folder by itself. */
const SYSTEM_FILE = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/iu;
const OWN_LIST =
  'Your own ignore list and .git/info/exclude do not count, because they are not part of the commit.';
const isMissingPytestProblem = (problem: string) =>
  /\bNo module named\s+(?:'pytest'|"pytest"|pytest)(?![A-Za-z0-9_-]|\.[A-Za-z0-9_])/u.test(problem);

const ENVIRONMENT_FAILURE =
  /\b(?:process\.env|os\.environ|os\.getenv|System\.getenv|std::env|Environment\.GetEnvironmentVariable|environment variable|env\s+var|ECONNREFUSED|ENOTFOUND|EACCES|ETIMEDOUT|DATABASE_URL|API_KEY|AUTH_TOKEN|ACCESS_TOKEN|SECRET_KEY|CLIENT_SECRET)\b|\bENV\[|\b(?:not set|must be set|is required|missing)\b[^\n]{0,60}\b[A-Z][A-Z0-9_]{2,}\b|\b[A-Z][A-Z0-9_]{2,}\b[^\n]{0,60}\b(?:not set|must be set|is not defined|missing|undefined)\b|KeyError:\s*['"][A-Z][A-Z0-9_]{2,}['"]/u;

const RUST_BACKTRACE_LINE = /^[^\n]*\bRUST_BACKTRACE\b[^\n]*$/gmu;

/** Whether failure text looks like a test that could depend on a shell environment variable. */
export function mayNeedEnvironment(text: string): boolean {
  return ENVIRONMENT_FAILURE.test(text.replaceAll(RUST_BACKTRACE_LINE, ''));
}

/** One-sentence summary placed first in a merged delivery answer. */
export function deliveryMergedMessage({
  cases,
  head,
  pullRequest,
  branch,
}: {
  readonly cases: { readonly passed: number; readonly skipped: number } | null;
  readonly head: string;
  readonly pullRequest: number;
  readonly branch: string;
}): string {
  const shortHead = head.slice(0, 7);
  let tests = 'Tests passed';
  if (cases !== null && cases.passed > 0) {
    if (cases.skipped > 0) {
      tests = `${cases.passed} ${cases.passed === 1 ? 'test' : 'tests'} passed (${cases.skipped} skipped)`;
    } else {
      tests = cases.passed === 1 ? '1 test passed' : `All ${cases.passed} tests passed`;
    }
  }
  return `${tests} on commit ${shortHead}. Pull request #${pullRequest} is merged into ${branch}.`;
}

function someOf(paths: readonly string[]): string {
  const names = paths.slice(0, NAMED).map((path) => JSON.stringify(path));
  const more = paths.length > NAMED ? ` and ${paths.length - NAMED} more` : '';
  return names.join(', ') + more;
}

const span = (ms: number) =>
  ms % 60_000 === 0 ? `${ms / 60_000} minutes` : `${ms / 1000} seconds`;

/**
 * The sentence about a step that failed on its first attempt and passed on the second. The names come
 * from the change, so none of their control characters reaches the terminal.
 */
export function passedOnSecond(retried: readonly RedStep[]): string {
  const names = retried.flatMap(({ step, failed }) =>
    failed.length === 0 ? [`the step ${step}`] : failed.map((name) => `${name} (${step})`),
  );
  return `Failed on the first attempt and passed on the second: ${someOf(names)}. Temrax repeats a red test step once. Look for the reason, because the same commit gave two results.`.replaceAll(
    /\p{Cc}/gu,
    '?',
  );
}

const isMissingPhpDependencies = (problem: string) =>
  /^Could not open input file: [^"\s]+[/\\](?:phpunit|pest|simple-phpunit)$/iu.test(problem) ||
  /^Unable to find the `simple-phpunit` script in `[^`\r\n]+`\.\r?$/mu.test(problem);

export const cures = {
  noChange:
    'There is no change against the base: commit your change on a branch of its own and run Temrax there. For --base, use the full ID of an earlier commit that already contains temrax.config.json.',
  scriptUnread:
    'Temrax cannot read the "test" script in package.json: use "node --test" for Node and remove only unsupported options. Keep all file patterns because dropping them can skip tests. Temrax also reads "vitest run" and "playwright test". For other scripts, specify --test-command and --test-reports during setup.',
  testsUnread:
    'Temrax cannot read which tests this project has: check the project file and the configuration of its test tool, ' +
    OWN_COMMAND,
  noNodeTest:
    'Temrax found no test: add a test file and run it with "node --test" without options, "vitest run" or "playwright test" as the "test" script in package.json.',
  noPythonTest:
    'Temrax found no test: add a test file that pytest finds, such as tests/test_example.py.',
  notInstalled: (tools: readonly string[]) =>
    `The test tool ${tools.join(', ')} is not installed in this checkout. With only pnpm-lock.yaml run "pnpm install --frozen-lockfile", or with only package-lock.json run "npm ci".`,
  notFound: (tools: readonly string[]) =>
    `Temrax cannot find the test tool ${tools.join(', ')}: install the dependencies of the project. If it has a package-lock.json or pnpm-lock.yaml, that file has to name the tool as well.`,
  checksUnread: (reason: string, target: string | null) => {
    const what = target === null ? reason : `${reason} at "${target}"`;
    if (
      reason === 'mixed_lockfiles' ||
      (reason === 'launcher_unknown' &&
        (target === 'package-lock.json' || target === 'npm-shrinkwrap.json'))
    )
      return `Temrax cannot read the project's tools (${what}). Check for mixed lockfiles and use one package manager with a single root lockfile (package-lock.json or pnpm-lock.yaml) that lists the tool.`;
    return /_unavailable$|^launcher_unknown$/u.test(reason)
      ? `Temrax cannot tell which tool checks this project (${what}): declare the tool in package.json, such as "typescript" for a tsconfig.json, and commit a package-lock.json or pnpm-lock.yaml that names it.`
      : `Temrax cannot read the checks of this project (${what}): correct what is named there, ${OWN_COMMAND}`;
  },
  notOnPath: (tool: string) =>
    `Temrax cannot find a usable "${tool}" on its PATH. If it works in your shell, start Temrax with the same PATH. Otherwise, install it or add its folder to PATH.`,
  notListed:
    'Temrax could not list the tests: install the dependencies of the project, then run its test command in this checkout to see the error.',
  noReport:
    'A test command ended without a result that counts: "problems" says why, and "output" holds what it printed. Check that project dependencies are installed and built before assuming the setup is wrong. If the command or its "reports" are wrong, correct temrax.config.json on the default branch first, because Temrax checks a change with the configuration of its base.',
  noResult:
    'The run gave no test result: make sure that at least one test runs and is not skipped.',
  untracked: (paths: readonly string[]) => {
    const found = `The checkout holds what is neither committed nor ignored by a .gitignore in the project: ${someOf(paths)}.`;
    // An entry that ends in "/" is a folder and has no name here.
    const names = [...new Set(paths.map((path) => path.slice(path.lastIndexOf('/') + 1)))];
    return names.every((name) => SYSTEM_FILE.test(name))
      ? `${found} The operating system writes such files by itself. Add the ${names.length === 1 ? 'line' : 'lines'} ${someOf(names)} to .gitignore and commit it. ${OWN_LIST}`
      : `${found} Commit what belongs to your change, and add what a command left behind to .gitignore. ${OWN_LIST} Git status does not show an empty folder.`;
  },
  unread: (paths: readonly string[]) =>
    `Temrax cannot read what lies in the checkout: ${someOf(paths)}. Give yourself the right to read it, or move it out of the checkout.`,
  queueRequired:
    'The main branch is protected on GitHub and has no merge queue. Temrax moves main itself and cannot do that here. Verify the change with temrax verify run and merge the pull request on GitHub yourself, or set up a merge queue where GitHub offers one.',
  queueRequiredFor: (branch: string) =>
    `The ${branch} branch is protected on GitHub and has no merge queue. Temrax moves ${branch} itself and cannot do that here. Verify the change with temrax verify run and merge the pull request on GitHub yourself, or set up a merge queue where GitHub offers one.`,
  // Temrax reads none of the user's own configuration, so a setting there does no harm.
  gitSettings: (keys: readonly string[]) =>
    `This repository has Git settings of its own that can start another program or change what Temrax reads: ${someOf(keys)}. Remove them with "git config --unset-all", or set them for all your projects with "git config --global" instead, where they change nothing for Temrax.`,
  timeUp: (limitMs: number) =>
    `Temrax stopped the run because its time was up: one run may take ${span(limitMs)}. If the tests need longer, raise "runtimeLimitMs" under "execution.slots" in temrax.config.json on the default branch.`,
  deliveryStartNotice:
    'Delivering this change takes about a minute and prints its answer at the end.',
  redTest: `A test failed; its name stands under "failures". Nothing was merged. ${AGAIN}`,
  redTestEnvironment:
    'If it passes in your own shell, it may need a variable from there: Temrax hands one on only to a test command of your own. For that edit "evidence.stack" in temrax.config.json on the default branch, or delete the file and run temrax init again with --test-command, --test-reports and --test-environment.',
  redStep: (steps: readonly string[]) =>
    `The step ${steps.join(', ')} failed and left no report of a failed test. Run the same tool in this checkout to see why. ${AGAIN}`,
  redTestOfCommand: `A test failed; its name stands under "failed", and the file under "output" holds what the command printed. Nothing was merged. ${AGAIN}`,
  redTestOfSilentCommand: `A test failed; its name stands under "failed". Nothing was merged. Read its message in the files under "reports" if available. ${AGAIN}`,
  redTestOfCommandEnvironment:
    'If it passes in your own shell, it may need a variable from there: Temrax hands on only the ones that "evidence.stack.environment" in temrax.config.json names on the default branch.',
  redMissingPhpDependencies:
    'A test command could not open its PHP test runner (for example because PHP dependencies are not installed in this checkout or a fresh worktree). Run "composer install" if this project installs its test runner with Composer, or check the configured command and run Temrax again.',
  redMissingNextest:
    'Cargo could not find nextest. Run "cargo install cargo-nextest --locked", then run Temrax again.',
  redMissingRSpec:
    'Bundler could not find RSpec. Run "bundle install" in the folder with the Gemfile, then run Temrax again.',
  redMissingPytest:
    'A test command failed because Python could not find pytest in this checkout\'s environment. Install the project dependencies in this checkout or worktree (for example "uv sync", "poetry install", or activating an environment with pytest). Check "python -m pytest --version" in that environment, then run Temrax again.',
  redCommand: `A test command failed before it reported a failed test, for example because dependencies are not installed in this checkout (such as in a fresh worktree) or the build does not compile. The end of the file under "output" shows the cause. ${AGAIN}`,
  missingCommandTool: (hasOutput: boolean) =>
    hasOutput
      ? 'A test command could not find its tool in this checkout (for example in a new worktree before installing dependencies). Install the project dependencies and run Temrax again; the end of the file under "output" shows the cause.'
      : 'A test command could not find its tool in this checkout (for example in a new worktree before installing dependencies). Install the project dependencies and run Temrax again.',
  silentCommand: `A test command failed before it reported a failed test, and it printed nothing. Run it in this checkout to see why. ${AGAIN}`,
  rateLimited: (retryAfter?: string) => {
    const at = formatUtcMinute(retryAfter);
    return at === null
      ? 'GitHub rate-limited this account. Your work and any saved verification are kept; wait at least a minute before trying again.'
      : `GitHub rate-limited this account. Your work and any saved verification are kept; try again from ${at}.`;
  },
  rateLimitedAfterWrite: (retryAfter?: string) => {
    const at = formatUtcMinute(retryAfter);
    return at === null
      ? 'GitHub rate-limited confirmation of this delivery. Your work and any saved verification are kept; inspect the pull request and wait at least a minute before retrying.'
      : `GitHub rate-limited confirmation of this delivery. Your work and any saved verification are kept; inspect the pull request and try again from ${at} before retrying.`;
  },
  closedLookupFailed: (
    branchLabel: string,
    main: string,
    limited: boolean,
    retryAfter?: string,
  ) => {
    if (limited) {
      const at = formatUtcMinute(retryAfter);
      return at === null
        ? `GitHub rate-limited checking whether a pull request for ${branchLabel} was already merged into ${main}. Your work and any saved verification are kept; inspect your pull requests on GitHub and wait at least a minute before opening a new one.`
        : `GitHub rate-limited checking whether a pull request for ${branchLabel} was already merged into ${main}. Your work and any saved verification are kept; inspect your pull requests on GitHub and try again from ${at} before opening a new one.`;
    }
    return `No open pull request was found for ${branchLabel}, and Temrax could not check whether a pull request for ${branchLabel} was already merged into ${main}. Your work and any saved verification are kept; inspect your pull requests on GitHub before opening a new pull request or running "temrax deliver" again.`;
  },
} as const;

function formatUtcMinute(iso?: string): string | null {
  if (iso === undefined) return null;
  const match = /^\d{4}-\d{2}-\d{2}T(\d{2}:\d{2}):\d{2}Z$/u.exec(iso);
  return match === null ? null : `${match[1]} UTC`;
}

/** Why the base commit gives no verification, for the stops of `readBase`; `null` for any other. */
export function baseCure(stop: string, detail: Readonly<Record<string, unknown>>): string | null {
  switch (stop) {
    case 'configuration_refused':
      if (detail['code'] === 'source_unavailable')
        return 'The base commit has no temrax.config.json. If the file is missing, run temrax init. If it exists, run "git check-ignore -v -- temrax.config.json" in the project root to see the rule. If Git ignores it, review the file and run "git add -f temrax.config.json" or add "!temrax.config.json" at the end of .gitignore and stage both files. Commit the setup on the default branch and retry with the new base.';
      if (detail['code'] === 'unsupported_version')
        return 'This version of Temrax does not support the schemaVersion of temrax.config.json on the base commit (unsupported_version). Upgrade Temrax to the version this repository uses, or check temrax.config.json on the default branch.';
      return `Temrax cannot use the temrax.config.json of the base commit (${String(detail['code'])}). Correct it on the default branch first.`;
    case 'base_unresolved':
      return 'This repository has no commit with the ID given to --base. Fetch the base and pass its full ID.';
    case 'unsafe_git_configuration':
      return cures.gitSettings(detail['keys'] as readonly string[]);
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

const MISSING_COMMAND_TOOL =
  /(?:(?:^|:\s*)(?:sh|bash|zsh|dash|ash|env)[^\n]*:\s*[^\n]*\bnot found\b|\bcommand not found\b|\berror Command "[^"\n]+" not found\b|\bis not recognized as an internal or external command\b|npx canceled due to missing packages|could not determine executable to run)/iu;

function missingCommandTool(commands: readonly CommandAnswer[]): boolean {
  return commands.some(
    ({ exit, problems }) =>
      exit === 127 ||
      (exit !== 0 && problems.some((problem) => MISSING_COMMAND_TOOL.test(problem))),
  );
}

/** The sentence for a run that ended without a green result, or `null` when there is none. */
export function runCure(
  reason: string | null,
  uninstalled: readonly string[],
  commands: readonly CommandAnswer[] | undefined,
  failures: readonly RedStep[] = [],
  unread: readonly string[] = [],
  /** The time a run may take, when this one used it up. */
  limitMs: number | null = null,
): string | null {
  switch (reason) {
    case 'interrupted':
      return limitMs === null ? null : cures.timeUp(limitMs);
    case 'inventory_missing':
    case 'runner_unqualified':
      if (uninstalled.length > 0) return cures.notInstalled(uninstalled);
      return reason === 'inventory_missing' ? cures.notListed : null;
    case 'no_results':
      if (unread.length > 0) return cures.unread(unread);
      return commands === undefined ? cures.noResult : cures.noReport;
    case 'red_evidence':
      if (commands === undefined) {
        if (failures.some(({ failed }) => failed.length > 0)) return cures.redTest;
        if (failures.some(({ globalSetup }) => globalSetup))
          return 'Playwright global setup failed. Read the report named in "failures" under "details" for the cause.';
        if (failures.some(({ step, details }) => step.startsWith('playwright') && details))
          return 'Playwright named no failed test. Check the report named in "failures" under "details".';
        return failures.some(({ details }) => details !== undefined)
          ? cures.redTest
          : cures.redStep(failures.map(({ step }) => step));
      }
      if (commands.some(({ failed }) => failed.length > 0))
        return commands.some(({ failed, output }) => failed.length > 0 && output !== undefined)
          ? cures.redTestOfCommand
          : cures.redTestOfSilentCommand;
      if (
        commands.some(({ exit, problems }) => exit !== 0 && problems.some(isMissingPhpDependencies))
      )
        return cures.redMissingPhpDependencies;
      if (
        commands.some(({ exit, problems }) => exit !== 0 && problems.some(isMissingPytestProblem))
      )
        return cures.redMissingPytest;
      for (const { exit, problems } of commands) {
        if (exit === 0) continue;
        for (const problem of problems) {
          if (/^error: no such command: `nextest`\r?$/mu.test(problem))
            return cures.redMissingNextest;
          if (/^bundler: command not found: rspec\r?$/mu.test(problem))
            return cures.redMissingRSpec;
        }
      }
      const hasOutput = commands.some(({ exit, output }) => exit !== 0 && output !== undefined);
      if (missingCommandTool(commands)) return cures.missingCommandTool(hasOutput);
      return hasOutput ? cures.redCommand : cures.silentCommand;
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
