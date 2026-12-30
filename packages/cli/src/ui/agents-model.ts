// Data embedded in `temrax ui` for the Overview, Agents (`#/agents`) and Smart API Router
// (`#/router`) areas. Built exclusively from the product's own agent reader, price catalog and
// adapter effort lists; holds no key values.
import {
  fromVersion8,
  operationSettings,
  ownerMerges,
  reviewSettings,
  writtenByEntries,
} from '@temrax/core/config';
import { collectsAfterDelivery } from '@temrax/core/observation';
import type { EffectiveConfig } from '@temrax/core/config';
import { bundledCatalog } from '@temrax/pricing';
import { CLAUDE_EFFORTS, CODEX_EFFORTS, OPENAI_EFFORTS } from '@temrax/router';
import type { GitRepository } from '@temrax/verify';
import type { Host } from '../host.ts';
import { baseKnowsCriteria } from '../agents/read.ts';
import { IMAGE_ROLE } from '../agents/hints.ts';
import { type FileRead, readFile, readMain } from '../agents/read.ts';
import { EXIT } from '../outcome.ts';
import { describeAgents } from '../agents/matrix.ts';
import { type Computer, readComputer } from '../agents/computer.ts';
import type { Reading } from '../agents/text.ts';
import { configuredKeyNames } from '../keys.ts';
import { PROVIDERS, providerOf } from '../agents/computer.ts';
import { effortsOf } from '../agents/matrix.ts';
import { usualKeyName } from '../keys.ts';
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
  readonly operationMode: 'single-user' | 'team';
  readonly merge: 'owner' | 'default';
  readonly collectAfterDelivery: boolean;
  readonly firstReviews: readonly string[];
  readonly knowsCriteria?: boolean;
  readonly hasWrittenBy: boolean;
  readonly imageChecker: {
    readonly provider: string;
    readonly model: string;
    readonly effort: string;
  } | null;
  readonly reviewRoleCount: number;
  readonly secondReviewRole: string;
  readonly secondReviewTags: readonly string[];
  readonly familyMode: string;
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

const DEFAULT_CREDENTIAL_NAMES = Object.fromEntries(
  Object.keys(PROVIDERS).map((provider) => [provider, usualKeyName(provider)]),
);

function credentialNamesOf(config: EffectiveConfig): Record<string, string> {
  const names: Record<string, string> = { ...DEFAULT_CREDENTIAL_NAMES };
  for (const entry of config.credentials.names) names[entry.provider] = entry.name;
  for (const model of config.models) {
    if (model.credentialName) names[model.provider] = model.credentialName;
  }
  return names;
}

function baseSummary(config: EffectiveConfig): ConfigSummary {
  const { required, second, familyMode } = reviewSettings(config);
  const qaRequired = fromVersion8(config) ? (config.qa?.required ?? []) : [];
  const imageId = config.router.assignments.find(({ role }) => role === IMAGE_ROLE)?.profiles[0];
  const image = config.models.find(({ id }) => id === imageId);
  const scope = required[0]?.paths ?? qaRequired[0]?.paths ?? null;
  return {
    schemaVersion: config.schemaVersion,
    operationMode: operationSettings(config).mode,
    merge: ownerMerges(config) ? 'owner' : 'default',
    collectAfterDelivery: collectsAfterDelivery(config),
    firstReviews: required.map(({ role }) => role),
    hasWrittenBy: writtenByEntries(config).length > 0,
    reviewRoleCount: required.length,
    imageChecker: image
      ? { provider: image.provider, model: image.model, effort: image.effort }
      : null,
    secondReviewRole: second.role,
    secondReviewTags: second.tags,
    familyMode,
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

function workingSummary(config: EffectiveConfig, report: AgentsReport): WorkingConfigSummary {
  const summary = baseSummary(config);
  const writers = new Set<string>();
  if (report.workingFolder.state === 'read') {
    for (const { author } of report.workingFolder.matrix.pairings) {
      const writer = author.provider && providerOf(author.provider)?.writer;
      if (author.named && writer) writers.add(writer);
    }
  }
  return {
    ...summary,
    scope: summary.scope ?? 'repository',
    exceedsSetups:
      summary.firstReviews.length > 1 ||
      (fromVersion8(config) && (config.qa?.required.length ?? 0) > 1) ||
      summary.secondReviewTags.length > 0,
    writers: [...writers],
    existingModels: config.models.map(({ provider, family, model, effort }) => ({
      provider,
      family,
      model,
      effort,
    })),
  };
}

export async function agentsModel(repository: GitRepository, host: Host): Promise<AgentsPageData> {
  const { report, main, folder } = await agentsState(
    repository.repository,
    repository.git,
    host,
    Object.values(DEFAULT_CREDENTIAL_NAMES),
  );
  // Keep the configuration files and credential values out of the page.
  return {
    report,
    inEffectConfig:
      main.state === 'read'
        ? {
            ...baseSummary(main.config),
            knowsCriteria: await baseKnowsCriteria(
              repository.repository,
              report.inEffect.commit,
              repository.git,
            ),
          }
        : null,
    workingConfig: folder.state === 'read' ? workingSummary(folder.config, report) : null,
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

// Preview until the command exports its shared reader.
const readingOf = (file: FileRead, computer: Computer): Reading =>
  file.state === 'read'
    ? {
        state: 'read',
        fingerprint: file.fingerprint,
        matrix: describeAgents(file.config, computer),
      }
    : file;

const blocks = (reading: Reading) =>
  reading.state === 'refused' ||
  (reading.state === 'read' && reading.matrix.hints.some(({ level }) => level === 'blocking'));

async function agentsState(
  repository: string,
  git: string,
  host: Host,
  extraNames: readonly string[],
) {
  const main = await readMain(repository, git);
  const folder = await readFile(
    { kind: 'installation', directory: repository },
    'Run temrax init in this folder.',
    'Correct the file. git diff shows what changed.',
  );
  const names = [main.file, folder].flatMap((file) =>
    file.state === 'read' ? configuredKeyNames(file.config) : [],
  );
  const computer = await readComputer(host, [...names, ...extraNames]);
  const inEffect = readingOf(main.file, computer);
  const working = readingOf(folder, computer);
  const both = inEffect.state === 'read' && working.state === 'read';
  const report: AgentsReport = {
    command: 'agents',
    exit: blocks(inEffect) || blocks(working) ? EXIT.domainBlocked : EXIT.passed,
    inEffect: { branch: main.branch, commit: main.commit, ...inEffect },
    workingFolder: {
      ...working,
      differs: both ? inEffect.fingerprint !== working.fingerprint : null,
      agentsDiffer: both
        ? JSON.stringify(inEffect.matrix) !== JSON.stringify(working.matrix)
        : null,
    },
    computer,
  };
  return { report, main: main.file, folder };
}
