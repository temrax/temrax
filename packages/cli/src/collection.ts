// After a delivery the collection starts by itself, and nothing waits for it (REQ-OBS-016). It takes
// the usage from the client's files before a worktree or a session file is deleted.
import { realpathSync } from 'node:fs';
import { userInfo } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { observationVariablePrefix } from '@temrax/core/observation';
import type { Host } from './host.ts';
import { insideCheckout } from './observe-root.ts';

export interface Delivered {
  readonly checkout: string;
  /** `owner/name`, the pull request and the programs that served this delivery. */
  readonly name: string;
  readonly pullRequest: number;
  readonly git: string;
  readonly gh: string;
}

/** The real path of a folder or file that is there and in no checkout, else `null`. */
function outside(path: string | undefined): string | null {
  if (!path || !isAbsolute(path)) return null;
  try {
    const real = realpathSync.native(path);
    return insideCheckout(real) ? null : real;
  } catch {
    return null;
  }
}

const same = (path: string | undefined, known: string) => {
  try {
    return !!path && realpathSync.native(path) === realpathSync.native(known);
  } catch {
    return false;
  }
};

// Sign-in and proxies of the user, and what the observer reads by the namespace of a project. They name
// no program and no configuration. The repository and the store that the host names there are missing on
// purpose: this project keeps its own place, as it does when somebody types `temrax observe` in it.
const SIGN_IN = /^(?:GH_TOKEN|GITHUB_TOKEN|(?:HTTPS?|ALL|NO)_PROXY)$/iu;
const OBSERVED = new RegExp(
  `^${observationVariablePrefix}[A-Z0-9_]+_(?:${[
    ...['CLAUDE_PROJECTS', 'CODEX_HOMES', 'ANTIGRAVITY_CONVERSATIONS', 'PROJECT_FOLDERS'],
    ...['ROUTER_RESULTS', 'ROUTER_JOB_RECORDS', 'VERIFY_RESULTS', 'VERIFY_EVIDENCE', 'QUEUE_RUNS'],
    ...['GITHUB_REPOSITORY', 'RECORD_REPOSITORY', 'MEASUREMENT_LINE'],
  ].join('|')})$`,
  'iu',
);
// The keyring of the GitHub CLI. Another kind of address can name a program to start.
const BUS = /^unix:(?:path|abstract)=[^;]+$/u;

/**
 * The environment of the background run is made here and not inherited. A shell of the project can set
 * any variable, and there is no end of those that make a program load code or read a configuration.
 * What a program needs comes from the operating system. Windows itself puts back some of what is
 * missing, so those stand here as well.
 */
export function backgroundEnvironment(
  { platform, environment, home }: Pick<Host, 'platform' | 'environment' | 'home'>,
  git: string,
): Readonly<Record<string, string>> {
  const windows = platform === 'win32';
  const given = (name: string) =>
    windows
      ? Object.entries(environment).find(([known]) => known.toUpperCase() === name)?.[1]
      : environment[name];
  const account = userInfo().homedir;
  // The home holds what this delivery wrote. No program finds a configuration through it.
  const own = same(home, account) ? account : (outside(home) ?? account);

  // The one folder that the GitHub CLI reads, found as it finds it itself.
  const settings = windows
    ? join(account, 'AppData', 'Roaming', 'GitHub CLI')
    : join(account, '.config', 'gh');
  const [xdg, roaming] = [given('XDG_CONFIG_HOME'), windows ? given('APPDATA') : undefined];
  const named =
    given('GH_CONFIG_DIR') ||
    (xdg ? join(xdg, 'gh') : roaming ? join(roaming, 'GitHub CLI') : join(home, '.config', 'gh'));
  const signIn = same(named, settings) ? settings : (outside(named) ?? settings);

  const certificates = ['SSL_CERT_FILE', 'SSL_CERT_DIR'].flatMap((name) => {
    const places = (given(name) ?? '').split(delimiter).map(outside);
    return places.includes(null) ? [] : [[name, places.join(delimiter)]];
  });
  const passed = Object.entries(environment).filter(
    ([name, value]) =>
      SIGN_IN.test(name) ||
      OBSERVED.test(name) ||
      (name === 'DBUS_SESSION_BUS_ADDRESS' && BUS.test(value ?? '')),
  );
  const system = dirname(
    outside(join(given('SYSTEMROOT') || 'C:\\Windows', 'System32')) ?? 'C:\\Windows\\System32',
  );
  const temporary = windows ? join(account, 'AppData', 'Local', 'Temp') : '/tmp';
  const places = windows
    ? {
        ...{ USERPROFILE: own, HOMEDRIVE: '', HOMEPATH: '', TEMP: temporary, TMP: temporary },
        LOCALAPPDATA: join(account, 'AppData', 'Local'),
        ...{ SystemRoot: system, windir: system, SystemDrive: system.slice(0, 2) },
        // Windows would look for a program in the working folder first.
        ...{ PATHEXT: '.COM;.EXE', NoDefaultCurrentDirectoryInExePath: '1' },
        PATH: [dirname(git), join(system, 'System32'), system].join(delimiter),
      }
    : { TMPDIR: temporary, PATH: [dirname(git), '/usr/bin', '/bin'].join(delimiter) };
  return {
    ...Object.fromEntries(passed),
    ...Object.fromEntries(certificates),
    ...{ ...places, HOME: own, GH_CONFIG_DIR: signIn, LC_ALL: 'C' },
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
    host.background?.(
      ['observe', '--repository', checkout, '--fetch', ...github, '--git', git, '--gh', gh],
      backgroundEnvironment(host, git),
    );
  } catch {
    // The delivery is decided. A collection that does not start changes nothing about it.
  }
}
