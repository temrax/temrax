import { existsSync } from 'node:fs';
import { join, posix } from 'node:path';
import {
  agyCliProvider,
  claudeCliProvider,
  codexCliProvider,
  coversSubscription,
  geminiApiProvider,
  nativeLauncher,
  responsesApiProvider,
  wslLauncher,
} from '@temrax/router';
import type {
  CodexConfinement,
  Launcher,
  ModelProfile,
  PersonalHostAllowance,
  ProviderAdapter,
  Transport,
  PathControls,
} from '@temrax/router';
import type { WslOptions } from '@temrax/supervisor/execution';

export const LAUNCHERS = ['native', 'wsl'] as const;
export type LauncherName = (typeof LAUNCHERS)[number];

// What the operator names on the command line; configuration version 1 has no launcher section.
export interface ClientSettings {
  // Absolute path of the Claude CLI on this host; without it no Claude adapter is registered.
  readonly claude?: string | undefined;
  readonly agy?: string | undefined;
  readonly agyHome?: string | undefined;
  // Absolute path of the Codex CLI where the chosen launcher runs it (a Linux path under `wsl`).
  readonly codex?: string | undefined;
  // The launcher of the Codex CLI. The Claude CLI always runs native.
  readonly launcher: LauncherName;
  // The Codex home of the native launcher.
  readonly codexHome: string;
  // Everything the `wsl` launcher needs, Linux paths except the WSL executable.
  readonly wsl?: (WslOptions & { readonly codexHome: string }) | undefined;
}

export interface AdapterInput {
  readonly profiles: readonly ModelProfile[];
  readonly settings: ClientSettings;
  readonly nativeJobDirectory: string;
  // The base environment of every CLI child; the adapters remove account and key variables.
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly transport: Transport;
  readonly maxBudgetUsd: number | 'warn';
  // The read confinement of the Codex CLI, stated by every caller.
  readonly codexConfinement: CodexConfinement;
  // The host's allowance, read once by the command: a subscription adapter is registered only for
  // a provider it covers.
  readonly personalHost: PersonalHostAllowance | null;
  readonly onWait?: ((message: string) => void) | undefined;
}

export interface Adapters {
  readonly adapters: readonly ProviderAdapter[];
  // The launcher binding of each CLI adapter; it names host paths as the client sees them.
  readonly launchers: ReadonlyMap<ProviderAdapter, Launcher>;
}

// The variables a native CLI child may inherit from the CLI's own environment: what a client needs
// to find its home, its configuration and the system (the Codex CLI's Windows sandbox refuses every
// command without the local application data folder). Everything else stays behind, so no account,
// key or endpoint variable and no name the supervisor refuses (such as `ProgramFiles(x86)`) can
// reach a child; the adapters remove account and key variables once more.
const BASE_VARIABLES: Readonly<Record<'win32' | 'posix', readonly string[]>> = {
  win32: [
    'COMPUTERNAME',
    'ComSpec',
    'HOMEDRIVE',
    'HOMEPATH',
    'LOCALAPPDATA',
    'NUMBER_OF_PROCESSORS',
    'OS',
    'PATH',
    'PATHEXT',
    'PROCESSOR_ARCHITECTURE',
    'ProgramData',
    'ProgramFiles',
    'SystemDrive',
    'SystemRoot',
    'TEMP',
    'TMP',
    'USERDOMAIN',
    'USERNAME',
    'USERPROFILE',
    'windir',
  ],
  posix: [
    'HOME',
    'LANG',
    'LC_ALL',
    'LOGNAME',
    'PATH',
    'SHELL',
    'TERM',
    'TMPDIR',
    'USER',
    'XDG_CACHE_HOME',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
  ],
};

export function cliBaseEnvironment(
  platform: NodeJS.Platform,
  environment: Readonly<Record<string, string | undefined>>,
): Record<string, string> {
  const windows = platform === 'win32';
  const allowed = BASE_VARIABLES[windows ? 'win32' : 'posix'];
  const base: Record<string, string> = {};
  for (const name of allowed) {
    // Windows names are case-insensitive: take the variable under whatever case it has.
    const found = windows
      ? Object.keys(environment).find((key) => key.toUpperCase() === name.toUpperCase())
      : name;
    const value = found === undefined ? undefined : environment[found];
    if (typeof value === 'string' && value !== '' && !value.includes('\0')) base[name] = value;
  }
  return base;
}

// A Linux child inherits nothing from the Windows host: a fixed search path and the home that
// holds its Codex home.
export function linuxEnvironment(codexHome: string): Record<string, string> {
  return { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: posix.dirname(codexHome) };
}

// The adapters of the providers the job's profiles name. A CLI whose path is not given is not
// registered, so a job that needs it is refused before any call (`route_unsupported`). A
// subscription adapter whose provider the host's allowance does not cover is not registered either:
// under `api-first` it is not available, and `subscription-only` is refused
// (`subscription_not_personal`).
export function jobAdapters(input: AdapterInput): Adapters {
  const providers = new Set(input.profiles.map((profile) => profile.provider));
  const adapters: ProviderAdapter[] = [];
  const launchers = new Map<ProviderAdapter, Launcher>();
  let native: Launcher | undefined;
  const nativeBinding = () =>
    (native ??= nativeLauncher({
      slot: input.nativeJobDirectory,
      codexHome: input.settings.codexHome,
      onWait: input.onWait,
    }));
  if (providers.has('google')) {
    adapters.push(geminiApiProvider({ transport: input.transport }));
    if (coversSubscription(input.personalHost, 'google')) {
      const { agy, agyHome } = input.settings;
      const installed = agyHome && join(agyHome, 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
      const executable = agy ?? (installed && existsSync(installed) ? installed : undefined);
      if (executable) {
        const binding = nativeBinding();
        const adapter = agyCliProvider({
          executable,
          environment: input.environment,
          launch: binding.launch,
          personalHost: input.personalHost,
        });
        adapters.push(adapter);
        launchers.set(adapter, binding);
      }
    }
  }
  if (providers.has('openai')) {
    adapters.push(responsesApiProvider({ transport: input.transport }));
    const { codex, launcher, wsl } = input.settings;
    if (codex !== undefined && coversSubscription(input.personalHost, 'openai')) {
      if (launcher === 'wsl' && wsl === undefined)
        throw new Error('the wsl launcher needs its settings');
      const binding = launcher === 'wsl' ? wslLauncher(wsl!) : nativeBinding();
      const adapter = codexCliProvider({
        executable: codex,
        environment: launcher === 'wsl' ? linuxEnvironment(wsl!.codexHome) : input.environment,
        launch: binding.launch,
        modelEvidence: binding.modelEvidence,
        confinement: input.codexConfinement,
        personalHost: input.personalHost,
      });
      adapters.push(adapter);
      launchers.set(adapter, binding);
    }
  }
  if (providers.has('anthropic') && input.settings.claude !== undefined) {
    const billings = coversSubscription(input.personalHost, 'anthropic')
      ? (['api', 'subscription'] as const)
      : (['api'] as const);
    for (const billing of billings) {
      const adapter = claudeCliProvider({
        billing,
        executable: input.settings.claude,
        environment: input.environment,
        launch: nativeBinding().launch,
        maxBudgetUsd: input.maxBudgetUsd,
        personalHost: input.personalHost,
      });
      adapters.push(adapter);
      launchers.set(adapter, nativeBinding());
    }
  }
  return { adapters, launchers };
}

// How a probe names a host path for an adapter: through the adapter's launcher, unchanged for an
// adapter without one.
export function launcherPaths(
  launchers: ReadonlyMap<ProviderAdapter, Launcher>,
): (adapter: ProviderAdapter, path: string, controls?: PathControls) => Promise<string> {
  return async (adapter, path, controls) => {
    const binding = launchers.get(adapter);
    return binding ? binding.resolvePath(path, controls) : path;
  };
}
