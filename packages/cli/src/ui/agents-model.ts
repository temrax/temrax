// Data embedded in `temrax ui` for the Overview, Agents (`#/agents`) and Smart API Router
// (`#/router`) areas. Built exclusively from the product's own agent reader, price catalog and
// adapter effort lists; holds no key values.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fromVersion8, resolveConfig, reviewSettings } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import { bundledCatalog } from '@temrax/pricing';
import { CLAUDE_EFFORTS, CODEX_EFFORTS, OPENAI_EFFORTS } from '@temrax/router';
import type { GitRepository } from '@temrax/verify';
import type { Host } from '../host.ts';
import { agentsReport } from '../agents.ts';
import { PROVIDERS, readComputer } from '../agents/computer.ts';
import { authorsOf, effortsOf } from '../agents/matrix.ts';
import { readMain } from '../agents/read.ts';
import { exceedsSetups, OWN_FILE, type ConfigFile } from '../agents/template.ts';
import type { AgentsReport } from '../agents/text.ts';

export interface CatalogModel {
  readonly model: string;
  readonly provider: string;
  readonly family: string;
  readonly efforts: readonly string[] | null;
  readonly apiEfforts: readonly string[] | null;
  readonly inputPerMillion: number;
  readonly outputPerMillion: number;
  readonly retrievedAt: string;
}

export interface ConfigSummary {
  readonly schemaVersion: number;
  readonly route: 'api-first' | 'subscription-only';
  readonly scope: 'repository' | readonly string[] | null;
  readonly credentialNames: Readonly<Record<string, string>>;
}

export interface WorkingConfigSummary extends ConfigSummary {
  readonly exceedsSetups: boolean;
  readonly writers: readonly string[];
  readonly existingModels: readonly {
    readonly provider: string;
    readonly family: string;
    readonly model: string;
    readonly effort: string;
  }[];
}

export interface AgentsPageData {
  readonly report: AgentsReport;
  readonly inEffectConfig: ConfigSummary | null;
  readonly workingConfig: WorkingConfigSummary | null;
  readonly catalog: {
    readonly retrievedAt: string | null;
    readonly models: readonly CatalogModel[];
  };
  readonly providerEfforts: Readonly<
    Record<
      string,
      { readonly subscription: readonly string[] | null; readonly api: readonly string[] | null }
    >
  >;
}

const DEFAULT_CREDENTIAL_NAMES: Readonly<Record<string, string>> = {
  anthropic: 'TEMRAX_ANTHROPIC_API_KEY',
  openai: 'TEMRAX_OPENAI_API_KEY',
  google: 'TEMRAX_GOOGLE_API_KEY',
};

function credentialNamesOf(config: EffectiveConfig): Record<string, string> {
  const names: Record<string, string> = { ...DEFAULT_CREDENTIAL_NAMES };
  for (const entry of config.credentials.names) names[entry.provider] = entry.name;
  for (const model of config.models) {
    if (model.credentialName) names[model.provider] = model.credentialName;
  }
  return names;
}

function baseSummary(config: EffectiveConfig): ConfigSummary {
  const required = reviewSettings(config).required;
  const qaRequired = fromVersion8(config) ? (config.qa?.required ?? []) : [];
  const scope = required[0]?.paths ?? qaRequired[0]?.paths ?? null;
  return {
    schemaVersion: config.schemaVersion,
    route: config.router.route,
    scope,
    credentialNames: credentialNamesOf(config),
  };
}

function catalogModels(): AgentsPageData['catalog'] {
  const entries = Object.values(bundledCatalog.models);
  const models: CatalogModel[] = entries
    .map((entry) => ({
      model: entry.model,
      provider: entry.provider,
      family: PROVIDERS[entry.provider].family,
      efforts: effortsOf(entry.provider, entry.model, 'subscription'),
      apiEfforts: effortsOf(entry.provider, entry.model, 'api'),
      inputPerMillion: entry.inputPerMillion,
      outputPerMillion: entry.outputPerMillion,
      retrievedAt: entry.retrievedAt,
    }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
  const retrievedAt =
    entries
      .map((entry) => entry.retrievedAt)
      .sort()
      .at(-1) ?? null;
  return { retrievedAt, models };
}

function workingSummary(repository: string): WorkingConfigSummary | null {
  const path = join(repository, OWN_FILE);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat || !stat.isFile() || stat.nlink !== 1) return null;
  try {
    const text = readFileSync(path, 'utf8');
    const raw = JSON.parse(text) as ConfigFile;
    const config = resolveConfig({ project: text });
    const summary = baseSummary(config);
    const writers = authorsOf(config)
      .filter(({ named }) => named)
      .map(
        ({ family }) => Object.values(PROVIDERS).find((p) => p.family === family)?.writer ?? null,
      )
      .filter((writer): writer is NonNullable<typeof writer> => writer !== null);
    return {
      ...summary,
      scope: summary.scope ?? 'repository',
      exceedsSetups: exceedsSetups(raw),
      writers: [...new Set(writers)],
      existingModels: config.models.map(({ provider, family, model, effort }) => ({
        provider,
        family,
        model,
        effort,
      })),
    };
  } catch {
    return null;
  }
}

export async function agentsModel(repository: GitRepository, host: Host): Promise<AgentsPageData> {
  const baseReport = await agentsReport(repository.repository, repository.git, host);
  const main = await readMain(repository.repository, repository.git);
  const inEffectConfig = main.file.state === 'read' ? baseSummary(main.file.config) : null;
  const workingConfig =
    baseReport.workingFolder.state === 'read' ? workingSummary(repository.repository) : null;
  // Also check the default vendor key names so Overview and Smart API Router show true key status
  // even when the project runs on `subscription-only` (still reading no key values or files).
  const allKeyNames = [
    ...Object.keys(baseReport.computer.keys),
    ...Object.values(DEFAULT_CREDENTIAL_NAMES),
    ...Object.values(inEffectConfig?.credentialNames ?? {}),
    ...Object.values(workingConfig?.credentialNames ?? {}),
  ];
  const report: AgentsReport = {
    ...baseReport,
    computer: readComputer(host, allKeyNames),
  };
  return {
    report,
    inEffectConfig,
    workingConfig,
    catalog: catalogModels(),
    providerEfforts: {
      anthropic: { subscription: CLAUDE_EFFORTS, api: CLAUDE_EFFORTS },
      openai: { subscription: CODEX_EFFORTS, api: OPENAI_EFFORTS },
      google: {
        subscription: ['low', 'medium', 'high', 'xhigh'],
        api: ['low', 'medium', 'high', 'xhigh'],
      },
    },
  };
}
