// What a user does next when Temrax stops: one sentence for each stop a new project meets first.
// `temrax init`, `temrax verify` and `temrax deliver` say the same (`docs/design/verify-command.md`,
// "What a stopped run says"). A sentence decides nothing.
import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { EffectiveConfig } from '@temrax/core/config';
import type { HandOver } from '@temrax/core/vcs';
import { deriveRequired } from '@temrax/gate';
import type { StackConfig } from '@temrax/schema/config';
import type { DeliveryProof } from '@temrax/schema/governance';
import {
  gitEnvironment,
  gitSettings,
  untrackedAdditions,
  type GitRepository,
} from '@temrax/verify';
import { temraxCommand } from './cli-name.ts';
import type { CommandAnswer } from './commands/answer.ts';
import { type ClientHost, macAdvice } from './mac-advice.ts';
import { CHECK_EXIT_PROBLEM, isMissingGradleReportProblem } from './commands/judge.ts';
import { isCheckFormat } from './commands/settings.ts';
import { missingProgram, programNotFound, type RedStep } from './red-steps.ts';
import { unbuiltPackage, worktreeSetup } from './worktree-setup.ts';
import { shellWord } from './shell-word.ts';
import { CLAUDE_FILE, localLine } from './tool-folders.ts';

export const NEWER_RECORD = 'A newer Temrax wrote this record, so update Temrax to read it.';

const NAMED = 5;
const AGAIN = 'Repair the cause, commit, push and run Temrax again.';
// Temrax ends the processes of a step. What another program runs for a test is not one of them.
const LEFT_RUNNING =
  'Containers or background services that the tests started may still be running; Temrax does not end them.';
const CONFIGURE =
  'configure your test commands and reports in evidence.stack on the default branch, with every check that runs today, such as the type check. Use schemaVersion 10 or later and the command adapter. Keep all review rules and other settings.';
const OWN_COMMAND = 'or ' + CONFIGURE;

/** What an operating system writes into a folder by itself. */
const SYSTEM_FILE = /^(?:\.DS_Store|Thumbs\.db|desktop\.ini)$/iu;
/** `hidden` has a `.gitignore` of its own that hides everything in it, as Husky, pytest and uv write one. */
export type FolderKind = 'worktree' | 'empty' | 'hidden' | 'other';
const OWN_LIST =
  'Your own ignore list and .git/info/exclude do not count, because they are not part of the commit.';
const isMissingPytestProblem = (problem: string) =>
  /\bNo module named\s+(?:'pytest'|"pytest"|pytest)(?![A-Za-z0-9_-]|\.[A-Za-z0-9_])/u.test(problem);

function formatPassedTests(
  cases: {
    readonly passed: number;
    readonly skipped: number;
    readonly checks?: number;
  } | null,
): string {
  const passed = cases?.passed ?? 0;
  const skipped = cases?.skipped ?? 0;
  const checks = cases?.checks ?? 0;
  if (cases === null || (passed <= 0 && checks <= 0)) return 'Tests passed';
  const checkPart = `${checks} ${checks === 1 ? 'check' : 'checks'}`;
  if (passed <= 0) {
    if (skipped > 0) return `${checkPart} passed (${skipped} skipped)`;
    return checks === 1 ? '1 check passed' : `All ${checks} checks passed`;
  }
  const testPart = `${passed} ${passed === 1 ? 'test' : 'tests'}`;
  if (checks > 0) {
    if (skipped > 0) return `${testPart} and ${checkPart} passed (${skipped} skipped)`;
    return passed === 1
      ? `1 test and ${checkPart} passed`
      : `All ${passed} tests and ${checkPart} passed`;
  }
  if (skipped > 0) return `${testPart} passed (${skipped} skipped)`;
  return passed === 1 ? '1 test passed' : `All ${passed} tests passed`;
}

/** One-sentence summary placed first in a merged delivery answer. */
export function deliveryMergedMessage({
  cases,
  head,
  pullRequest,
  branch,
}: {
  readonly cases: {
    readonly passed: number;
    readonly skipped: number;
    readonly checks?: number;
  } | null;
  readonly head: string;
  readonly pullRequest: number;
  readonly branch: string;
}): string {
  const shortHead = head.slice(0, 7);
  return `${formatPassedTests(cases)} on commit ${shortHead}. Pull request #${pullRequest} is merged into ${branch}.`;
}

const GITLAB_HOST = /(?:^|[.-])gitlab(?:$|[.-])/u;
const PULL_REQUEST_HOST = /(?:^|[.-])(?:bitbucket|gitea|forgejo)(?:$|[.-])/u;

function requestTermForHost(
  host: string,
): 'merge request' | 'pull request' | 'merge or pull request' {
  const stripped = (
    host.startsWith('[') ? host.slice(0, host.indexOf(']') + 1) : host.replace(/:\d+$/u, '')
  )
    .toLowerCase()
    .replace(/\.$/u, '');
  const isGitLab = GITLAB_HOST.test(stripped);
  const isPullRequestHost =
    stripped === 'codeberg.org' ||
    stripped === 'dev.azure.com' ||
    stripped.endsWith('.visualstudio.com') ||
    PULL_REQUEST_HOST.test(stripped);
  if (isGitLab && !isPullRequestHost) return 'merge request';
  if (isPullRequestHost && !isGitLab) return 'pull request';
  return 'merge or pull request';
}

/** Honest summary placed first in a non-GitHub conditional push delivery answer. */
export function deliveryGitHostMergedMessage({
  cases,
  head,
  base,
  target,
  host,
}: {
  readonly cases: {
    readonly passed: number;
    readonly skipped: number;
    readonly checks?: number;
  } | null;
  readonly head: string;
  readonly base: string;
  readonly target: string;
  readonly host: string;
}): string {
  const shortHead = head.slice(0, 7);
  const shortBase = base.slice(0, 7);
  const term = requestTermForHost(host);
  return `${formatPassedTests(cases)} on commit ${shortHead}. Pushed ${shortHead} to ${target} on ${host} from exact base ${shortBase}. Temrax did not check a merge/pull request, approvals, CI checks, or a merge queue. Check that your ${term} is closed.`;
}

/** Refusal when the host blocks direct pushes to its default branch after local tests passed. */
export function branchProtectedMessage(target: string, host: string, head: string): string {
  const term = requestTermForHost(host);
  return `The server ${host} refused the push to ${target} because the branch is protected or declined by a server rule. Nothing was merged. Local verification passed on commit ${head.slice(0, 7)}; merge your ${term} on ${host} instead. If the host also refuses the merge, check the request page for a missing requirement, such as a successful build or an approval.`;
}

/** Refusal when the current commit is not yet pushed to the user's remote branch. */
export function pushBranchFirstMessage(branch: string, first: 'commit' | 'push' = 'push'): string {
  const word = shellWord(branch);
  const step =
    first === 'commit'
      ? 'Nothing to deliver yet. Commit your changes, then push your branch'
      : 'Push your branch first';
  return word !== null
    ? `${step}: git push -u origin ${word}. Then run "${temraxCommand('deliver')}" again.`
    : `${step} to origin so your Git hooks and server rules run, then run "${temraxCommand('deliver')}" again.`;
}

/** Two-step refusal when the remote default branch moved (no rebase, no automatic retry). */
export function targetBranchMovedMessage(target: string, host: string): string {
  const remoteRef = shellWord(`origin/${target}`);
  const step1 =
    remoteRef !== null
      ? `1. Bring ${target} into your branch: run "git fetch origin", "git merge ${remoteRef}", and push your branch.`
      : `1. Bring ${target} from origin into your branch by fetching origin, merging it, and pushing your branch.`;
  return `The default branch ${target} moved on ${host}. ${step1} 2. Run "${temraxCommand('deliver')}" again.`;
}

function someOf(
  paths: readonly string[],
  quote: (path: string) => string = (path) => JSON.stringify(path),
): string {
  const names = paths.slice(0, NAMED).map(quote);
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

interface Verified {
  readonly repository: string;
  readonly id: number;
  readonly target: string;
  readonly base: string;
  readonly head: string;
  /** The command that merges, or `null` when the rules allow none that Temrax knows. */
  readonly merge: string | null;
  /** What the branch asks before a change lands. Empty when it is the form of the commits. */
  readonly asks: HandOver['asks'];
  readonly shape: HandOver['shape'];
  /** The project, when the command that collects does not name it. */
  readonly folder: string | null;
}

const DEMANDS: Readonly<Record<string, string>> = {
  pull_request: 'a pull request',
  approval: 'enough approvals by others than its author',
  owner_approval: 'an approval by a code owner where a changed file has one',
  signatures: 'a signature that GitHub can verify on every commit',
  linear_history: 'no merge commit',
  conversations: 'resolved conversations',
  deployment: 'a deployment',
  pushers: 'an account that may push there',
  locked: 'a branch that is not locked',
  hidden: 'what only an administrator of the repository can read',
  unlisted: 'more rules than GitHub listed',
};

/** What the branch asks, in words. A rule that Temrax does not know keeps the name that GitHub gives it. */
function demanded(asks: HandOver['asks']): string {
  return asks
    .map(({ name, checks = [] }) =>
      name === 'checks'
        ? checks.length === 0
          ? 'passed checks'
          : `the passed check${checks.length === 1 ? '' : 's'} ${someOf(checks)}`
        : Object.hasOwn(DEMANDS, name)
          ? DEMANDS[name]!
          : `"${name.replaceAll('_', ' ')}"`,
    )
    .join(', ');
}

/** Why GitHub has to land this change: the rules of the branch, or the form of its commits. */
function whyGithub({ target, asks, shape }: Verified): string {
  if (asks.length > 0)
    return `Temrax leaves a landing under the rules of ${target} to GitHub: it has tested and judged the change and changed nothing. They ask at least for: ${demanded(asks)}.`;
  // Behind a moved base the merge commit is the one that GitHub would write.
  const has = shape.hasMerge
    ? 'a merge commit would have to land'
    : `this branch has ${shape.commits} ${shape.commits === 1 ? 'commit' : 'commits'}`;
  return `This repository does not take the commits of a branch as they are, and ${has}. So GitHub has to land this change in the form that the settings allow, and Temrax has tested and judged it and changed nothing.`;
}

const reviewWithWords =
  "Put the user's words, word for word, into a file outside the project and run temrax review run --request-file <file>";

export const cures = {
  get checkSetup() {
    return `Run "${temraxCommand('verify check')}" to try the configured commands in this checkout. This checks the setup without proving a delivery.`;
  },
  get noChange() {
    return `${this.checkSetup} There is no change against the base. To verify a delivery, commit your change on a branch of its own and run Temrax there. For --base, use the full ID of an earlier commit that already contains temrax.config.json.`;
  },
  scriptUnread:
    'Temrax cannot read the "test" script in package.json: use "node --test" for Node and remove only unsupported options. Keep all file patterns because dropping them can skip tests. Temrax also reads "vitest run" and "playwright test". For other scripts, ' +
    CONFIGURE,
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
    'Temrax could not list the tests: install the dependencies of the project, then run its test command in this checkout to see the error. Temrax also stops here when a test file changed a .gitignore that is not committed while its tests were listed.',
  otherWorktree:
    'The report counts a test from another worktree. Move that worktree beside the project or exclude it from the test command.',
  unknownWorktrees:
    'Temrax could not check the test paths against the worktrees. Check git worktree list and access to the files, then run verification again.',
  noReport:
    'A test command ended without a result that counts: "problems" says why, and "output" holds what it printed. Check that project dependencies are installed and built before assuming the setup is wrong. If the command or its "reports" are wrong, correct temrax.config.json on the default branch first, because Temrax checks a change with the configuration of its base.',
  noResult:
    'The run gave no test result: make sure that at least one test runs and is not skipped.',
  foreignCase: (name: string) =>
    `Tests ran, but their names were not in the listing, starting with ${JSON.stringify(name)}.`.replaceAll(
      /\p{Cc}/gu,
      '?',
    ),
  /** Each entry gets the advice for what it is. `kindOf` has looked at the folders. */
  untracked: (paths: readonly string[], kindOf: (path: string) => FolderKind = () => 'other') => {
    const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);
    const of = (kind: FolderKind) => paths.filter((path) => kindOf(path) === kind);
    const [worktrees, empty, hidden] = [of('worktree'), of('empty'), of('hidden')];
    const claude = of('other').filter((path) => `/${path}`.endsWith(`/${CLAUDE_FILE}`));
    const others = of('other').filter((path) => !claude.includes(path));
    // Beside another file the advice for that one comes first.
    const system = others.every((path) => SYSTEM_FILE.test(nameOf(path))) ? others : [];
    const rest = system.length > 0 ? [] : others;
    // Show the Git escapes once. A control character or a quote cannot be copied safely here.
    const lines = [...system, ...hidden, ...claude]
      .filter((path) => !/[\p{Cc}"]/u.test(path))
      .map(localLine);
    return [
      `The checkout holds what is neither committed nor ignored by a .gitignore in the project: ${someOf(paths)}.`,
      ...(worktrees.length > 0
        ? [
            `A worktree of this repository lies in ${someOf(worktrees)}, and the test tool would count its tests as those of your commit. Run Temrax in that worktree, or remove it with "git worktree remove". Make the next one beside the project folder, with "git worktree add ../<name> -b <branch>".`,
          ]
        : []),
      ...(empty.length > 0 && rest.length === 0
        ? [
            `No file lies in ${someOf(empty)}, and git status does not show an empty folder. Delete it, or commit a file in it if the project needs it.`,
          ]
        : []),
      ...(system.length > 0 ? ['The operating system writes such files by itself.'] : []),
      ...(hidden.length > 0
        ? [
            `A tool fills ${someOf(hidden)} anew and hides it with a .gitignore of its own, so git status does not show it.`,
          ]
        : []),
      ...(claude.length > 0
        ? [
            `Claude Code writes ${someOf(claude)} when you allow a command for good, and ignores it only in your own list.`,
          ]
        : []),
      ...(lines.length > 0
        ? [
            `Add the ${lines.length === 1 ? 'line' : 'lines'} ${someOf(lines, (line) => '"' + line + '"')} to .gitignore and commit it.`,
          ]
        : []),
      ...(rest.length > 0
        ? ['Commit what belongs to your change, and add what a command left behind to .gitignore.']
        : []),
      ...(lines.length + rest.length > 0 ? [OWN_LIST] : []),
      ...(rest.length > 0 ? ['Git status does not show an empty folder.'] : []),
    ].join(' ');
  },
  unread: (paths: readonly string[]) =>
    `Temrax cannot read what lies in the checkout: ${someOf(paths)}. Give yourself the right to read it, or move it out of the checkout.`,
  queueRequired:
    'This landing needs the merge queue of the default branch. Team mode always does: set one up on GitHub. For a single user start again, since a queue has just been turned on.',
  changedLandingBase:
    'The target branch moved after the checks. This merge is not verified against the new base.',
  ownerMerge: (
    target: string,
    base: string,
    head: string,
    how: string,
    asks: HandOver['asks'] = [],
  ) =>
    [
      'Nothing has landed yet. This project reserves the merge for its owner (operation.merge in temrax.config.json).',
      'Temrax checked ' + head + ' against ' + target + ' at ' + base + '.',
      ...(asks.length ? ['The branch requires ' + demanded(asks) + '.'] : []),
      `If either commit changes, this verification no longer applies. Run ${temraxCommand('deliver')} again.`,
      how,
    ].join(' '),
  verified: (change: Verified) => {
    const { repository, id, target, base, head, merge, folder } = change;
    const deliver = temraxCommand('deliver');
    return `Nothing has landed yet. ${whyGithub(change)} ${
      merge === null
        ? 'They leave no way to merge that Temrax can name: the pull request on GitHub shows what stands against it.'
        : `First check that ${target} still points to ${base}. If it moved, run ${deliver} again instead. Run the command "merge" under "next" once. It checks the pull request head only. GitHub may create a different commit. Then read whether the pull request is merged, and say so. When GitHub refuses, the command often does not say why: name what is still missing${change.asks.length > 0 ? ' of what the rules ask' : ''}, as the page of the pull request shows it (gh pr view ${id} --repo ${repository} --web), and stop. Never repeat the command, add an option or go around a rule. After the merge run "collect" once. A failure of that changes nothing.`
    } The result holds for ${head} on ${base} alone: when the branch or ${target} has moved, or what was missing is there, run ${deliver} again.${folder === null ? '' : ` Run "collect" in the project folder: ${folder}`}`;
  },
  /** `address` is the new one in the form that the clone has today, or `null` when it has another form. */
  renamed: (repository: string, address: string | null) =>
    `This repository is called ${repository} on GitHub now, and "origin" still has its old name. ${
      address === null
        ? 'Put the new name into the address: "git remote get-url origin" shows it and "git remote set-url origin" with the new address changes it.'
        : `Run: git remote set-url origin "${address}"`
    } Then start again.`,
  aheadOfGithub:
    'GitHub shows another commit for this pull request than this checkout has. Push your commit. Right after a push wait a few seconds and start again.',
  behindGithub:
    'GitHub shows another commit for this pull request than this checkout has. This branch does not have it, so it came from somewhere else, for example "Update branch", an edit in the browser or a bot. Run "git pull" and start again.',
  bothMoved:
    'GitHub shows another commit for this pull request than this checkout has, and each side has commits that the other one lacks. Right after a push wait a few seconds and start again. Otherwise bring both together: "git pull" takes in what GitHub has, and a branch that you have rewritten has to be pushed again.',
  /** `variable` holds the token that GitHub CLI takes, or is `undefined` when it uses its own sign-in. */
  noSuchRepository: (repository: string, variable: string | undefined) =>
    variable === undefined
      ? `GitHub shows no repository ${repository} to the account that GitHub CLI uses. "gh auth status" names the account, and "gh auth switch" takes another one for all your projects.`
      : `GitHub shows no repository ${repository} to the token in the variable ${variable} of this shell, and GitHub CLI takes it in place of your sign-in. Take the variable out of this shell, or use a token that can read the repository, and start again.`,
  tokenRefused: (variable: string) =>
    `GitHub does not accept the token in the variable ${variable} of this shell, and GitHub CLI takes it in place of your sign-in. Take the variable out of this shell and start again.`,
  // Temrax reads none of the user's own configuration, so a setting there does no harm.
  gitSettings: (keys: readonly string[]) =>
    `This repository has Git settings of its own that can start another program or change what Temrax reads: ${keys.map((key) => JSON.stringify(key)).join(', ')}. Remove them with "git config --unset-all", or set them for all your projects with "git config --global" instead, where they change nothing for Temrax.`,
  timeUp: (limitMs: number) =>
    `Temrax stopped the run because its time was up: one run may take ${span(limitMs)}. Running the same command again is allowed and can be enough when the tests usually finish within that time. If they need longer, raise "runtimeLimitMs" under "execution.slots" in temrax.config.json in a commit of its own on the default branch, the way your project changes that branch: a delivery of that change would still run under the old limit.`,
  interruptedCommand: (firstFailed: readonly string[], hasOutput: boolean) => {
    const failedPart =
      firstFailed.length === 0 ? '' : ` after ${someOf(firstFailed)} failed on the first attempt`;
    const outputPart = hasOutput
      ? '; the file under "output" holds what it printed.'
      : ', and it printed nothing.';
    const ended = `The test command ended before its result could be read${failedPart}${outputPart}`;
    return ended.replaceAll(/\p{Cc}/gu, '?');
  },
  deliveryStartNotice: 'Delivering this change. The answer will appear at the end.',
  redTest: `A test failed; its name stands under "failures". Nothing was merged. Its message starts under "reasons" there and stands whole in the file under "details", where the answer has them. ${AGAIN}`,
  redStep: (steps: readonly string[]) =>
    `The step ${steps.join(', ')} failed and left no report of a failed test. Run the same tool in this checkout to see why. ${AGAIN}`,
  redTestOfCommand: `A test failed; its name stands under "failed". Its message starts under "reasons" and stands whole in the files under "reports", where the answer has them; the file under "output" holds what the command printed. Nothing was merged. ${AGAIN}`,
  redTestOfSilentCommand: `A test failed; its name stands under "failed". Nothing was merged. Read its message under "reasons" and in the files under "reports" if available. ${AGAIN}`,
  redCheckOfCommand: `A required check failed; its name stands under "failed", and the file under "output" holds what it printed. Nothing was merged. ${AGAIN}`,
  redSilentCheckOfCommand: `A required check failed and printed nothing. Run it in this checkout to see why. Nothing was merged. ${AGAIN}`,
  otherHost: (host: string) =>
    `Temrax works with repositories on github.com. This one is on ${host}.`,
  planHolds:
    'The plan holds for the title and the text of the pull request as they are now. Leave them as they are and put evidence into a comment: a change of the title or the text needs a new plan.',
  planMissing: (role: string) =>
    `This change needs a current QA plan of the role "${role}". Run temrax qa, then ${temraxCommand('deliver')} again.`,
  planAndReviewMissing: (role: string, words = false) =>
    `This change needs a current QA plan and a current review of the role "${role}". Run temrax qa${words ? '. ' + reviewWithWords : ', then temrax review run'}, then ${temraxCommand('deliver')} again. What is current costs nothing.`,
  planBlocked: (role: string) =>
    `The QA plan of the role "${role}" is blocked, and its findings say why. Correct what they name, commit, push and run temrax qa, then ${temraxCommand('deliver')} again.`,
  reviewMissing: (role: string, words = false) =>
    `This change needs a current review of the role "${role}". ${words ? reviewWithWords : 'Run temrax review run'}, then ${temraxCommand('deliver')} again.`,
  changesRequested: (role: string, words = false) =>
    `The review of the role "${role}" asks for changes. Correct the findings, commit${words ? ' and push. ' + reviewWithWords : ', push and run temrax review run'}, then ${temraxCommand('deliver')} again.`,
  redMissingPhpDependencies:
    'A test command could not open its PHP test runner (for example because PHP dependencies are not installed in this checkout or a fresh worktree). Run "composer install" if this project installs its test runner with Composer, or check the configured command and run Temrax again.',
  redMissingNextest:
    'Cargo could not find nextest. Run "cargo install cargo-nextest --locked", then run Temrax again.',
  redMissingRSpec:
    'Bundler could not find RSpec. Run "bundle install" in the folder with the Gemfile, then run Temrax again.',
  redMissingPytest:
    'A test command failed because Python could not find pytest in this checkout\'s environment. Install the project dependencies in this checkout or worktree (for example "uv sync", "poetry install", or activating an environment with pytest). Check "python -m pytest --version" in that environment, then run Temrax again.',
  redCommand: `The command failed without reporting a failed test. If all tests passed, a later quality check may have failed. A stop before testing can mean that dependencies are not installed in a fresh worktree or the build does not compile. The end of the file under "output" shows the cause. ${AGAIN}`,
  missingCommandTool: (hasOutput: boolean) =>
    hasOutput
      ? 'A test command could not find its tool in this checkout (for example in a new worktree before installing dependencies). Install the project dependencies and run Temrax again; the end of the file under "output" shows the cause.'
      : 'A test command could not find its tool in this checkout (for example in a new worktree before installing dependencies). Install the project dependencies and run Temrax again.',
  redMissingReports: `A test command ended with a non-zero exit code without naming a failed test, and "problems" reports missing or overwritten test reports. Check "problems" and the file under "output" for the cause. ${AGAIN}`,
  silentMissingReports: `A test command ended with a non-zero exit code without naming a failed test, and "problems" reports missing or overwritten test reports. Check "problems" for the cause. ${AGAIN}`,
  silentCommand: `The command failed without reporting a failed test. It may have stopped before testing or during a quality check after the tests passed. It printed nothing. Run it in this checkout to see why. ${AGAIN}`,
  rateLimited: (retryAfter?: string) => {
    const at = formatUtcMinute(retryAfter);
    return at === null
      ? 'GitHub rate-limited this account. Your work and any saved verification are kept; wait at least a minute before trying again.'
      : `GitHub rate-limited this account. Your work and any saved verification are kept; try again from ${at}.`;
  },
  rateLimitedAfterWrite: (retryAfter?: string) => {
    const at = formatUtcMinute(retryAfter);
    return at === null
      ? 'GitHub rate-limited confirmation of this delivery; the branch update may already have landed. Your work and any saved verification are kept; inspect the pull request and wait at least a minute before retrying.'
      : `GitHub rate-limited confirmation of this delivery; the branch update may already have landed. Your work and any saved verification are kept; inspect the pull request and try again from ${at} before retrying.`;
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
    return `No open pull request was found for ${branchLabel}, and Temrax could not check whether a pull request for ${branchLabel} was already merged into ${main}. Your work and any saved verification are kept; inspect your pull requests on GitHub before opening a new pull request or running "${temraxCommand('deliver')}" again.`;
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
        return `The base commit has no temrax.config.json. If the file is missing, run ${temraxCommand('init')}. If it exists, run "git check-ignore -v -- temrax.config.json" in the project root to see the rule. If Git ignores it, review the file and run "git add -f temrax.config.json" or add "!temrax.config.json" at the end of .gitignore and stage both files. Commit the setup on the default branch and retry with the new base.`;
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
      if (detail['reason'] === 'exit_code_requires_stdout')
        return 'The temrax.config.json of the base commit uses format "exit-code" with file reports. Set "reports": "stdout" on the default branch first.';
      return `The temrax.config.json of the base commit asks for something this version of Temrax does not know (${stop}). Correct it on the default branch first, or install the version it was written for.`;
    case 'format_unknown':
    case 'store_unsupported':
      return `The temrax.config.json of the base commit asks for something this version of Temrax does not know (${stop}). Correct it on the default branch first, or install the version it was written for.`;
    default:
      return null;
  }
}

const MISSING_COMMAND_TOOL =
  /^(?:error Command "[^"\r\n]+" not found\.?|npm error (?:npx canceled due to missing packages[^\r\n]*|could not determine executable to run))$/iu;

function testHint(original: string, program: string | undefined) {
  return program
    ? `${original} The test says the program "${program}" was not found. Check its installation and PATH.`
    : original;
}

function missingTestProgram(commands: readonly CommandAnswer[]): string | undefined {
  for (const { failed, reasons } of commands) {
    for (const { index, name, reason } of reasons ?? []) {
      if (index === undefined ? !failed.includes(name) : failed[index] !== name) continue;
      const program = missingProgram(reason);
      if (program) return program;
    }
  }
  return undefined;
}

// npm prints the script before cmd.exe reports a missing runner. Only strip that
// preamble here, never search arbitrary assertion output for a quoted diagnostic.
function missingRunner(problem: string): boolean {
  if (missingProgram(problem) || MISSING_COMMAND_TOOL.test(problem)) return true;
  const message = problem.replace(/^(?:> [^\r\n]+\r?\n){1,2}(?:\r?\n)?/u, '');
  if (message === problem) return false;
  return (
    (message.startsWith("'") && missingProgram(message) !== undefined) ||
    /^Der Befehl "[^"\r\n]+" ist entweder falsch geschrieben oder\r?\nkonnte nicht gefunden werden\.$/u.test(
      message,
    )
  );
}

function missingCommandTool(commands: readonly CommandAnswer[]): boolean {
  return commands.some(
    ({ exit, problems }) => exit === 127 || (exit !== 0 && problems.some(missingRunner)),
  );
}

/** Path-matched QA planner and reviewer roles for a delivery's changed files. */
export function deliveryDuties(
  config: EffectiveConfig,
  changed: readonly string[],
): { readonly planners: readonly string[]; readonly reviewers: readonly string[] } {
  const { assignments } = deriveRequired({ contract: null, changed, config });
  return {
    planners: assignments.filter((entry) => entry.qa !== undefined).map(({ role }) => role),
    reviewers: assignments.filter((entry) => entry.qa !== 'only').map(({ role }) => role),
  };
}

/**
 * The line to type when the gate waits for a review or a QA plan, or `null`. The QA plan comes first,
 * because the reviewer reads it. Then come changes that a review asks for, which end its round for
 * every role. An outdated one of these waits for a new review instead: the work goes on already. The
 * decision does not say which roles plan and which review, so `duties` names them.
 */
export function gateCure(
  decision: {
    readonly models?: readonly string[];
    readonly reasons: readonly { readonly code: string; readonly role: string | null }[];
    readonly required: {
      readonly assignments: readonly {
        readonly role: string;
        readonly paths?: boolean;
        readonly tags?: readonly string[];
        readonly qa?: 'only' | 'also';
      }[];
    };
  },
  duties: { readonly planners: readonly string[]; readonly reviewers: readonly string[] },
  words = false,
): string | null {
  const { reasons, required } = decision;
  const has = (role: string, ...codes: string[]) =>
    reasons.some((reason) => reason.role === role && codes.includes(reason.code));
  const isOpen = (role: string) => has(role, 'assignment_missing', 'record_stale');
  const open = required.assignments.filter(({ role }) => isOpen(role));
  const isPlanner = (entry: { readonly role: string; readonly qa?: 'only' | 'also' }) =>
    entry.qa !== undefined || duties.planners.includes(entry.role);
  const isReviewer = (entry: {
    readonly role: string;
    readonly tags?: readonly string[];
    readonly qa?: 'only' | 'also';
  }) =>
    entry.qa === 'only'
      ? false
      : entry.qa === 'also' ||
        (entry.tags?.length ?? 0) > 0 ||
        duties.reviewers.includes(entry.role);
  // A stale review or an approval for a different role is still a recorded review.
  const reviewAdvice = (steps: string) =>
    words &&
    !decision.models?.length &&
    reasons.every(({ role, code }) => role === null || code === 'assignment_missing')
      ? 'Not verified: this project requires a review, and none is recorded. Nothing was merged. ' +
        steps
      : steps;
  const plan = open.find(isPlanner);
  // Respect per-assignment `qa` (`only` vs `also`) or path-matched `duties` so unchanged paths are not advised.
  if (plan)
    return isReviewer(plan)
      ? reviewAdvice(cures.planAndReviewMissing(plan.role, words))
      : cures.planMissing(plan.role);
  const halted = required.assignments.find(
    (entry) => isPlanner(entry) && has(entry.role, 'result_blocked', 'result_owner_needed'),
  );
  if (halted) return cures.planBlocked(halted.role);
  const red = required.assignments.find(
    ({ role }) => has(role, 'changes_requested') && !isOpen(role),
  );
  if (red) return cures.changesRequested(red.role, words);
  const review = open[0];
  return review === undefined ? null : reviewAdvice(cures.reviewMissing(review.role, words));
}

/** Recovery sentence when the branch is behind the default branch on changes that affect verification. */
export function staleBaseHint(
  main?: string,
  command: 'deliver' | 'verify run' = 'deliver',
): string {
  const retry = temraxCommand(command);
  if (main !== undefined)
    return `The branch is behind ${main} on changes that affect verification. Run "git fetch origin", then "git merge origin/${main}", push the branch, and run "${retry}" again.`;
  return `The branch is behind the default branch on changes that affect verification. Fetch the default branch, merge it into this branch, push, and run "${retry}" again.`;
}

/**
 * The hint of a red or stopped run, with the one sentence about what it may leave behind. To be
 * asked only where the commands of the project had their turn. What they printed decides nothing.
 */
export function withLeftRunning(hint: string | undefined): string {
  return hint === undefined ? LEFT_RUNNING : `${hint} ${LEFT_RUNNING}`;
}

/** Only an unbuilt package replaces the repair advice. A possible setup step adds to it. */
export function redTestHint(
  hint: string,
  target: GitRepository,
  cwd: string,
  failure: RedStep | CommandAnswer,
): string {
  if (!hint.includes(AGAIN)) return hint;
  const unbuilt = unbuiltPackage(target, failure.reasons);
  if (unbuilt) return hint.replace(AGAIN, () => unbuilt);
  const setup = worktreeSetup(target, cwd, failure.reasons);
  return setup ? `${hint} ${setup}` : hint;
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
  /** First reported test name that was not in the listing (`foreign_case`), when known. */
  foreignCase: string | null = null,
  platform: NodeJS.Platform = process.platform,
  /** Failed tests from the first attempt of each command, kept before a retry overwrites reports. */
  firstFailed: ReadonlyMap<string, readonly string[]> = new Map(),
): string | null {
  switch (reason) {
    case 'interrupted': {
      if (limitMs !== null) return cures.timeUp(limitMs);
      if (commands === undefined) return null;
      const stopped = commands.filter(({ exit }) => exit === null);
      if (stopped.length === 0) return null;
      const redFirst = stopped.flatMap(({ name }) =>
        (firstFailed.get(name) ?? []).map((test) =>
          stopped.length > 1 ? `${test} (${name})` : test,
        ),
      );
      return cures.interruptedCommand(
        redFirst,
        stopped.some(({ output }) => output !== undefined),
      );
    }
    case 'inventory_missing':
    case 'runner_unqualified':
      if (uninstalled.length > 0) return cures.notInstalled(uninstalled);
      return reason === 'inventory_missing' ? cures.notListed : null;
    case 'no_results':
      if (unread.length > 0) return cures.unread(unread);
      if (foreignCase !== null) return cures.foreignCase(foreignCase);
      if (platform === 'darwin') {
        const incompatible = commands?.find(
          ({ exit, problems }) =>
            exit === null &&
            problems.includes('The command did not start: spawn Unknown system error -86.'),
        );
        if (incompatible)
          return `The program for "${incompatible.name}" was built for a different processor than this Mac. On a Mac with Apple silicon, install the version for Apple processors.`;
      }
      return commands === undefined ? cures.noResult : cures.noReport;
    case 'red_evidence':
      if (commands === undefined) {
        const tests = failures.filter(({ failed }) => failed.length > 0);
        if (tests.length)
          return testHint(
            cures.redTest,
            tests.find((step) => step[programNotFound])?.[programNotFound],
          );
        if (failures.some(({ globalSetup }) => globalSetup))
          return 'Playwright global setup failed. Read the report named in "failures" under "details" for the cause.';
        if (failures.some(({ step, details }) => step.startsWith('playwright') && details))
          return 'Playwright named no failed test. Check the report named in "failures" under "details".';
        return failures.some(({ details }) => details !== undefined)
          ? cures.redTest
          : cures.redStep(failures.map(({ step }) => step));
      }
      const isCheckFailure = ({ failed, problems }: CommandAnswer) =>
        failed.length > 0 && CHECK_EXIT_PROBLEM.test(problems[0] ?? '');
      const failedTests = commands.filter(
        (entry) => entry.failed.length > 0 && !isCheckFailure(entry),
      );
      if (failedTests.length > 0) {
        const original = failedTests.some(({ output }) => output !== undefined)
          ? cures.redTestOfCommand
          : cures.redTestOfSilentCommand;
        return testHint(original, missingTestProgram(failedTests));
      }
      const failedChecks = commands.filter(isCheckFailure);
      if (failedChecks.length > 0)
        return failedChecks.some(({ output }) => output !== undefined)
          ? cures.redCheckOfCommand
          : cures.redSilentCheckOfCommand;
      const missingReports = commands.filter(
        ({ exit, problems }) => exit !== 0 && problems.some(isMissingGradleReportProblem),
      );
      if (missingReports.length > 0)
        return missingReports.some(({ output }) => output !== undefined)
          ? cures.redMissingReports
          : cures.silentMissingReports;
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
      const stoppedCommands = commands.filter(
        ({ exit, problems }) =>
          exit !== null &&
          exit !== 0 &&
          problems.length > 0 &&
          /^The command ended with exit code \d+ before writing any test report\.$/u.test(
            problems[0]!,
          ),
      );
      if (stoppedCommands.length > 0) {
        const buildAgain =
          'If this computer lacks what the project asks for, install it and run Temrax again (no commit needed). ' +
          'Otherwise repair the cause on your branch (or if the command in temrax.config.json is wrong, update temrax.config.json on the default branch first), commit, push and run Temrax again.';
        const withTail = stoppedCommands.find(
          ({ problems }) => problems.length > 1 && problems[1]!.length > 0,
        );
        if (withTail !== undefined) {
          const where =
            withTail.output === undefined
              ? ''
              : 'The saved output stands in the file under "output". ';
          return `The build stopped before the tests ran. Last lines of output:\n${withTail.problems[1]!}\n${where}${buildAgain}`;
        }
        return stoppedCommands.some(({ output }) => output !== undefined)
          ? `The build stopped before the tests ran. The end of the file under "output" shows what it printed. ${buildAgain}`
          : `The build stopped before the tests ran, and it printed nothing. Run it in this checkout to see why. ${buildAgain}`;
      }
      return hasOutput ? cures.redCommand : cures.silentCommand;
    default:
      return null;
  }
}

const smallText = (file: string) => {
  const stat = lstatSync(file, { throwIfNoEntry: false });
  return stat?.isFile() === true && stat.size < 4096 ? readFileSync(file, 'utf8') : '';
};

function commonGitDir(root: string): string | null {
  const dotGit = join(root, '.git');
  const stat = lstatSync(dotGit, { throwIfNoEntry: false });
  if (stat?.isDirectory()) return dotGit;
  if (!stat?.isFile()) return null;
  const match = /^gitdir:\s*([^\r\n]+)\r?\n?$/u.exec(smallText(dotGit));
  if (!match) return null;
  const gitDir = resolve(root, match[1]!.trim());
  const common = smallText(join(gitDir, 'commondir')).trim();
  return common === '' ? gitDir : resolve(gitDir, common);
}

/** The folders of the worktrees that belong to the same repository and lie inside `root`. */
function worktreesOf(root: string): readonly string[] {
  const common = commonGitDir(root);
  if (common === null) return [];
  const notes = join(common, 'worktrees');
  if (!lstatSync(notes, { throwIfNoEntry: false })?.isDirectory()) return [];
  const realRoot = realpathSync.native(root);
  return readdirSync(notes).flatMap((name) => {
    const file = smallText(join(notes, name, 'gitdir')).trim();
    if (file === '') return [];
    const dir = dirname(resolve(notes, name, file));
    let realDir = dir;
    try {
      realDir = realpathSync.native(dir);
    } catch {
      // Keep the resolved path if the worktree folder was already removed.
    }
    const rel = relative(realRoot, realDir).split(sep).join('/');
    return rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)
      ? []
      : [`${rel}/`];
  });
}

function holdsNoFile(folder: string, depth = 0): boolean {
  if (depth > 32) return false;
  try {
    return readdirSync(folder, { withFileTypes: true }).every(
      (entry) => entry.isDirectory() && holdsNoFile(join(folder, entry.name), depth + 1),
    );
  } catch {
    return false;
  }
}

/** Whether Git itself hides everything in `path` under its own `.gitignore`, so `git status` shows nothing. */
function isSelfHidden(target: GitRepository, path: string): boolean {
  if (!lstatSync(join(target.repository, path, '.gitignore'), { throwIfNoEntry: false })?.isFile())
    return false;
  try {
    const visible = execFileSync(
      target.git,
      [
        '-C',
        target.repository,
        ...gitSettings,
        'ls-files',
        '-z',
        '--others',
        '--exclude-per-directory=.gitignore',
        // `gitEnvironment()` sets `GIT_LITERAL_PATHSPECS=1`, so `path` is already literal.
        '--',
        path,
      ],
      {
        encoding: 'utf8',
        env: gitEnvironment(),
        timeout: 5_000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 16 * 1024 * 1024,
      },
    );
    return visible === '';
  } catch {
    return false;
  }
}

/** What an entry of the listing is. A folder ends in "/". */
function kindIn(target: GitRepository, worktrees: readonly string[], path: string): FolderKind {
  if (!path.endsWith('/')) return 'other';
  if (worktrees.some((folder) => folder.startsWith(path))) return 'worktree';
  if (holdsNoFile(join(target.repository, path))) return 'empty';
  return isSelfHidden(target, path) ? 'hidden' : 'other';
}

/** Names what lies beside the commit in an unclean checkout; `null` when only tracked files differ. */
export async function untrackedCure(
  target: GitRepository,
  commit: string,
  host: ClientHost = { platform: process.platform, environment: process.env },
): Promise<string | null> {
  try {
    const paths = await untrackedAdditions(target, commit);
    if (paths.length === 0) return null;
    if (
      host.platform === 'linux' &&
      paths.some((path) =>
        lstatSync(join(target.repository, path.replace(/\/$/u, '')), {
          throwIfNoEntry: false,
        })?.isCharacterDevice(),
      )
    )
      return macAdvice(host, 'untracked');
    const worktrees = worktreesOf(target.repository);
    const kinds = new Map(paths.map((path) => [path, kindIn(target, worktrees, path)]));
    return cures.untracked(paths, (path) => kinds.get(path)!);
  } catch {
    // The checkout is refused already; only its names are lost.
    return null;
  }
}

type ProofCriterion = DeliveryProof['criteria'][number];

function criterionCount(n: number) {
  return n === 1 ? '1 criterion' : n + ' criteria';
}

function checkedBy(proven: readonly ProofCriterion[]): string {
  const tests = proven.filter((item) => item.by === 'test').length;
  const files = proven.filter((item) => item.by === 'file');
  const checks = proven.filter((item) => item.by === 'check');
  if (tests === proven.length)
    return tests ? (tests === 1 ? 'checked by a test' : 'checked by tests') : '';
  if (files.length === proven.length && new Set(files.map((item) => item.in)).size === 1)
    return (files.length === 1 ? 'checked by a line in ' : 'checked by lines in ') + files[0]!.in;
  if (checks.length === proven.length)
    return 'checked by ' + checks.map((item) => item.id).join(', ');
  const parts: string[] = [];
  if (tests) parts.push(tests + (tests === 1 ? ' checked by a test' : ' checked by tests'));
  for (const { id } of checks) parts.push((parts.length ? '1 by ' : '1 checked by ') + id);
  for (const path of new Set(files.map((item) => item.in))) {
    const lines = files.filter((item) => item.in === path).length;
    const by = parts.length ? ' by ' : ' checked by ';
    parts.push(lines + by + (lines === 1 ? 'a line' : 'lines') + ' in ' + path);
  }
  return parts.join(', ');
}

/** The command and the page use the same counts, evidence and changes of request. */
export function proofParts(proof: DeliveryProof) {
  const proven = proof.criteria.filter((item) => item.state === 'proven');
  const dropped = proof.criteria.filter((item) => item.state === 'dropped');
  const changed = proof.criteria.filter((item) => item.changed !== null);
  const notes: string[] = [];
  if (dropped.length)
    notes.push(
      dropped.length +
        ' dropped: ' +
        dropped.map((item) => `${item.id} (${item.reason})`).join(', '),
    );
  if (changed.length) {
    const values = changed.map((item) => {
      const first = item.changed!;
      const before = first.in && first.in !== item.in ? first.in + ': ' : '';
      const now = item.in && first.in !== item.in ? item.in + ': ' : '';
      return `${item.id} (first ${before}${first.expected}, now ${now}${item.expected})`;
    });
    notes.push(
      changed.length +
        (changed.length === 1 ? ' expected value changed: ' : ' expected values changed: ') +
        values.join(', '),
    );
  }
  return {
    count: proven.length + ' of ' + criterionCount(proof.criteria.length - dropped.length),
    checked: checkedBy(proven),
    notes,
  };
}

function openReason({ id, in: file, reason }: ProofCriterion) {
  const why = 'The value of ' + id + ' cannot be compared exactly: ';
  switch (reason) {
    case 'fixed_value':
      return `The test writes the expected text itself for: ${id}.`;
    case 'not_reported':
      return `No test reported a value for ${id}.`;
    case 'line_not_added':
      return `The line for ${id} is not new in ${file}.`;
    case 'named_twice':
      return `${id} is named with different results.`;
    case 'reserved_name':
      return `${id} is the name of a test command.`;
    case 'too_long':
      return why + 'it is longer than 200 characters.';
    case 'not_plain':
      return why + 'it has a line break or a quotation mark.';
    case 'secret':
      return why + 'it looks like a secret.';
    case 'too_many':
    case 'unreadable_values':
      return 'The reported values could not be read completely.';
    default:
      return `${id} is open: ${reason}.`;
  }
}

/** The page has the record alone. The command can also identify a shallow boundary. */
export function proofReasons(proof: DeliveryProof, incomplete = false) {
  const reasons = new Set(proof.criteria.filter((item) => item.state === 'open').map(openReason));
  if (incomplete) reasons.add('This clone does not hold the whole history of the branch.');
  const badLines = proof.unreadable - (incomplete ? 1 : 0);
  if (badLines)
    reasons.add(
      badLines +
        (badLines === 1
          ? ' criterion line could not be read.'
          : ' criterion lines could not be read.'),
    );
  // Without a named criterion the review key cannot say whether words were supplied.
  if (proof.criteria.length && proof.review?.request === false)
    reasons.add("The review did not see the user's own words.");
  return [...reasons];
}

export interface ProofStatus {
  readonly owner?: boolean;
  readonly stored: boolean;
  readonly legacy: boolean;
  readonly landed: boolean;
  readonly incomplete: boolean;
  readonly models?: readonly string[];
}

export function mixedProof(proof: DeliveryProof): boolean {
  const proven = proof.criteria.filter((item) => item.state === 'proven');
  const groups = proven.map((item) => (item.by === 'file' ? 'file:' + item.in : item.by));
  return new Set(groups).size > 1;
}

export function proofSentence(
  proof: DeliveryProof,
  state: 'verified' | 'proven' | 'open',
  { stored, legacy, landed, incomplete, models, owner }: ProofStatus,
) {
  if (legacy) return '';
  if (!stored) return 'Checks passed, proof open: Temrax could not store the proof.';
  const { count, checked, notes } = proofParts(proof);
  const suffix = notes.length ? '; ' + notes.join('; ') : '';
  if (state === 'verified' || (state === 'proven' && owner)) {
    const label = landed ? 'Verified' : 'Proven on this commit';
    const reviewers = models?.join(' and ');
    if (reviewers && mixedProof(proof))
      return `${label}: ${count}, reviewed by ${reviewers}: ${checked}${suffix}.`;
    return `${label}: ${count}, ${checked}${reviewers ? ' and by ' + reviewers : ''}${suffix}.`;
  }
  if (state === 'proven') return `${count} proven on this commit${suffix}. Nothing has landed yet.`;
  const unnamed = proof.criteria.every((item) => item.state === 'dropped');
  const result = unnamed
    ? 'no result was named' + (proof.none ? ' (' + proof.none + ')' : '')
    : count + ' proven';
  const reasons = proofReasons(proof, incomplete);
  if (!landed) reasons.push('Nothing has landed yet.');
  return ['Checks passed, proof open: ' + result + suffix + '.', ...reasons].join(' ');
}

export interface Difference {
  readonly name: string;
  readonly expected: string;
  readonly observed: string;
}

export function differentResults(differs: readonly Difference[]) {
  const values = differs.map(
    ({ name, expected, observed }) => `${name}, expected ${expected}, reported ${observed}`,
  );
  const same = differs.some(
    ({ expected, observed }) =>
      expected.trim() &&
      observed.trim() &&
      Number.isFinite(Number(expected)) &&
      Number(expected) === Number(observed),
  );
  return (
    'The tests are green, but a reported value differs from the expected one: ' +
    values.join('; ') +
    '. Nothing was merged.' +
    (same ? ' Same number, written differently: report it as in the criterion.' : '')
  );
}

export interface CriteriaGaps {
  readonly incomplete: boolean;
  readonly missing: boolean;
  readonly unreadable: readonly {
    id: string;
    line: string;
    why: 'unreadable' | 'named_twice' | 'reserved_name';
  }[];
  readonly tests: readonly { id: string; expected: string; fixed?: boolean }[];
  readonly files: readonly { id: string; path: string }[];
  readonly later: boolean;
}

function measuredValue(expected: string) {
  if (/^-?\d+\.\d{2}$/u.test(expected))
    return {
      js: 'total.toFixed(2)',
      python: 'f"{total:.2f}"',
      go: 'fmt.Sprintf("%.2f", total)',
    };
  if (/^-?\d+(?:\.\d+)?$/u.test(expected)) {
    const value = expected.includes('.') ? 'total' : 'count';
    return { js: `String(${value})`, python: `str(${value})`, go: `fmt.Sprint(${value})` };
  }
  return { js: 'error.message', python: 'str(error.value)', go: 'err.Error()' };
}

const pytestSetup =
  'Add record_property as a parameter of the pytest test function. Call it once per name after the assertions. If pytest rejects it under xunit2, set junit_family to xunit1 in your existing pytest configuration.';

export const PYTEST_REPORTING =
  'Use a literal name unique across the project. For example, in pytest write record_property("nan-discount", str(value)).\n' +
  pytestSetup;

export const JS_REPORTING =
  "At the top of the file add import * as fs from 'node:fs'; or, in CommonJS, const fs = require('node:fs');";

export const GO_REPORTING =
  'Use t.Attr with Go 1.25+. With older Go, append one line per name to the file named by TEMRAX_PROOF when set.';

// A reporter path or a script name can identify Vitest without telling us its version.
function hasAnnotations(tool: string, args: readonly string[]) {
  const launcher = (tool === 'npm' && args[0] === 'exec') || (tool === 'pnpm' && args[0] === 'dlx');
  const spec = tool === 'npx' ? args[0] : launcher ? args[1] : undefined;
  const pin = /^vitest@(0|[1-9]\d*)\.(0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.exec(spec ?? '');
  return pin !== null && (Number(pin[1]) > 3 || (pin[1] === '3' && Number(pin[2]) >= 2));
}

function toolExample(
  stack: StackConfig,
  { id: name, expected } = { id: 'total-with-tax', expected: '107.70' },
) {
  const measured = measuredValue(expected);
  const node = `await t.test('${name}=' + ${measured.js}, () => {});`;
  const vitest = `Vitest 3.2+ with { annotate } from the test context: await annotate(${measured.js}, '${name}');`;
  const vitestFallback =
    'If { annotate } is unavailable (for example, a custom test wrapper), Node tests can write to TEMRAX_PROOF instead:';
  const vitestBrowserNote =
    'In browser-sandboxed tests without Node file access, mark the criterion open with `Criterion <name> open: <reason>`.';
  const python = pytestSetup + '\n' + `record_property("${name}", ${measured.python})`;
  const file =
    JS_REPORTING +
    '\n' +
    `if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, '${name}=' + ${measured.js} + '\\n');`;
  const vitestFile = [file, vitestBrowserNote].join('\n');
  const vitestWithFallback = [vitest, vitestFallback, file, vitestBrowserNote].join('\n');
  if (stack.adapter === 'node')
    return [
      'node --test: ' + node,
      vitest,
      'For older or unknown Vitest versions, or when { annotate } is unavailable (for example, a custom test wrapper), Node tests can use a project test command with TEMRAX_PROOF (in browser-sandboxed tests without Node file access, mark the criterion open).',
    ].join('\n');
  if (stack.adapter === 'python') return python;
  const all = stack.commands ?? [];
  const testCommands = all.filter(({ format }) => !isCheckFormat(format));
  const commands = testCommands.length > 0 ? testCommands : all;
  const generic = `If the environment variable TEMRAX_PROOF is set, append one line to the file it names: ${name}= followed by the value the test measured.`;
  const lines = commands.map(({ tool, args = [], format }) => {
    if (format === 'go-json') return GO_REPORTING + '\n' + `t.Attr("${name}", ${measured.go})`;
    if (format === 'jest-json') return file;
    if ([tool, ...args].some((arg) => arg.includes('vitest')))
      return hasAnnotations(tool, args) ? vitestWithFallback : vitestFile;
    if (args.some((arg) => arg === '--junitxml' || arg.startsWith('--junitxml='))) return python;
    if (args.includes('--test-reporter=junit')) return node;
    return generic;
  });
  const distinct = new Set(lines);
  if (distinct.has(vitestWithFallback)) {
    distinct.delete(vitestFile);
    distinct.delete(file);
  }
  if (distinct.has(vitestFile)) distinct.delete(file);
  if (distinct.has(file) || distinct.has(vitestFile) || distinct.has(vitestWithFallback))
    distinct.delete(generic);
  return [...distinct].join('\n');
}

export function criteriaStop(
  gaps: CriteriaGaps,
  stack: StackConfig,
  tested = false,
  review = false,
) {
  const { incomplete, missing, unreadable, tests, files, later } = gaps;
  const reason =
    incomplete || unreadable.length
      ? 'criteria_unreadable'
      : missing
        ? 'criteria_missing'
        : 'proof_missing';
  const message = [
    tested ? 'The tests passed. Nothing was merged yet.' : 'Nothing was tested or merged yet.',
  ];
  const next: string[] = [];
  const topics: string[] = [];
  const criteria = tests.length || files.length || unreadable.length;
  if (incomplete) {
    topics.push('missing history');
    message.push(
      'This clone holds only a part of the history of this branch, so criteria can be missing.',
    );
    next.push(
      missing || criteria
        ? 'Run "git fetch --unshallow" first.'
        : `Run "git fetch --unshallow", then "${temraxCommand('deliver')}" again.`,
    );
  }
  if (missing) {
    topics.push('unnamed results');
    message.push(
      incomplete
        ? 'The visible commits name no requested results.'
        : 'No commit of this branch names the results the user asked for, so Temrax cannot tell whether the change delivers them.',
    );
    next.push(
      [
        (incomplete
          ? 'If no commit in the full history names the requested results, write'
          : 'Write') +
          ' one line for each result into a commit message; an empty commit is fine. One value for each line, taken from the request and not from your code. Copy a message or number the user gave exactly as written. Write the short value itself, not a sentence: Temrax compares it as text. Two results in one sentence of the request get two lines.',
        'Criterion total-with-tax: an order of 100 with 7.7 % tax => 107.70',
        'Criterion empty-order: an order without items is refused with this message => Order is empty',
      ].join('\n'),
    );
  }
  if (unreadable.length) {
    message.push(
      `Temrax cannot use ${unreadable.length} criterion ${unreadable.length === 1 ? 'line' : 'lines'}; see "unreadable".`,
    );
    const fixes = unreadable.map(({ id, why }) => {
      if (why === 'named_twice') return `Criterion ${id}: <request> => <value>`;
      const name = why === 'reserved_name' ? '<another name>' : '<name>';
      return `Criterion ${id} dropped: written again as ${name}`;
    });
    next.push(['Write these lines into a new commit message:', ...fixes].join('\n'));
  }
  if (tests.length) {
    // The criteria reader accepts at most 200 characters and withholds unsafe lines.
    const fixed = tests.filter((item) => item.fixed).map((item) => item.id);
    if (fixed.length)
      message.push('The test writes the expected text itself for: ' + fixed.join(', ') + '.');
    const requested = tests
      .filter((item) => !item.fixed)
      .map(({ id, expected }) => id + ' (expected ' + JSON.stringify(expected) + ')');
    if (requested.length && !tested && reason === 'proof_missing')
      message.push(
        'Temrax found no literal match for ' +
          requested.join(', ') +
          '. Write each name in full in a test file. Use it in only one test in the project.',
      );
    else if (requested.length)
      message.push('No test reports a value for: ' + requested.join(', ') + '.');
  }
  for (const { id, path } of files) message.push(`This line is not new in ${path}: ${id}.`);
  if (unreadable.some(({ why }) => why === 'unreadable'))
    message.push(
      'Write each result on one line as Criterion <name>: <request> => <value>. Use a lowercase name like nan-discount (1 to 64 characters, first a-z, then a-z, 0-9, - or _). Give both the request and the value 1 to 200 characters each. Leave out secrets and control characters.',
    );
  if (criteria) topics.push('criteria');
  message.push(
    'This is the only stop for ' + topics.join(' and ') + ' on this branch on this computer.',
  );
  for (const path of new Set(files.map((item) => item.path)))
    next.push(
      `Put the exact line of the criterion into ${path}, or correct the criterion in a new commit.`,
    );
  if (missing || tests.length) {
    next.push(
      'Assert the result in the test, then report what the test measured, never the expected text itself. At the end of the test report each result under its criterion name.\n' +
        toolExample(stack, tests[0]),
    );
  }
  if (!incomplete || next.length > 1) {
    // The reviewer must see the pushed change. Fetching history alone needs no review.
    if (review) next.push('Commit and push.', reviewWithWords + '.');
    next.push(
      (review ? 'Run' : 'Commit, push and run') +
        ` "${temraxCommand('deliver')}" again. Temrax compares both values as text: 107.7 is not 107.70.`,
    );
  }
  return {
    reason,
    message: message.join(' '),
    next,
    without:
      'For a result that no test can observe, write `Criterion <name> open: <reason>`. For a change without such a result, write `Criterion none: <reason>`. Temrax then delivers without the word Verified. A name that is wrong or no longer asked for: `Criterion <name> dropped: <reason>`.',
    ...(later
      ? {
          note: 'A result named after the work began counts and is marked as named later. Next time name the results in the first commit.',
        }
      : {}),
    unreadable,
  };
}
