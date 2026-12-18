import { qa } from './qa.ts';
import { deliver } from './deliver.ts';
import { doctor } from './doctor.ts';
import { gateCommand } from './gate.ts';
import type { Host } from './host.ts';
import { hostCommand } from './host-mark.ts';
import { init } from './init.ts';
import { observe } from './observe.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { reviewCommand } from './review.ts';
import { route } from './route.ts';
import { slot } from './slot.ts';
import { verify } from './verify.ts';

const COMMANDS = {
  init,
  deliver,
  qa,
  route,
  doctor,
  observe,
  slot,
  verify,
  review: reviewCommand,
  gate: gateCommand,
  host: hostCommand,
} as const;

type CommandName = keyof typeof COMMANDS;

export const USAGE = [
  'temrax <command> [options]',
  '',
  'Commands:',
  '  init     set up one project without replacing its files',
  '  qa       plan tests from the pull request and its merge base before building',
  '  deliver  verify and gate the ready GitHub pull request of this checkout',
  '  route    run one router job standalone and write its result.json',
  '  doctor   qualify this host: launchers, clients, WSL, unconfirmed jobs, slots',
  '  observe  journal the telemetry of a repository on this host and write its report',
  '           emit --kind <kind> records one operation in the inbox',
  '           hook --client claude-code reads one time marker from standard input',
  '  slot     run a command in a load slot or the exclusive window; status, cancel, reap, release',
  '  verify   plan, approve, run; recheck; the aggregate run; the CI shard job',
  '  review   status and run: the round of a role on a pull request, its record and report',
  '  gate     decide a pull request, report it and merge it when the gate allows; accept surfaces;',
  '           choose the contract and check the records to publish',
  "  host     mark this host personal for named providers' subscriptions, or unmark it",
  '',
  'See the CLI documentation of the temrax package for every option and exit code.',
].join('\n');

function refusal(host: Host, error: CliRefusal, command: string | null): ExitCode {
  host.write(
    JSON.stringify({ command, exit: EXIT.refused, refusal: error.code, message: error.message }),
  );
  return EXIT.refused;
}

// Runs one command line and returns its exit code. A refusal and an unexpected failure are one
// JSON line each; neither repeats an input value.
export async function run(argv: readonly string[], host: Host): Promise<ExitCode> {
  const [name, ...rest] = argv;
  if (name === undefined || name === '--help' || name === 'help') {
    host.write(USAGE);
    return EXIT.passed;
  }
  if (!Object.hasOwn(COMMANDS, name))
    return refusal(host, new CliRefusal('unknown_command', 'this command does not exist'), null);
  const command = COMMANDS[name as CommandName];
  try {
    return await command(rest, host);
  } catch (error) {
    if (error instanceof CliRefusal) return refusal(host, error, name);
    host.write(
      JSON.stringify({
        command: name,
        exit: EXIT.failed,
        failure: error instanceof Error ? error.name : 'unknown',
      }),
    );
    return EXIT.failed;
  }
}
