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

// The commands of the primary contract. `route`, `doctor`, `observe`, `slot`, `verify`, `review`,
// `gate` and `host` exist in this phase; `render` belongs to a later phase and answers with a
// structured refusal instead of a placeholder result.
const COMMANDS = {
  init,
  route,
  doctor,
  observe,
  slot,
  verify,
  review: reviewCommand,
  gate: gateCommand,
  host: hostCommand,
  render: null,
} as const;

// The phase this build of the CLI delivers.
export const PHASE = 'RG';

type CommandName = keyof typeof COMMANDS;

export const USAGE = [
  'temrax <command> [options]',
  '',
  'Commands of this phase:',
  '  init     set up one project without replacing its files',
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
  'Commands of later phases (refused with command_not_in_phase):',
  '  render',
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
  if (command === null)
    return refusal(
      host,
      new CliRefusal('command_not_in_phase', `${name} is not available in phase ${PHASE}`),
      name,
    );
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
