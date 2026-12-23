// Starts the user's browser on one local file. Whatever goes wrong only means that no browser came
// up: the command then names the file instead.
import { execFileSync, spawn } from 'node:child_process';
import { win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

type Environment = Readonly<Record<string, string | undefined>>;
type Program = readonly [file: string, argument: readonly string[]];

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

/** The program that opens the page, or `null` where no browser of the user can be reached. */
export function browserFor(
  file: string,
  platform: NodeJS.Platform,
  environment: Environment,
  ask: Ask = askSystem,
): Program | null {
  // The screen of a remote shell is not the one the user looks at.
  if (environment.SSH_CONNECTION || environment.SSH_TTY) return null;
  // An address holds no space and no quote, so Windows cannot split it.
  const onWindows = (path: string) => [
    'url.dll,FileProtocolHandler',
    pathToFileURL(path, { windows: true }).href,
  ];
  if (platform === 'win32') {
    const system = environment.SystemRoot ?? environment.SYSTEMROOT;
    if (!system) return null;
    const programs = win32.join(system, 'System32');
    return hasDesktop(win32.join(programs, 'tasklist.exe'), `PID eq ${process.pid}`, ask)
      ? [win32.join(programs, 'rundll32.exe'), onWindows(file)]
      : null;
  }
  // Only the session of somebody who is logged in at the screen has this name.
  if (platform === 'darwin')
    return ask('/bin/launchctl', ['managername']) === 'Aqua' ? ['/usr/bin/open', [file]] : null;
  // Windows opens the page of a WSL distribution, unless its interop is switched off. WSL puts the
  // Windows programs on the search path.
  if (environment.WSL_DISTRO_NAME)
    return environment.WSL_INTEROP && hasDesktop('tasklist.exe', 'IMAGENAME eq tasklist.exe', ask)
      ? ['rundll32.exe', onWindows(ask('/usr/bin/wslpath', ['-w', file]))]
      : null;
  return environment.DISPLAY || environment.WAYLAND_DISPLAY ? ['xdg-open', [file]] : null;
}

/** An opener that ends with an error at once found no browser. One that still runs is the browser. */
const OPENER_MS = 3000;

export async function showPage(
  file: string,
  platform: NodeJS.Platform,
  environment: Environment,
): Promise<boolean> {
  try {
    const program = browserFor(file, platform, environment);
    if (program === null) return false;
    return await new Promise((resolve) => {
      // Not hidden: a browser that is not running yet would start hidden as well.
      const child = spawn(...program, { detached: true, stdio: 'ignore' });
      const timer = setTimeout(() => resolve(true), OPENER_MS);
      const end = (shown: boolean) => {
        clearTimeout(timer);
        resolve(shown);
      };
      child.once('error', () => end(false));
      child.once('exit', (code) => end(code === 0));
      child.unref();
    });
  } catch {
    return false;
  }
}
