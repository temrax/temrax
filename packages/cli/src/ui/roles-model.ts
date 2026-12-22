// Data embedded in `temrax ui` for the "Roles" area (`#/roles`). Built exclusively from the
// product's own role reader, price catalog and adapter effort lists; holds no key values.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fromVersion8, resolveConfig, reviewSettings } from '@temrax/core/config';
import { bundledCatalog } from '@temrax/pricing';
import { CLAUDE_EFFORTS, CODEX_EFFORTS, OPENAI_EFFORTS } from '@temrax/router';
import type { GitRepository } from '@temrax/verify';
import type { Host } from '../host.ts';
import { rolesReport } from '../roles.ts';
import { PROVIDERS } from '../roles/computer.ts';
import { authorsOf, effortsOf } from '../roles/matrix.ts';
import { exceedsSetups, OWN_FILE, type ConfigFile } from '../roles/template.ts';
import type { RolesReport } from '../roles/text.ts';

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

export interface WorkingConfigSummary {
  readonly schemaVersion: number;
  readonly route: 'api-first' | 'subscription-only';
  readonly exceedsSetups: boolean;
  readonly writers: readonly string[];
  readonly scope: 'repository' | readonly string[];
  readonly existingModels: readonly {
    readonly provider: string;
    readonly family: string;
    readonly model: string;
    readonly effort: string;
  }[];
}

export interface RolesPageData {
  readonly report: RolesReport;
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

function catalogModels(): RolesPageData['catalog'] {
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
    const required = reviewSettings(config).required;
    const qaRequired = fromVersion8(config) ? (config.qa?.required ?? []) : [];
    const scope = required[0]?.paths ?? qaRequired[0]?.paths ?? 'repository';
    const writers = authorsOf(config)
      .filter(({ named }) => named)
      .map(
        ({ family }) => Object.values(PROVIDERS).find((p) => p.family === family)?.writer ?? null,
      )
      .filter((writer): writer is NonNullable<typeof writer> => writer !== null);
    return {
      schemaVersion: config.schemaVersion,
      route: config.router.route,
      exceedsSetups: exceedsSetups(raw),
      writers: [...new Set(writers)],
      scope,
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

export async function rolesModel(repository: GitRepository, host: Host): Promise<RolesPageData> {
  const report = await rolesReport(repository.repository, repository.git, host);
  return {
    report,
    workingConfig:
      report.workingFolder.state === 'read' ? workingSummary(repository.repository) : null,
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
