// Where a name of the SSH settings leads, as in `git@github-work:owner/name.git`. SSH itself says so.
// The question is the one that the push of a branch puts: the same environment, SSH command, account,
// name and port. Where the user's own Git could take another SSH, no name is recognised. Nothing
// connects anywhere.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { GitRepository } from './git.ts';
import { parseGithubOrigin } from './github-origin.ts';

// An address over SSH. Only Git's own account is one that GitHub knows. Without it a single letter
// before the colon stays a Windows drive.
const OVER_SSH =
  /^(?:ssh:\/\/(git@)?([A-Za-z0-9][\w.-]*)(?::(\d{1,5}))?\/|(git@)?((?<=git@)[A-Za-z0-9][\w.-]*|[A-Za-z0-9][\w.-]+):(?!\/))([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u;

const SSH_NAME = /^[A-Za-z0-9][\w.-]*$/u;

// OpenSSH itself: `ssh`, or the full path of a program of this name, without an option.
const PLAIN_SSH =
  /^(?:(?:[A-Za-z]:)?\/[^\s"'$`\\;&|<>()*?#!]*\/)?ssh(?:\.exe)?$|^"(?:[A-Za-z]:)?\/[^"$`\\]*\/ssh(?:\.exe)?"$/iu;

/** The environment of the push of a branch: the user's, without what would point Git elsewhere. */
export function pushEnvironment(): NodeJS.ProcessEnv {
  const own = Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key));
  return {
    ...Object.fromEntries(own),
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
  };
}

/** The given folder and every folder above it, below home, that has a `.git` of its own. */
function checkoutFolders(repository: string): string[] {
  const folders = [resolve(repository)];
  const home = homedir();
  for (let folder = folders[0]!; dirname(folder) !== folder && relative(home, folder) !== '';) {
    if (existsSync(join(folder, '.git'))) folders.push(folder);
    folder = dirname(folder);
  }
  return folders;
}

/** A folder as written and as it is behind its links. */
function bothPaths(folder: string): string[] {
  try {
    return [resolve(folder), realpathSync.native(folder)];
  } catch {
    return [resolve(folder)];
  }
}

/**
 * An environment without the checkout in PATH, so a question asked in it starts no program of it.
 * `npm exec` puts the `node_modules/.bin` of every level first, so the whole checkout is left out.
 * `held` says that a push in the full environment would find an `ssh` in a folder left out here.
 */
function withoutCheckout(repository: string, full: NodeJS.ProcessEnv) {
  const env = { ...full };
  const folders = checkoutFolders(repository);
  const roots = folders.flatMap(bothPaths);
  const isOutside = (folder: string) =>
    isAbsolute(folder) &&
    bothPaths(folder).every((path) =>
      roots.every((root) => {
        const below = relative(root, path);
        return below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below);
      }),
    );
  let held = false;
  for (const key of Object.keys(env).filter((name) => name.toUpperCase() === 'PATH')) {
    const path = env[key]?.split(delimiter) ?? [];
    held ||= path
      .filter((folder) => !isOutside(folder))
      .some((folder) =>
        folders.some((from) =>
          ['ssh', 'ssh.exe'].some((name) => existsSync(resolve(from, folder, name))),
        ),
      );
    env[key] = path.filter(isOutside).join(delimiter);
  }
  return { env, held };
}

/** The SSH command that Git's settings name in this environment, with their scope; `''` for none. */
function setting({ git, repository }: GitRepository, env: NodeJS.ProcessEnv): string {
  try {
    return execFileSync(
      git,
      ['-C', repository, 'config', '--show-scope', '--get', 'core.sshCommand'],
      { env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
    ).replace(/\r?\n$/u, '');
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return '';
    throw error;
  }
}

/**
 * The SSH command that both the push of a branch and the user's own Git take here, with the
 * environment to ask it in; null where they could differ, or where it is more than OpenSSH.
 */
function sharedSsh(target: GitRepository) {
  // The push takes neither of these two, the user's own Git takes both.
  if (process.env.GIT_SSH_COMMAND !== undefined || process.env.GIT_SSH !== undefined) return null;
  const { env, held } = withoutCheckout(target.repository, pushEnvironment());
  const pushed = setting(target, env);
  // Settings that the user gives Git through variables count for the user's own calls only.
  const given = Object.entries(process.env).filter(([key]) => /^GIT_CONFIG/iu.test(key));
  if (setting(target, { ...env, ...Object.fromEntries(given) }) !== pushed) return null;
  if (!pushed) return held ? null : { command: 'ssh', env };
  const [, scope, command] = /^([a-z]+)\t(.*)$/u.exec(pushed) ?? [];
  // The settings of the checkout itself never name a program.
  if ((scope !== 'global' && scope !== 'system') || !PLAIN_SSH.test(command ?? '')) return null;
  return held && /^ssh(?:\.exe)?$/iu.test(command!) ? null : { command: command!, env };
}

/** The account and the port of an address, as far as it names them. */
export interface SshAddress {
  readonly user?: string | undefined;
  readonly port?: string | undefined;
}

/** Whether this SSH command names GitHub for `host`. Without a clear answer it does not. */
export function sshCommandLeadsToGithub(
  target: GitRepository,
  command: string,
  environment: NodeJS.ProcessEnv,
  host: string,
  { user, port }: SshAddress,
): boolean {
  if (![host, user ?? 'git'].every((name) => SSH_NAME.test(name))) return false;
  if (port !== undefined && !/^\d{1,5}$/u.test(port)) return false;
  // PuTTY's programs cannot answer, and TortoisePlink would open a window to say so.
  if (/plink/iu.test(command)) return false;
  try {
    // An alias of Git with "!" runs in the shell and with the PATH of Git, as SSH does for a push.
    const alias = `alias.temrax-ssh=!${command} -G`;
    const address = [...(port ? ['-p', port] : []), user ? `${user}@${host}` : host];
    const answer = execFileSync(
      target.git,
      // The command of a push, so that a rule of the SSH settings for it answers the same.
      ['-c', alias, 'temrax-ssh', ...address, 'git-receive-pack'],
      {
        cwd: homedir(),
        env: withoutCheckout(target.repository, environment).env,
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 10_000,
      },
    );
    return /^hostname (?:ssh\.)?github\.com\.?\r?$/imu.test(answer);
  } catch {
    return false;
  }
}

/** Whether the push of a branch reaches GitHub under this name, and the user's own Git with it. */
export function sshLeadsToGithub(
  target: GitRepository,
  host: string,
  address: SshAddress = {},
): boolean {
  try {
    const ssh = sharedSsh(target);
    return ssh !== null && sshCommandLeadsToGithub(target, ssh.command, ssh.env, host, address);
  } catch {
    return false;
  }
}

/**
 * The host and repository that an origin names. A name of the SSH settings that leads to GitHub is
 * one of github.com; every other address keeps what its own text says.
 */
export function readGithubOrigin(target: GitRepository, url: string) {
  const written = parseGithubOrigin(url);
  if (written?.host === 'github.com') return written;
  const [, urlUser, urlHost, port, shortUser, shortHost, name] = OVER_SSH.exec(url) ?? [];
  if (!name || ['.', '..'].includes(name.split('/')[1]!)) return written;
  const user = (urlUser ?? shortUser)?.slice(0, -1);
  return sshLeadsToGithub(target, urlHost ?? shortHost!, { user, port })
    ? { host: 'github.com', name }
    : written;
}
