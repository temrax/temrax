// `temrax agents`: who reviews whom, with which model at which effort, in effect on the main branch
// and in the working folder. It reads both files and this computer, and changes nothing. The
// commands that write, `temrax agents apply` and `temrax agents review`, lie beside it.
import type { Host } from './host.ts';
import { configuredKeyNames } from './keys.ts';
import { parseOptions } from './options.ts';
import { EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { applyAgents } from './agents/apply.ts';
import { readComputer } from './agents/computer.ts';
import type { Computer } from './agents/computer.ts';
import { describeAgents } from './agents/matrix.ts';
import { checkout, readFile, readMain } from './agents/read.ts';
import type { FileRead } from './agents/read.ts';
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

async function report(repository: string, git: string, host: Host): Promise<AgentsReport> {
  const main = await readMain(repository, git);
  const folder = await readFile(
    { kind: 'installation', directory: repository },
    'Run temrax init in this folder.',
    'Correct the file. git diff shows what changed.',
  );
  const names = [main.file, folder].flatMap((file) =>
    file.state === 'read' ? configuredKeyNames(file.config) : [],
  );
  const computer = await readComputer(host, names);
  const inEffect = readingOf(main.file, computer);
  const working = readingOf(folder, computer);
  const both = inEffect.state === 'read' && working.state === 'read';
  return {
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
}

export async function agents(argv: readonly string[], host: Host): Promise<ExitCode> {
  if (argv[0] === 'apply') return applyAgents(argv.slice(1), host);
  if (argv[0] === 'review') return reviewAgents(argv.slice(1), host);
  const options = parseOptions(argv, AGENTS_OPTIONS);
  const answer = await report(checkout(host, options), gitExecutable(host, options), host);
  host.write(
    options.flag('--json') ? JSON.stringify(answer) : agentsText(answer, options.flag('--all')),
  );
  return answer.exit;
}
