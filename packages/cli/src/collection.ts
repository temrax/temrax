// After a delivery the collection starts by itself, and nothing waits for it (REQ-OBS-016). It takes
// the usage from the client's files before a worktree or a session file is deleted.
import { existsSync, realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { Host } from './host.ts';

/** Where Windows itself stands. No variable is asked for it. */
export const WINDOWS = 'C:\\Windows';

export interface Delivered {
  readonly checkout: string;
  /** `owner/name`, the pull request and the programs that served this delivery. */
  readonly name: string;
  readonly pullRequest: number;
  readonly git: string;
  readonly gh: string;
}

// All that is taken over: the sign-in of the GitHub CLI, when a variable holds it, and the way to the
// network. None of them names a program, a folder or a configuration.
const TAKEN = /^(?:GH_TOKEN|GITHUB_TOKEN|(?:HTTPS?|ALL|NO)_PROXY)$/iu;

/**
 * The environment of the background run is made here and not inherited, because there is no end of the
 * variables that make a program load code or read a configuration, and nobody watches this run. It is
 * no wall against the user's own shell, from which the delivery itself takes its environment.
 * What a program needs comes from the operating system. Windows itself puts back some of what is
 * missing, and Node hands `NODE_V8_COVERAGE` to every child, so those stand here as well.
 *
 * `null`: the run cannot start from here. The home of this delivery is not the one of the user's
 * account, so its marks and records would not be found there, or Windows is not at its usual place.
 */
export function backgroundEnvironment(
  { platform, environment, home }: Pick<Host, 'platform' | 'environment' | 'home'>,
  git: string,
): Readonly<Record<string, string>> | null {
  const { homedir: account, uid } = userInfo();
  if (realpathSync.native(home) !== realpathSync.native(account)) return null;
  const taken = Object.fromEntries(
    Object.entries(environment).filter(([name]) => TAKEN.test(name)),
  );
  const common = { ...taken, HOME: account, LC_ALL: 'C', NODE_V8_COVERAGE: '' } as Record<
    string,
    string
  >;
  if (platform === 'win32') {
    const system = join(WINDOWS, 'System32');
    if (!existsSync(system)) return null;
    const [local, roaming] = ['Local', 'Roaming'].map((name) => join(account, 'AppData', name));
    const temporary = join(local!, 'Temp');
    return {
      ...common,
      ...{ USERPROFILE: account, HOMEDRIVE: '', HOMEPATH: '' },
      ...{ LOCALAPPDATA: local!, APPDATA: roaming!, TEMP: temporary, TMP: temporary },
      ...{ SystemRoot: WINDOWS, windir: WINDOWS, SystemDrive: WINDOWS.slice(0, 2) },
      // Windows would look for a program in the working folder first.
      ...{ PATHEXT: '.COM;.EXE', NoDefaultCurrentDirectoryInExePath: '1' },
      PATH: [dirname(git), system, WINDOWS].join(delimiter),
      GH_CONFIG_DIR: join(roaming!, 'GitHub CLI'),
    };
  }
  // The keyring of the GitHub CLI on Linux.
  const bus = `/run/user/${uid}/bus`;
  return {
    ...common,
    ...(existsSync(bus) ? { DBUS_SESSION_BUS_ADDRESS: `unix:path=${bus}` } : {}),
    TMPDIR: '/tmp',
    PATH: [dirname(git), '/usr/bin', '/bin'].join(delimiter),
    GH_CONFIG_DIR: join(account, '.config', 'gh'),
  };
}

/**
 * Starts `temrax observe` for a checkout in the background. It fetches the landing and asks GitHub
 * for the times of this one pull request. It never throws.
 */
export function startCollection(host: Host, delivered: Delivered): void {
  try {
    const { checkout, name, pullRequest, git, gh } = delivered;
    const github = ['--github-repository', name, '--github-pull-request', String(pullRequest)];
    const environment = backgroundEnvironment(host, git);
    if (environment === null) return;
    host.background?.(
      ['observe', '--repository', checkout, '--fetch', ...github, '--git', git, '--gh', gh],
      environment,
    );
  } catch {
    // The delivery is decided. A collection that does not start changes nothing about it.
  }
}
