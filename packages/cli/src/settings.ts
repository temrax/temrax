import { accountGitPlaces, usualGitPlaces } from '@temrax/vcs-local';
import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import type { Host } from './host.ts';
import { choice, hostPath } from './options.ts';
import type { OptionSpec, ParsedOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { LAUNCHERS } from './providers.ts';
import type { ClientSettings } from './providers.ts';

// The options every command that starts a client shares.
export const CLIENT_OPTIONS: OptionSpec = {
  '--git': 'value',
  '--claude': 'value',
  '--agy': 'value',
  '--codex': 'value',
  '--codex-home': 'value',
  '--launcher': 'value',
  '--wsl-executable': 'value',
  '--wsl-distribution': 'value',
  '--wsl-node': 'value',
  '--wsl-bridge': 'value',
  '--wsl-slot': 'value',
  '--wsl-codex-home': 'value',
};

export const WSL_OPTIONS = [
  '--wsl-distribution',
  '--wsl-node',
  '--wsl-bridge',
  '--wsl-slot',
] as const;
const DISTRIBUTION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export { hostPath };

function linuxPath(value: string, name: string): string {
  if (value.includes('\0') || !posix.isAbsolute(value))
    throw new CliRefusal('invalid_option', `option ${name} needs an absolute Linux path`);
  return value;
}

/**
 * What a person reads when Git is not where Temrax looks. It holds for every command: some take
 * `--git`, and `init` and `deliver` take no place for Git at all.
 */
export function gitNotFound(platform: NodeJS.Platform): string {
  const account = platform === 'win32' ? ', or Git for Windows or Scoop in your account' : '';
  return `Git is not at its usual place (${usualGitPlaces(platform).join(', ')}${account}), and Temrax does not look for it on the search path. Install Git there, or name yours with --git <path> where the command takes that option: temrax init and temrax deliver do not.`;
}

/**
 * Every place Temrax looks for Git, in order: the usual ones, then on Windows the two in the
 * account, where Git lands without administrator rights. `account` is the account folder.
 */
export function gitPlaces(
  platform: NodeJS.Platform,
  account?: () => string | undefined,
): readonly string[] {
  return [...usualGitPlaces(platform), ...accountGitPlaces(platform, account)];
}

// The Git executable: the option as given, else the first of its places that exists. Git is never
// looked up on the search path, which a candidate could steer, and no place is derived from the
// environment. `exists` is the file check and `account` the account folder; tests replace them.
export function gitExecutable(
  host: Pick<Host, 'platform'>,
  options: ParsedOptions,
  exists: (path: string) => boolean = existsSync,
  account?: () => string | undefined,
): string {
  const given = options.value('--git');
  if (given !== undefined) return hostPath(host, given, '--git');
  const found = gitPlaces(host.platform, account).find((place) => exists(place));
  if (found === undefined) throw new CliRefusal('missing_option', gitNotFound(host.platform));
  return found;
}

// The settings of the `wsl` launcher, all or none; null when none is given.
export function wslSettings(
  host: Pick<Host, 'platform' | 'environment'>,
  options: ParsedOptions,
): ClientSettings['wsl'] | null {
  const given = WSL_OPTIONS.filter((name) => options.value(name) !== undefined);
  if (given.length === 0) return null;
  if (host.platform !== 'win32')
    throw new CliRefusal('invalid_option', 'the wsl launcher runs on a Windows host only');
  const missing = WSL_OPTIONS.filter((name) => options.value(name) === undefined);
  if (missing.length > 0)
    throw new CliRefusal('missing_option', `the wsl launcher also needs ${missing.join(', ')}`);
  const distribution = options.value('--wsl-distribution')!;
  if (!DISTRIBUTION.test(distribution))
    throw new CliRefusal('invalid_option', 'option --wsl-distribution takes a distribution name');
  const system = host.environment.SystemRoot ?? host.environment.SYSTEMROOT ?? 'C:\\Windows';
  const slot = linuxPath(options.value('--wsl-slot')!, '--wsl-slot');
  return {
    executable: hostPath(
      host,
      options.value('--wsl-executable') ?? join(system, 'System32', 'wsl.exe'),
      '--wsl-executable',
    ),
    distribution,
    node: linuxPath(options.value('--wsl-node')!, '--wsl-node'),
    bridge: linuxPath(options.value('--wsl-bridge')!, '--wsl-bridge'),
    slot,
    codexHome: linuxPath(
      options.value('--wsl-codex-home') ?? posix.join(posix.dirname(slot), 'codex'),
      '--wsl-codex-home',
    ),
  };
}

export function clientSettings(
  host: Pick<Host, 'platform' | 'environment' | 'home'>,
  options: ParsedOptions,
): ClientSettings {
  const launcher = choice(options, '--launcher', LAUNCHERS, 'native');
  const wsl = wslSettings(host, options);
  if (launcher === 'wsl' && wsl === null)
    throw new CliRefusal('missing_option', `the wsl launcher needs ${WSL_OPTIONS.join(', ')}`);
  const agy = options.value('--agy');
  const claude = options.value('--claude');
  const codex = options.value('--codex');
  return {
    launcher,
    agy: agy === undefined ? undefined : hostPath(host, agy, '--agy'),
    agyHome: host.platform === 'win32' ? host.home : undefined,
    claude: claude === undefined ? undefined : hostPath(host, claude, '--claude'),
    codex:
      codex === undefined
        ? undefined
        : launcher === 'wsl'
          ? linuxPath(codex, '--codex')
          : hostPath(host, codex, '--codex'),
    codexHome: hostPath(
      host,
      options.value('--codex-home') ?? join(host.home, '.codex'),
      '--codex-home',
    ),
    wsl: wsl ?? undefined,
  };
}
