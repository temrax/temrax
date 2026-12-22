// After a delivery the collection starts by itself, and nothing waits for it (REQ-OBS-016). It takes
// the usage from the client's files before a worktree or a session file is deleted.
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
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

/**
 * How a variable reaches the background run. A name without a rule stays behind: some variables make a
 * program load code, such as `NODE_OPTIONS`, or start another one, such as `GIT_SSH_COMMAND`.
 *
 * - `place`: a folder or a file that a program obeys, such as a home. It passes only outside the
 *   project, and as the real path that was checked.
 * - `source`: folders that the observer reads as data only. It checks them itself.
 * - `value`: no place. It passes as it stands.
 */
type Rule = 'place' | 'source' | 'value' | 'path' | 'home pair' | 'bus';
const ruled = (rules: Partial<Record<Rule, readonly string[]>>): ReadonlyMap<string, Rule> =>
  new Map(
    Object.entries(rules).flatMap(([rule, names]) =>
      names.map((name): [string, Rule] => [name, rule as Rule]),
    ),
  );

const INHERITED = ruled({
  place: [
    ...['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'GH_CONFIG_DIR'],
    ...['XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR'],
    ...['TEMP', 'TMP', 'TMPDIR', 'SHELL', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'PROGRAMDATA'],
    ...['PROGRAMFILES', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'],
  ],
  value: [
    ...['COMPUTERNAME', 'NUMBER_OF_PROCESSORS', 'OS', 'PATHEXT', 'PROCESSOR_ARCHITECTURE'],
    ...['SYSTEMDRIVE', 'USERDOMAIN', 'USERNAME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TERM'],
    ...['GH_TOKEN', 'GITHUB_TOKEN', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY'],
    // The socket of the SSH agent starts no program and holds no setting.
    'SSH_AUTH_SOCK',
  ],
  path: ['PATH'],
  // Git on Windows takes both together for the home.
  'home pair': ['HOMEDRIVE', 'HOMEPATH'],
  // The keyring of the GitHub CLI.
  bus: ['DBUS_SESSION_BUS_ADDRESS'],
});
// The observer's own variables, behind its prefix and the namespace. The repository and the store that
// the host names there are missing on purpose: this project keeps its own place, as it does when
// somebody types `temrax observe` in its folder.
const OBSERVED = ruled({
  source: [
    ...['CLAUDE_PROJECTS', 'CODEX_HOMES', 'ANTIGRAVITY_CONVERSATIONS', 'PROJECT_FOLDERS'],
    ...['ROUTER_RESULTS', 'ROUTER_JOB_RECORDS', 'VERIFY_RESULTS', 'VERIFY_EVIDENCE', 'QUEUE_RUNS'],
  ],
  value: ['GITHUB_REPOSITORY', 'RECORD_REPOSITORY', 'MEASUREMENT_LINE'],
});
const OBSERVATION = new RegExp(
  `^${observationVariablePrefix}[A-Z0-9_]+?_(${[...OBSERVED.keys()].join('|')})$`,
  'u',
);
// Another kind of address can name a program to start.
const BUS = /^unix:(?:path|abstract)=[^;]+$/u;

export function inheritanceOf(platform: NodeJS.Platform, variable: string): Rule | undefined {
  // Only Windows takes a name in any case. Elsewhere the proxies are read in both.
  const anyCase = platform === 'win32' || /^[a-z]+_proxy$/u.test(variable);
  const name = anyCase ? variable.toUpperCase() : variable;
  const observed = OBSERVATION.exec(name)?.[1];
  return observed === undefined ? INHERITED.get(name) : OBSERVED.get(observed);
}

/** The real path, also of a folder that is not there yet. `null`: a link that leads nowhere. */
function realPath(path: string): string | null {
  try {
    return realpathSync.native(path);
  } catch {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return null;
    const parent = dirname(path) === path ? null : realPath(dirname(path));
    return parent === null ? null : join(parent, basename(path));
  }
}

/** The names of a folder: its path, and its number on the volume, which no other way to it changes. */
function namesOf(path: string): readonly string[] {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat === undefined || stat.ino === 0n ? [path] : [path, `${stat.dev}:${stat.ino}`];
}

/** The checkout, and the main folder of the project when the checkout is a linked worktree. */
function projectNames(checkout: string): ReadonlySet<string> {
  const folder = realpathSync.native(checkout);
  const link = join(folder, '.git');
  const text = lstatSync(link).isFile() ? readFileSync(link, 'utf8') : '';
  const main = /^gitdir: (.+)[/\\]\.git[/\\]worktrees[/\\][^/\\\n]+$/mu.exec(text)?.[1];
  const folders =
    main === undefined ? [folder] : [folder, realpathSync.native(resolve(folder, main))];
  return new Set(folders.flatMap(namesOf));
}

/** The real path of a place outside the project, `null` for every other one. */
function placeOutside(project: ReadonlySet<string>, path: string): string | null {
  if (!isAbsolute(path)) return null;
  try {
    const real = realPath(resolve(path));
    for (let at = real; at !== null; at = dirname(at)) {
      if (namesOf(at).some((name) => project.has(name))) return null;
      if (dirname(at) === at) return real;
    }
  } catch {
    // What cannot be looked at is not known to lie outside.
  }
  return null;
}

// The search path without any folder of a project, such as the `node_modules/.bin` that `npx` puts
// first. The Git that served the delivery comes first.
function searchPath(path: string, git: string): string {
  const trusted = path.split(delimiter).flatMap((entry) => {
    try {
      const folder = isAbsolute(entry) ? realpathSync.native(entry) : null;
      return folder === null || insideCheckout(folder) ? [] : [folder];
    } catch {
      return [];
    }
  });
  return [dirname(git), ...trusted].join(delimiter);
}

const fullPaths = (list: string) =>
  list
    .split(delimiter)
    .filter((path) => isAbsolute(path))
    .map((path) => resolve(path))
    .join(delimiter);

/** What the collection inherits: no store of another project, and nothing that starts this one. */
function backgroundEnvironment({ platform, environment }: Host, checkout: string, git: string) {
  const project = projectNames(checkout);
  const passes: Record<Rule, (value: string) => string | null> = {
    place: (value) => placeOutside(project, value),
    source: fullPaths,
    value: (value) => value,
    bus: (value) => (BUS.test(value) ? value : null),
    // Both are put together below.
    path: () => null,
    'home pair': () => null,
  };
  const given = new Map<string, string>();
  const inherited: Record<string, string> = {};
  for (const [name, value] of Object.entries(environment)) {
    // Windows has each name once, whatever its case.
    const known = platform === 'win32' ? name.toUpperCase() : name;
    const rule = inheritanceOf(platform, name);
    if (rule === undefined || given.has(known) || !value || value.includes('\0')) continue;
    given.set(known, value);
    const passed = passes[rule](value);
    if (passed) inherited[name] = passed;
  }
  const pair = `${given.get('HOMEDRIVE') ?? ''}${given.get('HOMEPATH') ?? ''}`;
  const home = given.has('HOME') || !existsSync(pair) ? null : placeOutside(project, pair);
  return {
    ...inherited,
    ...(home === null ? {} : { HOME: home }),
    PATH: searchPath(given.get('PATH') ?? '', git),
    // Windows would look for a program in the working folder first.
    NoDefaultCurrentDirectoryInExePath: '1',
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
      backgroundEnvironment(host, checkout, git),
    );
  } catch {
    // The delivery is decided. A collection that does not start changes nothing about it.
  }
}
