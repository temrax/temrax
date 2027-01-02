import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from '@temrax/core';
import { CliRefusal } from './outcome.ts';

export type CondaOwnership = boolean | 'timeout' | 'unavailable';

const ownerCheck = fileURLToPath(new URL('./conda-owner.js', import.meta.url));

function currentUserSid(SystemRoot: string): string | 'timeout' | 'unavailable' {
  return once(
    'lasting',
    ['conda-user-sid', SystemRoot],
    () => {
      try {
        const answer = execFileSync(
          join(SystemRoot, 'System32', 'whoami.exe'),
          ['/user', '/fo', 'csv', '/nh'],
          {
            cwd: SystemRoot,
            env: { SystemRoot },
            encoding: 'utf8',
            windowsHide: true,
            timeout: 15_000,
            stdio: ['ignore', 'pipe', 'ignore'],
          },
        );
        return /"(S-1-[0-9-]+)"\s*$/iu.exec(answer)?.[1] ?? 'unavailable';
      } catch (error) {
        return error instanceof Error && 'code' in error && error.code === 'ETIMEDOUT'
          ? 'timeout'
          : 'unavailable';
      }
    },
    (sid) => typeof sid === 'string' && sid !== 'timeout' && sid !== 'unavailable',
  );
}

// Node reports uid 0 for every Windows folder. Compare SIDs without interpolating the path
// in the script or starting a program from the environment being checked.
export function ownsCondaFolder(folder: string): CondaOwnership {
  if (process.platform !== 'win32') return statSync(folder).uid === process.getuid?.();
  const path = realpathSync.native(folder);
  const { dev, ino, ctimeNs } = statSync(path, { bigint: true });
  // Share only this folder's owner answer. Interpreter and package checks still run per command.
  return once(
    'lasting',
    ['conda-owner', path, String(dev), String(ino), String(ctimeNs)],
    () => {
      const quick = quickWindowsOwner(path);
      if (typeof quick === 'boolean') return quick;
      // Fall back once to PowerShell when cscript/whoami is blocked, missing, unreadable or slow.
      return powershellWindowsOwner(path);
    },
    () => true,
  );
}

function parseOwnerReply(output: string): CondaOwnership {
  const answer = output.trim();
  if (answer === 'True') return true;
  if (answer === 'False') return false;
  return 'unavailable';
}

function quickWindowsOwner(folder: string): CondaOwnership {
  const SystemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
  const userSid = currentUserSid(SystemRoot);
  if (userSid === 'timeout' || userSid === 'unavailable') return userSid;
  try {
    return parseOwnerReply(
      execFileSync(
        join(SystemRoot, 'System32', 'cscript.exe'),
        ['//nologo', '//E:JScript', ownerCheck],
        {
          cwd: SystemRoot,
          env: { SystemRoot, Folder: folder, UserSid: userSid },
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15_000,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      ),
    );
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ETIMEDOUT'
      ? 'timeout'
      : 'unavailable';
  }
}

function powershellWindowsOwner(folder: string): CondaOwnership {
  const SystemRoot = process.env['SystemRoot'] ?? 'C:\\Windows';
  const shell = join(SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const query =
    '[IO.Directory]::GetAccessControl($env:Folder).GetOwner([Security.Principal.SecurityIdentifier])' +
    '.Equals([Security.Principal.WindowsIdentity]::GetCurrent().User)';
  try {
    return parseOwnerReply(
      execFileSync(shell, ['-NoProfile', '-NonInteractive', '-Command', query], {
        cwd: SystemRoot,
        env: { SystemRoot, Folder: folder },
        encoding: 'utf8',
        windowsHide: true,
        timeout: 15_000,
        stdio: ['ignore', 'pipe', 'ignore'],
      }),
    );
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ETIMEDOUT'
      ? 'timeout'
      : 'unavailable';
  }
}

const versionedPython = /^python3\.\d+t?$/u;

export function condaProgram(prefix: string, platform: string, tool: 'python' | 'python3') {
  const names = [tool, tool === 'python' ? 'python3' : 'python'];
  const candidates =
    platform === 'win32'
      ? names.flatMap((name) => [
          join(prefix, name + '.exe'),
          join(prefix, 'Scripts', name + '.exe'),
        ])
      : names.map((name) => join(prefix, 'bin', name));
  const program = candidates.find((file) => lstatSync(file, { throwIfNoEntry: false }));
  if (!program) return null;
  const real = realpathSync.native(program);
  const expected = join(realpathSync.native(prefix), relative(prefix, dirname(program)));
  if (relative(expected, dirname(real)) !== '') return null;
  // Miniforge uses bin/python -> python3.X without a PEP 405 configuration.
  return { program, versionLink: platform !== 'win32' && versionedPython.test(basename(real)) };
}

// Setup and doctor must not run Python. Check the module used by python -m pytest in the
// selected prefix, never a pytest launcher on PATH or a user installation.
function condaLibrary(prefix: string, executable: string, platform: string): string | undefined {
  if (platform === 'win32') return join(prefix, 'Lib');
  const lib = join(prefix, 'lib');
  const binary = basename(realpathSync.native(executable));
  if (versionedPython.test(binary)) return join(lib, binary);
  const versions = readdirSync(lib).filter((name) => versionedPython.test(name));
  return versions.length === 1 ? join(lib, versions[0]!) : undefined;
}

export function requireCondaPytest(prefix: string, executable: string, platform: string): void {
  try {
    const lib = condaLibrary(realpathSync.native(prefix), executable, platform);
    if (lib) {
      const entry = join(lib, 'site-packages', 'pytest', '__main__.py');
      if (lstatSync(entry).isFile() && relative(entry, realpathSync.native(entry)) === '') return;
    }
  } catch {
    // Missing or unreadable package.
  }
  throw new CliRefusal(
    'missing_pytest',
    'Temrax could not find pytest in the active Conda environment. Run "conda install pytest" there or activate a Conda environment with pytest.',
  );
}
