// `temrax roles`: who reviews whom, with which model at which effort, in effect on the main branch
// and in the working folder. It reads both files and this computer, and changes nothing. The
// writing command, `temrax roles apply`, lies beside it.
import type { Host } from './host.ts';
import { configuredKeyNames } from './keys.ts';
import { parseOptions } from './options.ts';
import { EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { applyRoles } from './roles/apply.ts';
import { readComputer } from './roles/computer.ts';
import type { Computer } from './roles/computer.ts';
import { describeRoles } from './roles/matrix.ts';
import { checkout, readFile, readMain } from './roles/read.ts';
import type { FileRead } from './roles/read.ts';
import { setRoles } from './roles/set.ts';
import { rolesText } from './roles/text.ts';
import type { Reading, RolesReport } from './roles/text.ts';
import { gitExecutable } from './settings.ts';

const ROLES_OPTIONS = {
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
        matrix: describeRoles(file.config, computer),
      }
    : file;

const blocks = (reading: Reading) =>
  reading.state === 'refused' ||
  (reading.state === 'read' && reading.matrix.hints.some(({ level }) => level === 'blocking'));

export async function rolesReport(
  repository: string,
  git: string,
  host: Host,
): Promise<RolesReport> {
  const main = await readMain(repository, git);
  const folder = await readFile(
    { kind: 'installation', directory: repository },
    'Run temrax init in this folder.',
    'Correct the file. git diff shows what changed.',
  );
  const names = [main.file, folder].flatMap((file) =>
    file.state === 'read' ? configuredKeyNames(file.config) : [],
  );
  const computer = readComputer(host, names);
  const inEffect = readingOf(main.file, computer);
  const working = readingOf(folder, computer);
  const both = inEffect.state === 'read' && working.state === 'read';
  return {
    command: 'roles',
    exit: blocks(inEffect) || blocks(working) ? EXIT.domainBlocked : EXIT.passed,
    inEffect: { branch: main.branch, commit: main.commit, ...inEffect },
    workingFolder: {
      ...working,
      differs: both ? inEffect.fingerprint !== working.fingerprint : null,
      rolesDiffer: both ? JSON.stringify(inEffect.matrix) !== JSON.stringify(working.matrix) : null,
    },
    computer,
  };
}

export async function roles(argv: readonly string[], host: Host): Promise<ExitCode> {
  if (argv[0] === 'apply') return applyRoles(argv.slice(1), host);
  if (argv[0] === 'set') return setRoles(argv.slice(1), host);
  const options = parseOptions(argv, ROLES_OPTIONS);
  const answer = await rolesReport(checkout(host, options), gitExecutable(host, options), host);
  host.write(
    options.flag('--json') ? JSON.stringify(answer) : rolesText(answer, options.flag('--all')),
  );
  return answer.exit;
}
