import { posix } from 'node:path';
import {
  agentsApiProvider,
  claudeCliProvider,
  codexCliProvider,
  nativeLauncher,
  wslLauncher,
} from '@temrax/router';
import type { Launcher, ModelProfile, ProviderAdapter, Transport } from '@temrax/router';
import type { WslOptions } from '@temrax/supervisor/execution';

export const LAUNCHERS = ['native', 'wsl'] as const;
export type LauncherName = (typeof LAUNCHERS)[number];

// What the operator names on the command line; configuration version 1 has no launcher section.
export interface ClientSettings {
  // Absolute path of the Claude CLI on this host; without it no Claude adapter is registered.
  readonly claude?: string | undefined;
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
  readonly nativeSlot: string;
  // The base environment of every CLI child; the adapters remove account and key variables.
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly transport: Transport;
  readonly maxBudgetUsd: number;
}

export interface Adapters {
  readonly adapters: readonly ProviderAdapter[];
  // The launcher each CLI adapter runs on, by adapter id and billing.
  readonly launchers: ReadonlyMap<string, LauncherName>;
}

// A Linux child inherits nothing from the Windows host: a fixed search path and the home that
// holds its Codex home.
export function linuxEnvironment(codexHome: string): Record<string, string> {
  return { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: posix.dirname(codexHome) };
}

// The adapters of the providers the job's profiles name. A CLI whose path is not given is not
// registered, so a job that needs it is refused before any call (`route_unsupported`).
export function jobAdapters(input: AdapterInput): Adapters {
  const providers = new Set(input.profiles.map((profile) => profile.provider));
  const adapters: ProviderAdapter[] = [];
  const launchers = new Map<string, LauncherName>();
  let native: Launcher | undefined;
  const nativeBinding = () =>
    (native ??= nativeLauncher({
      slot: input.nativeSlot,
      codexHome: input.settings.codexHome,
    }));
  if (providers.has('openai')) {
    adapters.push(agentsApiProvider({ transport: input.transport }));
    const { codex, launcher, wsl } = input.settings;
    if (codex !== undefined) {
      if (launcher === 'wsl' && wsl === undefined)
        throw new Error('the wsl launcher needs its settings');
      const binding = launcher === 'wsl' ? wslLauncher(wsl!) : nativeBinding();
      adapters.push(
        codexCliProvider({
          executable: codex,
          environment: launcher === 'wsl' ? linuxEnvironment(wsl!.codexHome) : input.environment,
          launch: binding.launch,
          modelEvidence: binding.modelEvidence,
        }),
      );
      launchers.set('codex-cli/subscription', launcher);
    }
  }
  if (providers.has('anthropic') && input.settings.claude !== undefined) {
    for (const billing of ['api', 'subscription'] as const) {
      adapters.push(
        claudeCliProvider({
          billing,
          executable: input.settings.claude,
          environment: input.environment,
          launch: nativeBinding().launch,
          maxBudgetUsd: input.maxBudgetUsd,
        }),
      );
      launchers.set(`claude-cli/${billing}`, 'native');
    }
  }
  return { adapters, launchers };
}
