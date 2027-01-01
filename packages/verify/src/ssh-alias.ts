// Where a name of the SSH settings leads, as in `git@github-work:owner/name.git`. SSH itself says so,
// asked through the SSH command that Git takes for this checkout. Nothing connects anywhere.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { GitRepository } from './git.ts';
import { parseGithubOrigin } from './github-origin.ts';

// An address over SSH. Only Git's own account is one that GitHub knows. Without it a single letter
// before the colon stays a Windows drive.
const OVER_SSH =
  /^(?:ssh:\/\/(git@)?([A-Za-z0-9][\w.-]*)(?::\d{1,5})?\/|(git@)?((?<=git@)[A-Za-z0-9][\w.-]*|[A-Za-z0-9][\w.-]+):(?!\/))([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u;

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

/** The user's environment, without what would point Git at another repository. */
function userEnvironment(repository: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  );
  // No program of the checkout is found over PATH. `npm exec` puts the `node_modules/.bin` of every
  // level first, so a call from a subfolder leaves out the whole checkout as well.
  const roots = checkoutFolders(repository).flatMap(bothPaths);
  const isOutside = (folder: string) =>
    isAbsolute(folder) &&
    bothPaths(folder).every((path) =>
      roots.every((root) => {
        const below = relative(root, path);
        return below === '..' || below.startsWith(`..${sep}`) || isAbsolute(below);
      }),
    );
  for (const key of Object.keys(env))
    if (key.toUpperCase() === 'PATH')
      env[key] = env[key]?.split(delimiter).filter(isOutside).join(delimiter);
  return env;
}

/** The SSH command that Git takes here. The settings of the checkout itself never name a program. */
function sshCommand({ git, repository }: GitRepository, env: NodeJS.ProcessEnv): string {
  if (process.env.GIT_SSH_COMMAND) return process.env.GIT_SSH_COMMAND;
  // With `-C` an `includeIf` for the folder of this project counts, as it does for a push.
  for (const scope of ['--global', '--system']) {
    try {
      const found = execFileSync(
        git,
        ['-C', repository, 'config', '--includes', scope, '--get', 'core.sshCommand'],
        { env, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      if (found) return found;
    } catch {
      /* Not set in this scope. */
    }
  }
  const program = process.env.GIT_SSH;
  return program ? `'${program.replaceAll("'", "'\\''")}'` : 'ssh';
}

/** Whether SSH says that `host` leads to GitHub. Without a clear answer it does not. */
export function sshLeadsToGithub(target: GitRepository, host: string, isGit: boolean): boolean {
  if (!/^[A-Za-z0-9][\w.-]*$/u.test(host)) return false;
  try {
    const env = userEnvironment(target.repository);
    const command = sshCommand(target, env);
    // PuTTY's programs cannot answer, and TortoisePlink would open a window to say so.
    if (/plink/iu.test(command)) return false;
    // An alias of Git with "!" runs in the shell and with the PATH of Git, as SSH does for a push.
    const alias = `alias.temrax-ssh=!${command} -G`;
    const answer = execFileSync(
      target.git,
      ['-c', alias, 'temrax-ssh', `${isGit ? 'git@' : ''}${host}`],
      {
        cwd: homedir(),
        env,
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

/**
 * The host and repository that an origin names. A name of the SSH settings that leads to GitHub is
 * one of github.com; every other address keeps what its own text says.
 */
export function readGithubOrigin(target: GitRepository, url: string) {
  const written = parseGithubOrigin(url);
  if (written?.host === 'github.com') return written;
  const [, urlUser, urlHost, shortUser, shortHost, name] = OVER_SSH.exec(url) ?? [];
  if (!name || ['.', '..'].includes(name.split('/')[1]!)) return written;
  return sshLeadsToGithub(target, urlHost ?? shortHost!, Boolean(urlUser ?? shortUser))
    ? { host: 'github.com', name }
    : written;
}
