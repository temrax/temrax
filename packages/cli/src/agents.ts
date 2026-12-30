// `temrax agents`: who reviews whom, with which model at which effort, in effect on the main branch
// and in the working folder. It reads both files and this computer, and changes nothing. The
// commands that write, `temrax agents apply`, `temrax agents set`, and `temrax agents review`,
// lie beside it.
import type { Host } from './host.ts';
import { configuredKeyNames } from './keys.ts';
import { parseOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { applyAgents } from './agents/apply.ts';
import { readComputer } from './agents/computer.ts';
import type { Computer } from './agents/computer.ts';
import { describeAgents } from './agents/matrix.ts';
import { checkout, readFile, readMain } from './agents/read.ts';
import type { FileRead } from './agents/read.ts';
import { listModels } from './agents/selection.ts';
import { setAgents } from './agents/set.ts';
import { agentsText } from './agents/text.ts';
import { reviewAgents } from './agents/written-by.ts';
import type { Reading, AgentsReport } from './agents/text.ts';
import { gitExecutable } from './settings.ts';

const AGENTS_OPTIONS = {
  '--all': 'flag',
  '--json': 'flag',
  '--repository': 'value',
  '--git': 'value',
} as const;

const readingOf = (file: FileRead, computer: Computer): Reading =>
  file.state === 'read'
    ? {
        state: 'read',
        fingerprint: file.fingerprint,
        matrix: describeAgents(file.config, computer),
      }
    : file;

const blocks = (reading: Reading) =>
  reading.state === 'refused' ||
  (reading.state === 'read' && reading.matrix.hints.some(({ level }) => level === 'blocking'));

export async function agentsState(
  repository: string,
  git: string,
  host: Host,
  extraNames: readonly string[] = [],
): Promise<{
  readonly report: AgentsReport;
  readonly main: FileRead;
  readonly folder: FileRead;
}> {
  const main = await readMain(repository, git);
  const folder = await readFile(
    { kind: 'installation', directory: repository },
    'Run temrax init in this folder.',
    'Correct the file. git diff shows what changed.',
  );
  const names = [
    ...new Set([
      ...[main.file, folder].flatMap((file) =>
        file.state === 'read' ? configuredKeyNames(file.config) : [],
      ),
      ...extraNames,
    ]),
  ];
  const computer = await readComputer(host, names);
  const inEffect = readingOf(main.file, computer);
  const working = readingOf(folder, computer);
  const both = inEffect.state === 'read' && working.state === 'read';
  const report: AgentsReport = {
    command: 'agents',
    exit: blocks(inEffect) || blocks(working) ? EXIT.domainBlocked : EXIT.passed,
    inEffect: { branch: main.branch, commit: main.commit, ...inEffect },
    workingFolder: {
      ...working,
      differs: both ? inEffect.fingerprint !== working.fingerprint : null,
      agentsDiffer: both
        ? JSON.stringify(inEffect.matrix) !== JSON.stringify(working.matrix)
        : null,
    },
    computer,
  };
  return { report, main: main.file, folder };
}

export async function agentsReport(
  repository: string,
  git: string,
  host: Host,
): Promise<AgentsReport> {
  return (await agentsState(repository, git, host)).report;
}

const ALREADY_UNCHANGED = /\b(?:nothing was written|is unchanged|nothing was changed)\b/iu;

/**
 * Ensures every write-command refusal states once that nothing was written, and points unknown
 * options or stray positional arguments to `--help` in one shared place.
 */
export function formatAgentWriteRefusal(
  subcommand: 'apply' | 'set' | 'review',
  error: CliRefusal,
): CliRefusal {
  let message = error.message.trim();
  if (
    error.code === 'invalid_option' &&
    /^(?:unknown option\b|positional arguments are not accepted\b)/iu.test(message) &&
    !message.includes('--help')
  ) {
    const base = /[.!?]$/u.test(message) ? message : `${message}.`;
    message = `${base} Run temrax agents ${subcommand} --help to see valid options.`;
  }
  if (!ALREADY_UNCHANGED.test(message)) {
    const base = /[.!?]$/u.test(message) ? message : `${message}.`;
    message = `${base} Nothing was written.`;
  }
  return message === error.message ? error : new CliRefusal(error.code, message);
}

async function runAgentWrite(
  subcommand: 'apply' | 'set' | 'review',
  action: () => Promise<ExitCode>,
): Promise<ExitCode> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof CliRefusal) throw formatAgentWriteRefusal(subcommand, error);
    throw error;
  }
}

export async function agents(argv: readonly string[], host: Host): Promise<ExitCode> {
  if (argv[0] === 'apply') return runAgentWrite('apply', () => applyAgents(argv.slice(1), host));
  if (argv[0] === 'models') return listModels(argv.slice(1), host);
  if (argv[0] === 'set') return runAgentWrite('set', () => setAgents(argv.slice(1), host));
  if (argv[0] === 'review') return runAgentWrite('review', () => reviewAgents(argv.slice(1), host));
  const options = parseOptions(argv, AGENTS_OPTIONS);
  const { report: answer } = await agentsState(
    checkout(host, options),
    gitExecutable(host, options),
    host,
  );
  host.write(
    options.flag('--json') ? JSON.stringify(answer) : agentsText(answer, options.flag('--all')),
  );
  return answer.exit;
}
