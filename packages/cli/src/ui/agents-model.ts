// Data embedded in `temrax ui` for the Overview, Agents (`#/agents`) and Smart API Router
// (`#/router`) areas. Built exclusively from the product's own agent reader, price catalog and
// adapter effort lists; holds no key values.
import {
  clientAgents,
  fromVersion8,
  operationSettings,
  ownerMerges,
  reviewSettings,
  workSettings,
  writtenByEntries,
} from '@temrax/core/config';
import { collectsAfterDelivery } from '@temrax/core/observation';
import type { EffectiveConfig } from '@temrax/core/config';
import { bundledCatalog } from '@temrax/pricing';
import { CLAUDE_EFFORTS, CODEX_EFFORTS, OPENAI_EFFORTS, providerDataOf } from '@temrax/router';
import type { GitRepository } from '@temrax/verify';
import type { Host } from '../host.ts';
import { baseKnowsCriteria } from '../agents/read.ts';
import { workingDeliverySteps } from '../agents/apply.ts';
import { IMAGE_ROLE, QA_PROVIDER } from '../agents/hints.ts';
import { REVIEW_ROUNDS } from '../agents/template.ts';
import { agentsState } from '../agents.ts';
import { optionalRouterAgents, standardClientEdits, standardPlan } from '../agents/standard.ts';
import { localLists, sourceLabel, withRefreshHints } from '../agents/selection.ts';
import type { Lists } from '../agents/selection.ts';
import { MODEL_SOURCES } from '../agents/model-store.ts';
import { PROVIDERS, providerOf } from '../agents/computer.ts';
import { effortsOf, reviewCoverage } from '../agents/matrix.ts';
import { keyStates, type KeyState } from '../keys-command.ts';
import { CliRefusal } from '../outcome.ts';
import { usualKeyName } from '../keys.ts';
import type { AgentsReport, DeliveryStep } from '../agents/text.ts';
import type { VerifiedKeyStore } from './verified-keys.ts';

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
  readonly qaRequired: readonly string[];
  readonly workRoles?: readonly string[];
  readonly budgetInFile?: boolean;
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
  readonly routeInFile?: boolean;
  readonly reviewRounds?: number;
  readonly qaScope: 'repository' | readonly string[];
  readonly usesProviderData: boolean;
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
  readonly workingDelivery?: readonly DeliveryStep[] | null;
  readonly standard?: ReturnType<typeof standardOffer>;
  readonly modelLists?: ReturnType<typeof pageLists>;
  readonly keySources: Readonly<Record<string, KeyState['source'] | 'unreadable'>>;
  readonly keyUsers: Readonly<Record<string, readonly string[]>>;
  /** Live-session-only key names confirmed by their vendor in RAM; never present in static files. */
  readonly verifiedKeys?: readonly string[];
  readonly inEffectConfig: ConfigSummary | null;
  readonly workingConfig: WorkingConfigSummary | null;
  readonly catalog: {
    readonly retrievedAt: string | null;
    readonly models: readonly CatalogModel[];
  };
  readonly qaProviders: readonly string[];
  readonly providerEfforts: Readonly<
    Record<
      string,
      { readonly subscription: readonly string[] | null; readonly api: readonly string[] | null }
    >
  >;
}

export const DEFAULT_CREDENTIAL_NAMES: Readonly<Record<string, string>> = Object.fromEntries(
  Object.keys(PROVIDERS).map((provider) => [provider, usualKeyName(provider)]),
);

function credentialNamesOf(config: EffectiveConfig): Record<string, string> {
  const names: Record<string, string> = { ...DEFAULT_CREDENTIAL_NAMES };
  for (const entry of config.credentials.names) names[entry.provider] = entry.name;
  return names;
}

function baseSummary(config: EffectiveConfig): ConfigSummary {
  const { required, second, familyMode, scope: reviewScope } = reviewCoverage(config);
  const qaRequired = fromVersion8(config) ? (config.qa?.required ?? []) : [];
  const imageId = config.router.assignments.find(({ role }) => role === IMAGE_ROLE)?.profiles[0];
  const image = config.models.find(({ id }) => id === imageId);
  const scope = reviewScope ?? qaRequired[0]?.paths ?? null;
  return {
    schemaVersion: config.schemaVersion,
    operationMode: operationSettings(config).mode,
    merge: ownerMerges(config) ? 'owner' : 'default',
    collectAfterDelivery: collectsAfterDelivery(config),
    firstReviews: required.map(({ role }) => role),
    qaRequired: qaRequired.map(({ role }) => role),
    workRoles: workSettings(config).roles,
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
    qaScope:
      (fromVersion8(config) ? config.qa?.required[0]?.paths : null) ??
      summary.scope ??
      'repository',
    // Manual assignments alone do not start a provider data list in agents set.
    usesProviderData:
      providerDataOf(config.security) !== null ||
      summary.reviewRoleCount > 0 ||
      summary.qaRequired.length > 0 ||
      reviewSettings(config).familyPolicy.length > 0 ||
      summary.imageChecker !== null,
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

/** Use the same vendor names, status and users as temrax keys. No values enter the page. */
async function keySummary(
  config: EffectiveConfig | null,
  host: Host,
): Promise<Pick<AgentsPageData, 'keySources' | 'keyUsers'>> {
  try {
    const states = await keyStates(config, host);
    return {
      keySources: Object.fromEntries(states.map(({ name, source }) => [name, source])),
      keyUsers: Object.fromEntries(states.map(({ name, agents }) => [name, agents ?? []])),
    };
  } catch (error) {
    if (!(error instanceof CliRefusal)) throw error;
    const names = config ? credentialNamesOf(config) : DEFAULT_CREDENTIAL_NAMES;
    return {
      keySources: Object.fromEntries(
        Object.values(names).map((name) => [name, 'unreadable' as const]),
      ),
      keyUsers: {},
    };
  }
}

// Never serialize an executable location, credentials or raw provider responses into the page.
function pageLists(lists: Lists) {
  return Object.fromEntries(
    MODEL_SOURCES.flatMap((source) => {
      const list = lists[source];
      if (!list) return [];
      const { names, efforts, fetchedAt, refreshProblem } = list;
      return [
        [
          source,
          { names, efforts, fetchedAt, refreshProblem, label: sourceLabel(source, list, false) },
        ] as const,
      ];
    }),
  );
}

function standardOffer(config: EffectiveConfig, report: AgentsReport, lists: Lists) {
  const existingAgents = clientAgents(config);
  const routedRoles = config.router.assignments.map(({ role }) => role);
  const foundClients = report.computer.clients;
  const { edits, skipped } = standardPlan({ foundClients, existingAgents, routedRoles, lists });
  const missingClients =
    edits.length || skipped.length
      ? []
      : [
          ...new Set(
            standardClientEdits({
              foundClients: { claude: true, codex: true, agy: true },
              existingAgents,
              routedRoles,
            }).map((entry) => entry.client),
          ),
        ];
  return {
    missingClients,
    skipped,
    hasMatrix: existingAgents.length > 0 || routedRoles.length > 0,
    edits,
    optional: optionalRouterAgents.filter(
      ({ agent }) =>
        !routedRoles.includes(agent) && !existingAgents.some((entry) => entry.agent === agent),
    ),
  };
}

export async function agentsModel(
  repository: GitRepository,
  host: Host,
  verifiedStore?: VerifiedKeyStore,
): Promise<AgentsPageData> {
  const { report, main, folder } = await agentsState(
    repository.repository,
    repository.git,
    host,
    Object.values(DEFAULT_CREDENTIAL_NAMES),
  );
  const lists = withRefreshHints(localLists(host), host, repository.repository);
  const summary = await keySummary(folder.state === 'read' ? folder.config : null, host);
  const credentialNames =
    folder.state === 'read' ? credentialNamesOf(folder.config) : DEFAULT_CREDENTIAL_NAMES;
  const keyFileCandidates = Object.entries(credentialNames)
    .filter(([, name]) => summary.keySources[name] === 'key_file')
    .map(([vendor, name]) => ({ vendor, name }));
  const verifiedKeys = verifiedStore?.currentMatches(host, keyFileCandidates);
  const workingDelivery =
    folder.state === 'read' &&
    report.workingFolder.state === 'read' &&
    report.workingFolder.differs !== false
      ? await workingDeliverySteps(
          repository.repository,
          repository.git,
          host,
          { branch: report.inEffect.branch, commit: report.inEffect.commit, file: main },
          report.workingFolder.fingerprint,
          folder.config,
        )
      : null;
  // Keep the configuration files and credential values out of the page.
  return {
    report,
    ...(workingDelivery ? { workingDelivery } : {}),
    modelLists: pageLists(lists),
    ...(folder.state === 'read' && folder.config.schemaVersion >= 7
      ? { standard: standardOffer(folder.config, report, lists) }
      : {}),
    ...summary,
    ...(verifiedKeys && verifiedKeys.length > 0 ? { verifiedKeys } : {}),
    inEffectConfig:
      main.state === 'read'
        ? {
            ...baseSummary(main.config),
            budgetInFile: main.budgetInFile,
            knowsCriteria: await baseKnowsCriteria(
              repository.repository,
              report.inEffect.commit,
              repository.git,
            ),
          }
        : null,
    workingConfig:
      folder.state === 'read'
        ? {
            ...workingSummary(folder.config, report),
            budgetInFile: folder.budgetInFile,
            routeInFile: folder.routeInFile,
            reviewRounds: folder.reviewRounds ?? REVIEW_ROUNDS,
          }
        : null,
    catalog: catalogModels(),
    qaProviders: [QA_PROVIDER],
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
