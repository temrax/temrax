// Starts the user's browser on one local file. Whatever goes wrong only means that no browser came
// up: the command then names the file instead.
import { execFileSync, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, win32 } from 'node:path';
import { programOnPath } from '@temrax/core/project-files';
import { placesOf, realHome } from '../places.ts';
import { writeStartFile } from './start-file.ts';
import { claimPageFolder, replacePage, writingPage } from './page-file.ts';

type Environment = Readonly<Record<string, string | undefined>>;
type Program = readonly [file: string, argument: readonly string[]];

const desktopProgram = (repository: string, environment: Environment, name: string) =>
  programOnPath([repository], [name], environment.PATH)?.found;

/** What a program of the system answers. It throws where the program is missing or fails. */
type Ask = (program: string, argument: readonly string[]) => string;
const askSystem: Ask = (program, argument) =>
  execFileSync(program, argument, { encoding: 'utf8', timeout: 5000, windowsHide: true }).trim();

/**
 * Whether a Windows program that this process starts has a desktop. Services and a remote shell run in
 * session 0, which has none. `task` names this process or, from WSL, the list of tasks itself.
 */
function hasDesktop(tasklist: string, task: string, ask: Ask): boolean {
  const answer = ask(tasklist, ['/fi', task, '/fo', 'csv', '/nh']);
  const sessions = [...answer.matchAll(/^(?:"[^"]*",){3}"(\d+)"/gmu)].map(([, session]) => session);
  return sessions.length > 0 && !sessions.includes('0');
}

/** The screen of a remote shell is not the one the user looks at. */
const isRemote = (environment: Environment) =>
  Boolean(environment.SSH_CLIENT || environment.SSH_CONNECTION || environment.SSH_TTY);

export function hasContainerDisplay(environment: Environment) {
  return (
    !isRemote(environment) &&
    environment.CODESPACES !== 'true' &&
    Boolean(environment.DISPLAY || environment.WAYLAND_DISPLAY)
  );
}

export function inContainer(): boolean | 'podman' {
  if (process.platform !== 'linux') return false;
  if (existsSync('/run/.containerenv')) return 'podman';
  return existsSync('/.dockerenv');
}

/** A Codespace also looks like a container or a remote shell. Name only the relevant transfer. */
export function remoteFileHint(
  environment: Environment,
  container?: typeof inContainer,
): string | undefined {
  if (environment.CODESPACES === 'true')
    return 'Copy this file from your Codespace to your computer with gh codespace cp.';
  const runtime = container?.();
  if (environment.REMOTE_CONTAINERS || environment.DEVCONTAINER || runtime) {
    const copy = runtime === 'podman' ? 'podman cp' : 'docker cp';
    return 'Copy this file from the container to your computer with ' + copy + '.';
  }
  if (isRemote(environment))
    return 'This is a remote shell. Copy the file to your own computer first, for example with scp.';
  return undefined;
}

/** The program that opens the page, or `null` where no browser of the user can be reached. */
export function browserFor(
  file: string,
  platform: NodeJS.Platform,
  environment: Environment,
  ask: Ask = askSystem,
  repository = process.cwd(),
): Program | null {
  if (isRemote(environment)) return null;
  if (platform === 'win32') {
    const system = environment.SystemRoot ?? environment.SYSTEMROOT;
    if (!system || !win32.isAbsolute(system) || win32.parse(system).root.length < 2) return null;
    const programs = win32.join(system, 'System32');
    return hasDesktop(win32.join(programs, 'tasklist.exe'), `PID eq ${process.pid}`, ask)
      ? [win32.join(system, 'explorer.exe'), [file]]
      : null;
  }
  // Only the session of somebody who is logged in at the screen has this name.
  if (platform === 'darwin')
    return ask('/bin/launchctl', ['managername']) === 'Aqua' ? ['/usr/bin/open', [file]] : null;
  // Windows opens the page of a WSL distribution, unless its interop is switched off. WSL puts the
  // Windows programs on the search path.
  if (environment.WSL_DISTRO_NAME) {
    if (!environment.WSL_INTEROP) return null;
    const tasklist = desktopProgram(repository, environment, 'tasklist.exe');
    const explorer = desktopProgram(repository, environment, 'explorer.exe');
    if (!tasklist || !explorer || !hasDesktop(tasklist, 'IMAGENAME eq tasklist.exe', ask))
      return null;
    const path = windowsPath(file, ask);
    return win32.isAbsolute(path) ? [explorer, [path]] : null;
  }
  if (!environment.DISPLAY && !environment.WAYLAND_DISPLAY) return null;
  const opener = desktopProgram(repository, environment, 'xdg-open');
  return opener ? [opener, [file]] : null;
}

/** The path of a file of this WSL distribution as Windows names it. */
const windowsPath = (file: string, ask: Ask) => ask('/usr/bin/wslpath', ['-w', file]);

/** What the user needs to open the page without the help of this computer. */
export function whereToOpen(
  file: string,
  environment: Environment,
  ask: Ask = askSystem,
  hint = remoteFileHint(environment),
): string {
  const words = `Open this file in your browser: ${file}`;
  if (hint) return words + '\n' + hint;
  if (!environment.WSL_DISTRO_NAME) return words;
  try {
    return `${words}\nA browser in Windows finds it here: ${windowsPath(file, ask)}`;
  } catch {
    return words;
  }
}

/**
 * The page where the browser can read it. A browser that is installed as a snap, as Firefox on Ubuntu,
 * is refused every hidden folder of the home. It gets a copy in the folder that its snap has there.
 */
async function snapPageFolder(
  platform: NodeJS.Platform,
  environment: Environment,
  repository: string,
  ask: Ask,
  home: string,
): Promise<string | null> {
  let program;
  try {
    const mime = desktopProgram(repository, environment, 'xdg-mime');
    if (!mime) return null;
    program = ask(mime, ['query', 'default', 'text/html']);
  } catch {
    return null;
  }
  // Snaps name the entry of a program `<snap>_<program>.desktop`.
  const [, snap] = /^([a-z\d-]+)_[^/]+\.desktop$/u.exec(program) ?? [];
  if (snap === undefined) return null;
  const snaps = join(home, 'snap');
  const folder = join(snaps, snap, 'common', 'temrax');
  await claimPageFolder(snaps, folder, platform, environment);
  return folder;
}

/** Keep the private copy in sync without opening another tab. */
export async function updateBrowserCopy(
  file: string,
  platform: NodeJS.Platform,
  environment: Environment,
  repository: string,
): Promise<void> {
  if (platform !== 'linux' || environment.WSL_DISTRO_NAME || isRemote(environment)) return;
  if (!environment.DISPLAY && !environment.WAYLAND_DISPLAY) return;
  const folder = await snapPageFolder(platform, environment, repository, askSystem, homedir());
  if (folder)
    await writingPage(folder, () =>
      replacePage(folder, basename(file), readFileSync(file), platform),
    );
}

/** An opener that ends with an error at once found no browser. One that still runs is the browser. */
const OPENER_MS = 3000;

export async function showPage(
  file: string,
  platform: NodeJS.Platform,
  environment: Environment,
  repository: string,
  ask: Ask = askSystem,
  start: (name: string, words: readonly string[], options: SpawnOptions) => ChildProcess = spawn,
): Promise<boolean> {
  try {
    // Explorer returns 1 even for a missing file. Check the page before asking the desktop.
    if (!statSync(file).isFile()) return false;
    const program = browserFor(file, platform, environment, ask, repository);
    if (program === null) return false;
    const [name, args] = program;
    const folder =
      basename(name) === 'xdg-open'
        ? await snapPageFolder(platform, environment, repository, ask, homedir())
        : null;
    const words = folder
      ? [
          await writingPage(folder, () =>
            replacePage(folder, basename(file), readFileSync(file), platform),
          ),
        ]
      : args;
    return await openBrowser(name, words, start);
  } catch {
    return false;
  }
}

/** Check desktop availability before binding. A WSL address may refer to a different host. */
export function liveBrowser(
  platform: NodeJS.Platform,
  environment: Environment,
  repository: string,
  ask: Ask = askSystem,
  start: Parameters<typeof openBrowser>[2] = spawn,
  home = homedir(),
): ((address: string, consumed: AbortSignal) => Promise<boolean>) | null {
  if (environment.WSL_DISTRO_NAME) return null;
  try {
    const program = browserFor('', platform, environment, ask, repository);
    if (!program) return null;
    const [name] = program;
    return async (address, consumed) => {
      const { root, state } = placesOf(realHome(home));
      const folder = join(state, 'ui');
      await claimPageFolder(root, folder, platform, environment);
      const snap =
        basename(name) === 'xdg-open'
          ? await snapPageFolder(platform, environment, repository, ask, home)
          : null;
      const opened = writeStartFile(folder, address, consumed, snap);
      return openBrowser(name, [opened], start);
    };
  } catch {
    return null;
  }
}

async function openBrowser(
  name: string,
  words: readonly string[],
  start: (name: string, words: readonly string[], options: SpawnOptions) => ChildProcess,
): Promise<boolean> {
  const explorer = win32.basename(name) === 'explorer.exe';
  try {
    return await new Promise((resolve) => {
      // Not hidden: a browser that is not running yet would start hidden as well.
      const child = start(name, words, { detached: true, stdio: 'ignore' });
      const timer = setTimeout(() => resolve(true), OPENER_MS);
      const end = (shown: boolean) => {
        clearTimeout(timer);
        resolve(shown);
      };
      child.once('error', () => end(false));
      child.once('exit', (code) => end(code === 0 || (explorer && code === 1)));
      child.unref();
    });
  } catch {
    return false;
  }
}
