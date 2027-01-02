import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { inCommand } from '@temrax/core';
import { checkoutOf } from '@temrax/core/project-files';
import { BusyProjectFileError } from '@temrax/verify';
import { HelperFailure } from '@temrax/supervisor/execution';
import { withFolderChecks } from '@temrax/supervisor/host';
import { folderRefusal, ownershipDenied } from './adapter-diagnostic.ts';
import { team } from './commands/team.ts';
import { qa } from './qa.ts';
import { image } from './commands/image.ts';
import { GO_REPORTING, JS_REPORTING, PYTEST_REPORTING } from './cures.ts';
import { deliver } from './deliver.ts';
import { doctor } from './doctor.ts';
import { gateCommand } from './gate.ts';
import type { Host } from './host.ts';
import { hostCommand } from './host-mark.ts';
import { init } from './init.ts';
import { keys, KEYS_WORDS } from './keys-command.ts';
import { observe } from './observe.ts';
import { CliRefusal, EXIT, heldCode, lockedProjectFileAdvice } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { reviewCommand } from './review.ts';
import { agents } from './agents.ts';
import { route } from './route.ts';
import { sayProgress } from './progress.ts';
import { markCaller, showsWork } from './session-mark.ts';
import { slot } from './slot.ts';
import { ui } from './ui.ts';
import { verify, VERIFY_OPERATIONS } from './verify.ts';

const COMMANDS = {
  init,
  team,
  deliver,
  qa,
  agents,
  image,
  keys,
  route,
  doctor,
  observe,
  ui,
  slot,
  verify,
  review: reviewCommand,
  gate: gateCommand,
  host: hostCommand,
} as const;

type CommandName = keyof typeof COMMANDS;

const HELP = {
  team: 'temrax team <checkout|check>\nFetch or verify the commit of a GitHub Actions run.',
  init: 'temrax init [--repository <dir>] [--github-host <hostname>] [--test-command <command> --test-reports <pattern>]...\n  [--test-folder <folder>] [--test-format <format>] [--test-environment <name>]\nSet up the project in the current or named directory without replacing existing files.\nConfirm the exact GitHub Enterprise host after checking the name shown by init.\nName the test command of a project that Temrax does not recognize. {reports} in it stands for\na new folder outside the checkout.',
  deliver: `temrax deliver
Verify the pushed branch of this checkout and land it: the ready pull request on GitHub, the default branch on other hosts.

Name each requested result in a commit message of the branch, on a line of its own. Two results are two lines.
  Criterion <name>: <request> => <value>
Use a lowercase name like nan-discount. Start with a letter (a-z), then use only a-z, 0-9, hyphens or underscores, up to 64 characters in all.
Assert each result first. At the end of the test, report the value you measured under the same name.
  node --test   await t.test('<name>=' + value, () => {});
  Vitest 3.2+   await annotate(String(value), '<name>');  (take { annotate } from the test context)
  pytest        record_property("<name>", str(value))
  Go 1.25+      t.Attr("<name>", fmt.Sprint(value))
  other tools   if TEMRAX_PROOF is set, append the line <name>=, followed by the value, to the file it names

${PYTEST_REPORTING}
${GO_REPORTING}
For Jest or an older or unknown Vitest version, use a project test command.
${JS_REPORTING}
  if (process.env.TEMRAX_PROOF) fs.appendFileSync(process.env.TEMRAX_PROOF, '<name>=' + value + '\\n');
Copy a message or number the user gave exactly as written. Never report the expected text itself.`,
  qa: 'temrax qa\nPlan tests for the open GitHub pull request from the root of the pushed branch.',
  agents:
    'temrax agents [--all | --json] [--repository <dir>] [--git <file>]\nShow who reviews whom, with which model at which effort, and what would stop a review.\n--all lists every model of an agent instead of the one tried first.\nIt shows the main branch and the working folder, and changes nothing.\n\ntemrax agents apply --setup verify|review|review-and-qa [--writers claude,codex,antigravity]\n    [--reviewers <model>:<effort>[,...]] [--qa <model>:<effort>] [--image on|off|<model>:<effort>]\n    [--scope repository|<paths>] [--pay subscription|api] [--expect <fingerprint>] [--repository <dir>] [--git <file>]\nTurn review and the image checker on or off in temrax.config.json of the working folder and show what changes.\nThe commands it prints commit that file and what temrax init wrote. Another change in such a file is named and left to you.\n--qa names the one model that writes the QA plans. No other one runs, and only its vendor gets the release.\n\ntemrax agents review --written-by <vendor or model> --by <vendor or model:effort>[,...]\n    [--second <vendor or model:effort>[,...]] [--written-by ... --by ...]\n    [--expect <fingerprint>] [--repository <dir>] [--git <file>]\nSay who reviews whose work. A vendor is anthropic, openai or google.',
  image:
    'temrax image check --image <file> [--image <file> ...] --expect <text|@file> [--before <file>] [--repository <dir>] [--base <commit>] [--route api-first|subscription-only] [--codex <file>] [--codex-home <dir>]\nCheck visual claims without a pull request.',
  keys: 'temrax keys [--json] [--repository <dir>]\nShow for each vendor whether an API key is set, where it comes from and which agents use it.\n\ntemrax keys set <anthropic|google|openai> [--no-check] [--repository <dir>]\nAsk for the key in this terminal without showing it, ask the vendor whether it works and store it\nin ~/.temrax/keys.env. --no-check stores it without asking the vendor.\n\ntemrax keys remove <anthropic|google|openai> [--repository <dir>]\nTake the key out of ~/.temrax/keys.env.',
  route:
    'temrax route --repository <dir> --base <commit> --candidate <commit> --role <role> --prompt-file <file> --result <new file> [options]\nRun one router job. For --operation work use --worktree <dir> and --delivery <id> in place of --candidate.',
  doctor:
    'temrax doctor [--git <file>] [--config-dir <dir>] [--probe-profiles] [options]\nCheck the launcher, configured clients, WSL and slot state. Supply client settings for profile probes.',
  observe:
    'temrax observe [--repository <dir>] [--root <dir>] [options]\nJournal repository activity and write its report. Use emit --kind <kind> for one operation, session --role <name> for the role of the calling session or hook --client claude-code for one time marker.',
  ui: 'temrax ui [--file] [--no-open]\nShow the last complete project figures, then refresh this tab on a local terminal.\nUse --file or TEMRAX_UI=file for a static file. With --no-open, write the file without opening a browser.',
  slot: 'temrax slot run --cwd <dir> [options] -- <file> [<argument> ...]\nRun a command under a load limit. Manage slots with status, cancel, reap or release.',
  verify:
    'temrax verify plan\ntemrax verify run\ntemrax verify check [--repository <dir>] [--command <name>...]\ntemrax verify <plan|approve|run> --repository <dir> --base <commit> [options]\nWithout options, plan and run use the enclosing Git checkout and the commit recorded locally at origin/HEAD. With options, supply both --repository and --base. check runs the configured test commands once on the checkout as it stands without proving a delivery. Also supports confirm, confirmation, recheck, aggregate, aggregate-status, aggregate-release, queue-run and --ci-shard.',
  review:
    'temrax review <status|run|authorize> [options]\nInspect or run the next review that the pull request of this checkout needs, or allow one extra check at the terminal. No option is needed.\nName another pull request with --repository <dir> --repository-name <owner/name> --pull-request <n> --role <role>. See temrax review run --help.\nFor an extra review with the original request, use temrax review authorize --request-file <file> and supply the same words to temrax review run.',
  gate: 'temrax gate --repository <dir> --repository-name <owner/name> --pull-request <n> [options]\nDecide and submit a pull request. For GitHub use --vcs github --gh <file>. Other commands include accept, records and queue-plan.',
  host: 'temrax host mark-personal --subscription <provider ids>\ntemrax host unmark\nMark this host for personal subscriptions or remove its mark.',
} satisfies Record<CommandName, string>;

const VERIFY_CHECK_HELP = `temrax verify check [options]
Run the configured test commands once on the working checkout as it stands to check that setup works.
Reads working-tree temrax.config.json and writes no delivery proof or evidence.

Options:
  --repository <dir>   path to the Git checkout (default: enclosing checkout)
  --command <name>     run only the named command (repeatable)
  --git <file>         explicit git executable
  --node <file>        explicit node executable
  --python <file>      explicit python executable
  --playwright <file>  explicit playwright executable`;

const REVIEW_RUN_HELP = `temrax review run [options]
Review the pull request of this checkout: the next review it needs, with the text of the pull request as the order.
Run it in the project folder on the pushed branch. No option is needed.

  --author <family>[:<model>]  who wrote the change, once for each family, when Temrax asks for it
  --role <role>                another role than the next one
  --prompt-file <file>         another order for the reviewer
  --request-file <file>        original request in a UTF-8 file outside the checkout (up to 64 KiB)
                               Single-user reviews send it to the review provider with the order.
                               Only a digest is kept in the local state directory.

temrax review run --repository <dir> --repository-name <owner/name> --pull-request <n> --role <role> --authors <file> --prompt-file <file> --result <new file> [options]
Review the open round of one role on a named pull request and record the answer. Paths are fully qualified.

Required when a pull request is named:
  --repository <dir>        repository with the commits and records; the local adapter needs it bare
  --repository-name <name>  repository name, such as owner/name
  --pull-request <n>        pull request number
  --role <role>             a role of router.assignments, such as review
  --authors <file>          JSON {"candidate":"<head commit>","entries":[{"kind":"author","family":"<family>","model":"<model>"}]}
                            kind is author, co-author or writer; one entry has the kind author.
                            Or --author <family>[:<model>], once for each family
  --prompt-file <file>      what to review; the answer format is appended
  --result <new file>       receives the job result

For a GitHub pull request:
  --vcs github --gh <file>
  --vcs github --github-app-id <id> --github-app-key <file>

Reviewer client, never searched on PATH:
  --codex <file>  --claude <file>  --agy <file>  --codex-home <dir>

Other options:
  --profile <id>  --answer <new file>  --probe-record <new file>  --operation review|role
  --first-role <role>  --locale en|de  --contract <file>  --ci github-actions|none
  --route api-first|subscription-only  --read-confinement strict|non-strict
  --caller-provider <provider>  --git <file>  --launcher native|wsl  --wsl-executable <file>
  --wsl-distribution <name>  --wsl-node <path>  --wsl-bridge <path>  --wsl-slot <path>
  --wsl-codex-home <path>`;

const VERIFY_RUN_HELP = `temrax verify run
temrax verify run --repository <dir> --base <commit> [options]
Run verification for the current checkout or the named repository and base commit.
Without options, uses the enclosing Git checkout and the commit recorded locally at origin/HEAD.
With options, supply both --repository (fully qualified path) and --base (full commit SHA).

Options:
  --repository <dir>       fully qualified path to the Git checkout
  --base <commit>          full base commit SHA to compare against
  --approval <digest>      approved verification plan digest
  --known-failing <digest> approved known-failing list digest (requires --approval)
  --contract <file>        contract file (team mode)
  --enforcing <prefix>     relative path prefix to enforce (repeatable)
  --git <file>             path to Git executable
  --node <file>            path to Node.js executable
  --python <file>          path to Python executable
  --playwright <file>      path to Playwright executable`;

const SUBCOMMAND_HELP: Readonly<Record<string, string>> = {
  'review run': REVIEW_RUN_HELP,
  'verify run': VERIFY_RUN_HELP,
  'verify check': VERIFY_CHECK_HELP,
};

const KNOWN_SUBCOMMANDS: Readonly<Partial<Record<CommandName, ReadonlySet<string>>>> = {
  team: new Set(['checkout', 'check']),
  image: new Set(['check']),
  route: new Set(['status', 'reap']),
  // observe session handles its own dedicated --help / -h output inside observe.ts,
  // and observe hook is the silent client-hook fast path dispatched directly by main.ts.
  observe: new Set(['emit']),
  slot: new Set(['run', 'status', 'cancel', 'reap', 'release']),
  verify: new Set(Object.keys(VERIFY_OPERATIONS)),
  review: new Set(['status', 'run', 'authorize']),
  gate: new Set(['accept', 'records', 'queue-plan', 'queue-run']),
  host: new Set(['mark-personal', 'unmark']),
};

export const USAGE = [
  'temrax <command> [options]',
  'temrax --version | -v',
  'temrax --help | -h',
  '',
  'Commands:',
  '  team     fetch or verify the commit of a GitHub Actions run',
  '  init     set up one project without replacing its files',
  '  qa       plan tests from the pull request and its merge base before building',
  '  image    check visual expectations on screenshots',
  '  deliver  verify this branch and land it',
  '  agents   show who reviews whom, with which model at which effort',
  '  keys     connect a vendor by API key, typed hidden in the terminal; show and remove',
  '  route    run one router job standalone and write its result.json',
  '  doctor   qualify this host: launchers, clients, WSL, unconfirmed jobs, slots',
  '  observe  journal the telemetry of a repository on this host and write its report',
  '           emit --kind <kind> records one operation in the inbox',
  '           session --role <name> notes what the calling session works as',
  '           hook --client claude-code reads one time marker from standard input',
  '  ui       show the cost per verified outcome of this project in the browser',
  '  slot     run a command in a load slot or the exclusive window; status, cancel, reap, release',
  '  verify   plan, approve, run, check; recheck; the aggregate run; the CI shard job',
  '  review   inspect or run a review and authorize a single extra check',
  '  gate     decide a pull request, report it and merge it when the gate allows; accept surfaces;',
  '           choose the contract and check the records to publish',
  "  host     mark this host personal for named providers' subscriptions, or unmark it",
  '',
  'See the CLI documentation of the temrax package for every option and exit code.',
].join('\n');

const PROGRESS_INTERVAL_MS = 55_000;

// Only the outer command owns progress, including while delivery invokes verification.
function progress(host: Host, name: string, rest: readonly string[]): (() => void) | undefined {
  const lines =
    name === 'deliver'
      ? {
          start: 'Delivering the change. This can take as long as the tests.\n',
          still: 'Still delivering the change.\n',
        }
      : name === 'verify' && rest[0] === 'run' && !(rest.length === 2 && isHelpFlag(rest[1]))
        ? {
            start: 'Verifying the change. This can take as long as the tests.\n',
            still: 'Still verifying the change.\n',
          }
        : name === 'verify' && rest[0] === 'check' && !(rest.length === 2 && isHelpFlag(rest[1]))
          ? {
              start: 'Checking the setup. This can take as long as the tests.\n',
              still: 'Still checking the setup.\n',
            }
          : null;
  if (lines === null || host.terminal?.()) return undefined;
  let broken = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let unsubscribe: (() => void) | undefined;
  const stop = () => {
    if (timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
    unsubscribe?.();
    unsubscribe = undefined;
  };
  unsubscribe = host.onStderrError?.(() => {
    broken = true;
    stop();
  });
  const say = (line: string) => {
    if (!broken && !sayProgress(host, line)) broken = true;
    return !broken;
  };
  if (!say(lines.start)) {
    stop();
    return undefined;
  }
  timer = setInterval(() => {
    if (!say(lines.still)) stop();
  }, PROGRESS_INTERVAL_MS);
  timer.unref();
  return stop;
}

function refusal(host: Host, error: CliRefusal, command: string | null): ExitCode {
  host.write(
    JSON.stringify({
      command,
      exit: EXIT.refused,
      refusal: error.code,
      message: error.message,
      place: error.place,
    }),
  );
  return EXIT.refused;
}

const isHelpFlag = (argument: string | undefined) => argument === '--help' || argument === '-h';

// Runs one command line and returns its exit code. A refusal and an unexpected failure are one
// JSON line each; neither repeats an input value.
/** Checkout-relative POSIX path when Windows EBUSY hit a regular file strictly inside the checkout. */
function lockedCheckoutPath(host: Host, rest: readonly string[], error: unknown): string | null {
  if (host.platform !== 'win32' || heldCode(error) !== 'EBUSY') return null;
  const raw = (error as NodeJS.ErrnoException).path;
  if (typeof raw !== 'string' || raw.length === 0) return null;
  let root: string;
  const repoIndex = rest.indexOf('--repository');
  if (repoIndex >= 0 && rest[repoIndex + 1]) {
    root = resolve(rest[repoIndex + 1]!);
  } else {
    const flagEq = rest.find((arg) => arg.startsWith('--repository='));
    if (flagEq) {
      root = resolve(flagEq.slice('--repository='.length));
    } else {
      try {
        root = checkoutOf(process.cwd()) ?? process.cwd();
      } catch {
        root = process.cwd();
      }
    }
  }
  try {
    const rootReal = realpathSync.native(root);
    let fileReal: string;
    try {
      fileReal = realpathSync.native(raw);
    } catch {
      fileReal = resolve(raw);
    }
    const rel = relative(rootReal, fileReal);
    if (!rel || isAbsolute(rel)) return null;
    const posix = rel.replaceAll('\\', '/');
    const parts = posix.split('/');
    if (parts.includes('..') || parts.includes('')) return null;
    let current = rootReal;
    for (const part of parts) {
      current = join(current, part);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      if (!stat || stat.isSymbolicLink()) return null;
    }
    return posix;
  } catch {
    return null;
  }
}

export async function run(argv: readonly string[], host: Host): Promise<ExitCode> {
  const [name, ...rest] = argv;
  if (name === undefined || isHelpFlag(name) || name === 'help') {
    host.write(USAGE);
    return EXIT.passed;
  }
  const showVersion = rest.length === 0 && (name === '--version' || name === '-v');
  if (!showVersion && !Object.hasOwn(COMMANDS, name))
    return refusal(
      host,
      new CliRefusal(
        'unknown_command',
        'Temrax is installed. This command is unknown. Run temrax --help to list available commands.',
      ),
      null,
    );
  if (rest.length === 1 && isHelpFlag(rest[0])) {
    host.write(HELP[name as CommandName]);
    return EXIT.passed;
  }
  if (name === 'agents' && rest.length === 2 && isHelpFlag(rest[1])) {
    // Its part of the help above, between empty lines.
    const own = HELP.agents
      .split('\n\n')
      .find((part) => part.startsWith(`temrax agents ${rest[0]} `));
    if (own) {
      host.write(own);
      return EXIT.passed;
    }
  }
  if (
    name === 'keys' &&
    isHelpFlag(rest.at(-1)) &&
    rest.slice(0, -1).every((word) => KEYS_WORDS.has(word))
  ) {
    host.write(HELP.keys);
    return EXIT.passed;
  }
  if (rest.length === 2 && isHelpFlag(rest[1])) {
    const subcommands = KNOWN_SUBCOMMANDS[name as CommandName];
    if (subcommands?.has(rest[0]!)) {
      host.write(SUBCOMMAND_HELP[`${name} ${rest[0]!}`] ?? HELP[name as CommandName]);
      return EXIT.passed;
    }
  }
  try {
    if (showVersion) {
      // Locate the same package from src in a checkout and dist/src in an installation.
      const manifest = findPackageJSON(import.meta.url);
      if (!manifest) throw new Error('CLI package manifest missing');
      const { version } = JSON.parse(readFileSync(manifest, 'utf8')) as { version: string };
      host.write(version);
      return EXIT.passed;
    }
    const stop = progress(host, name, rest);
    try {
      if (showsWork(argv)) await markCaller(host, argv);
      const dispatch = () => withFolderChecks(() => COMMANDS[name as CommandName](rest, host));
      // The live page serves for hours, and the project changes meanwhile: it remembers nothing.
      return await (name === 'ui' ? dispatch() : inCommand(dispatch));
    } finally {
      stop?.();
    }
  } catch (error) {
    if (error instanceof CliRefusal) return refusal(host, error, name);
    const locked =
      host.platform === 'win32' && error instanceof BusyProjectFileError
        ? error.file
        : lockedCheckoutPath(host, rest, error);
    if (locked !== null) {
      const subcommands = KNOWN_SUBCOMMANDS[name as CommandName];
      const invoked = rest[0] && subcommands?.has(rest[0]) ? `${name} ${rest[0]}` : name;
      return refusal(
        host,
        new CliRefusal(
          locked === 'temrax.config.json' ? 'configuration_refused' : 'file_locked',
          lockedProjectFileAdvice(locked, invoked),
        ),
        name,
      );
    }
    // Of what the system said only a code of this closed list is named, never a path or a message.
    const code = heldCode(error);
    // Only Temrax's own folder in the user's home is named.
    const unmade = error instanceof HelperFailure ? folderRefusal(error.record) : null;
    host.write(
      JSON.stringify({
        command: name,
        exit: EXIT.failed,
        failure: error instanceof Error ? error.name : 'unknown',
        ...(code ? { code } : {}),
        ...(unmade && { cause: 'private-folder', hint: unmade }),
        ...(error instanceof HelperFailure &&
          ownershipDenied(error.record) && {
            cause: 'owner-check',
            hint: 'Windows could not confirm private ownership and write permissions. Run "temrax doctor" in a regular terminal under the account that owns the Temrax folders.',
          }),
      }),
    );
    return EXIT.failed;
  }
}
