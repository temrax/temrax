import { existsSync } from 'node:fs';
import { join, parse, posix, win32 } from 'node:path';
import type { Host } from './host.ts';
import { choice } from './options.ts';
import type { OptionSpec, ParsedOptions } from './options.ts';
import { CliRefusal } from './outcome.ts';
import { LAUNCHERS } from './providers.ts';
import type { ClientSettings } from './providers.ts';

// The options every command that starts a client shares.
export const CLIENT_OPTIONS: OptionSpec = {
  '--git': 'value',
  '--claude': 'value',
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

const WSL_OPTIONS = ['--wsl-distribution', '--wsl-node', '--wsl-bridge', '--wsl-slot'] as const;
const DISTRIBUTION = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

// A fully qualified host path: absolute, and on Windows with a drive or share, not a lone root.
export function hostPath(host: Pick<Host, 'platform'>, value: string, name: string): string {
  const path = host.platform === 'win32' ? win32 : posix;
  if (
    value.includes('\0') ||
    !path.isAbsolute(value) ||
    (host.platform === 'win32' && parse(value).root.length < 2)
  )
    throw new CliRefusal('invalid_option', `option ${name} needs a fully qualified path`);
  return value;
}

function linuxPath(value: string, name: string): string {
  if (value.includes('\0') || !posix.isAbsolute(value))
    throw new CliRefusal('invalid_option', `option ${name} needs an absolute Linux path`);
  return value;
}

// The Git executable: the option, else the platform's usual place if it exists. Git is never
// looked up on the search path, which a candidate could steer.
export function gitExecutable(host: Pick<Host, 'platform'>, options: ParsedOptions): string {
  const given = options.value('--git');
  if (given !== undefined) return hostPath(host, given, '--git');
  const usual = host.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
  if (!existsSync(usual))
    throw new CliRefusal(
      'missing_option',
      'option --git is required: Git is not at its usual place',
    );
  return usual;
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
  const claude = options.value('--claude');
  const codex = options.value('--codex');
  return {
    launcher,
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
