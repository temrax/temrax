// Where the installer of each client puts its program. Temrax starts a client only from there or
// from a path the caller gives, never from PATH: that could name a program of the project itself.
import { join } from 'node:path';
import { checkProvenance, VerifyRefusal } from '@temrax/verify';
import { installedProgram } from './deliver.ts';
import type { Host } from './host.ts';
import type { ClientSettings } from './providers.ts';
import { CliRefusal } from './outcome.ts';

const CLIENTS = {
  claude: { name: 'Claude Code', option: '--claude' },
  codex: { name: 'the Codex CLI', option: '--codex' },
  agy: { name: 'Antigravity', option: '--agy' },
} as const;
export type ReviewClient = keyof typeof CLIENTS;

/** The places of a client's program, in the order in which they are tried. */
export function clientPlaces(
  { home, platform, programFolders }: Pick<Host, 'home' | 'platform' | 'programFolders'>,
  program: ReviewClient,
): readonly string[] {
  const local = join(home, 'AppData', 'Local');
  if (platform === 'win32')
    return {
      claude: [join(home, '.local', 'bin', 'claude.exe')],
      codex: [join(local, 'Programs', 'OpenAI', 'Codex', 'bin', 'codex.exe')],
      agy: [join(local, 'agy', 'bin', 'agy.exe')],
    }[program];
  if (program === 'agy') return [];
  const own = join(home, '.local', 'bin', program);
  const folders = programFolders ?? ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin'];
  const system = folders.map((folder) => `${folder}/${program}`);
  // The sandbox of Codex cannot start its helper from an installation below the home folder.
  return program === 'codex' ? [...system, own] : [own, ...system];
}

/** The installed client, or `null`. One inside the checkout is skipped, never started. */
export function findClient(host: Host, repository: string, program: ReviewClient): string | null {
  for (const candidate of clientPlaces(host, program)) {
    const location = installedProgram([candidate]);
    if (location === undefined) continue;
    try {
      checkProvenance(repository, [{ role: 'adapter', location }]);
      return location;
    } catch {
      continue;
    }
  }
  return null;
}

/**
 * The settings of a call for this project. The usual place of Antigravity is looked up once more when
 * the job starts, so it goes out of them when what lies there is no client for this project.
 */
export function clientsFor(
  host: Host,
  repository: string,
  settings: ClientSettings,
): ClientSettings {
  for (const program of Object.keys(CLIENTS) as ReviewClient[]) {
    const location = settings[program];
    if (location === undefined) continue;
    // A WSL codex path lives inside the Linux guest filesystem, not on the Windows host.
    if (program === 'codex' && settings.launcher === 'wsl') continue;
    try {
      checkProvenance(repository, [{ role: 'adapter', location }]);
    } catch (error) {
      if (error instanceof VerifyRefusal && error.code === 'candidate_source')
        throw new CliRefusal(
          'invalid_option',
          `option ${CLIENTS[program].option} cannot point inside the project checkout`,
        );
    }
  }
  const isUsable = settings.agyHome === undefined || findClient(host, repository, 'agy') !== null;
  return isUsable ? settings : { ...settings, agyHome: undefined };
}

export function missingClient(host: Host, program: ReviewClient, takesOption: boolean): CliRefusal {
  const { name, option } = CLIENTS[program];
  // The home folder is not named: its path holds the name of the user.
  const places = clientPlaces(host, program).map((place) =>
    (place.startsWith(host.home) ? `~${place.slice(host.home.length)}` : place).replace(
      /\\/gu,
      '/',
    ),
  );
  const where =
    places.length === 0
      ? 'Temrax knows no place for it on this system.'
      : `Temrax looks for it in ${places.join(', ')}.`;
  return new CliRefusal(
    'missing_client',
    `Install ${name} with its own installer. ${where}${takesOption ? ` If it is somewhere else, add ${option} <full path>.` : ''}`,
  );
}
