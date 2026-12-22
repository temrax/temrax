// `temrax roles`: who reviews whom, with which model at which effort, in effect on the main branch
// and in the working folder. It reads both files and this computer, and changes nothing.
import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { ConfigRefusal, loadConfig, readConfigSource } from '@temrax/core/config';
import type { ConfigSource, EffectiveConfig } from '@temrax/core/config';
import { originDefault } from '@temrax/observer';
import { resolveCommit } from '@temrax/verify';
import type { Host } from './host.ts';
import { configuredKeyNames } from './keys.ts';
import { checkoutOf } from './observe-root.ts';
import { hostPath, parseOptions } from './options.ts';
import type { ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { readComputer } from './roles/computer.ts';
import type { Computer } from './roles/computer.ts';
import { describeRoles } from './roles/matrix.ts';
import { rolesText } from './roles/text.ts';
import type { Reading, RolesReport } from './roles/text.ts';
import { gitExecutable } from './settings.ts';

const ROLES_OPTIONS = { '--json': 'flag', '--repository': 'value', '--git': 'value' } as const;

type NotRead = Exclude<Reading, { readonly state: 'read' }>;
type FileRead =
  | { readonly state: 'read'; readonly config: EffectiveConfig; readonly fingerprint: string }
  | NotRead;

function checkout(host: Host, options: ParsedOptions): string {
  const given = options.value('--repository');
  const folder = given === undefined ? process.cwd() : hostPath(host, given, '--repository');
  let found: string | null = null;
  try {
    found = checkoutOf(realpathSync.native(folder));
  } catch {
    /* Use the fixed diagnostic below. */
  }
  if (found === null)
    throw new CliRefusal(
      'checkout_refused',
      'Type temrax roles in a project folder, or name the project with --repository.',
    );
  return found;
}

// Git may check the same file out with other line ends.
const fingerprintOf = (text: string) =>
  createHash('sha256').update(text.replaceAll('\r\n', '\n'), 'utf8').digest('hex').slice(0, 12);

async function readFile(source: ConfigSource, missing: string, refused: string): Promise<FileRead> {
  let text = '';
  const read = async (from: ConfigSource) => (text = await readConfigSource(from));
  try {
    const config = await loadConfig({ source }, { read });
    return { state: 'read', config, fingerprint: fingerprintOf(text) };
  } catch (error) {
    if (!(error instanceof ConfigRefusal)) throw error;
    const { code } = error;
    return code === 'source_unavailable'
      ? { state: 'missing', code, cause: 'There is no temrax.config.json.', next: missing }
      : {
          state: 'refused',
          code,
          cause: 'Temrax does not accept temrax.config.json.',
          next: refused,
        };
  }
}

async function readMain(repository: string, git: string) {
  const ref = await originDefault(repository);
  const commit = ref === null ? null : await resolveCommit({ repository, git }, ref);
  if (ref === null || commit === null)
    return {
      branch: null,
      commit: null,
      file: {
        state: 'unknown',
        code: 'repository_unreadable',
        cause: 'Git has no record of the main branch of origin.',
        next: 'Run git remote set-head origin --auto.',
      } satisfies FileRead,
    };
  const file = await readFile(
    { kind: 'base', repository, commit, gitExecutable: git },
    'Bring the file to the main branch, then run git fetch.',
    'Correct the file and bring it to the main branch.',
  );
  return { branch: ref.replace('refs/remotes/', ''), commit, file };
}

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

async function report(repository: string, git: string, host: Host): Promise<RolesReport> {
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
  const options = parseOptions(argv, ROLES_OPTIONS);
  const answer = await report(checkout(host, options), gitExecutable(host, options), host);
  host.write(options.flag('--json') ? JSON.stringify(answer) : rolesText(answer));
  return answer.exit;
}
