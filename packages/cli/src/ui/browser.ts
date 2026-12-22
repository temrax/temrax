// Starts the user's browser on one local file. Whatever goes wrong only means that no browser came
// up: the command then names the file instead.
import { execFileSync, spawn } from 'node:child_process';
import { win32 } from 'node:path';
import { pathToFileURL } from 'node:url';

type Environment = Readonly<Record<string, string | undefined>>;
type Program = readonly [file: string, argument: readonly string[]];

/** The program that opens the page, or `null` where no browser of the user can be reached. */
export function browserFor(
  file: string,
  platform: NodeJS.Platform,
  environment: Environment,
  windowsPath: (file: string) => string = (path) =>
    execFileSync('/usr/bin/wslpath', ['-w', path], { encoding: 'utf8', timeout: 5000 }).trim(),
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
    return system ? [win32.join(system, 'System32', 'rundll32.exe'), onWindows(file)] : null;
  }
  if (platform === 'darwin') return ['/usr/bin/open', [file]];
  // Windows opens the page of a WSL distribution, unless its interop is switched off. WSL puts the
  // Windows programs on the search path.
  if (environment.WSL_DISTRO_NAME)
    return environment.WSL_INTEROP ? ['rundll32.exe', onWindows(windowsPath(file))] : null;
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
      const child = spawn(...program, { detached: true, stdio: 'ignore', windowsHide: true });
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
