import type { EffectiveConfig } from '@temrax/core/config';
import type { Host } from '../host.ts';
import { keyConfig, namesOf } from '../key-names.ts';
import { cliCredentials } from '../keys.ts';
import { parseOptions } from '../options.ts';
import { EXIT } from '../outcome.ts';
import { placesOf, realHome } from '../places.ts';
import {
  clientRefreshProblem,
  refreshClientModels,
  type ClientRefreshEntry,
} from './client-models.ts';
import {
  availableModels,
  CLIENT_MODEL_SOURCES,
  MODEL_SOURCES,
  VENDOR_MODEL_SOURCES,
} from './model-store.ts';
import type {
  ClientModelSource,
  ModelSourceKey,
  SourceAvailability,
  VendorModelSource,
} from './model-store.ts';
import { checkout } from './read.ts';
import { refreshVendorModels } from './vendor-models.ts';

export type Lists = Partial<
  Record<ModelSourceKey, SourceAvailability & { readonly refreshProblem?: string }>
>;
export const clientProviders: Record<ClientModelSource, VendorModelSource> = {
  'claude-code': 'anthropic',
  codex: 'openai',
  antigravity: 'google',
};

const labels = {
  'claude-code': 'Claude Code',
  codex: 'Codex',
  antigravity: 'Antigravity',
  anthropic: 'Anthropic API',
  openai: 'OpenAI API',
  google: 'Google API',
};

export function sourceLabel(source: ModelSourceKey, list?: SourceAvailability, local = true) {
  const age = list?.stale ? ` (list from ${list.ageDays} days ago)` : '';
  const program = list?.program;
  const label = program?.label ?? labels[source];
  return label + (local && program?.path ? ' (' + program.path + ')' : '') + age;
}

export function localLists(host: Host): Lists {
  return availableModels(host, host.now?.().getTime()).sources;
}

export function withRefreshHints(lists: Lists, host: Host, repository: string): Lists {
  const result = { ...lists };
  for (const source of CLIENT_MODEL_SOURCES) {
    const list = lists[source];
    if (!list) continue;
    const refreshProblem = clientRefreshProblem(host, source, repository);
    if (refreshProblem) result[source] = { ...list, refreshProblem };
  }
  return result;
}

function clientNotice({ source, status, detail }: ClientRefreshEntry): string | undefined {
  if (!detail || status === 'not_installed') return detail;
  const found = `${labels[source]} found.`;
  const refresh = 'run temrax agents models --refresh.';
  if (status === 'store_failed')
    return `${found} ${detail} Check write access to the local store, then ${refresh}`;
  const step =
    status === 'not_signed_in'
      ? 'Sign in to the client'
      : status === 'timeout' || status === 'partial_page'
        ? 'Check the connection'
        : 'Check for a client update';
  return `${found} Temrax could not read its model list. ${detail} ${step}, then ${refresh}`;
}

/** Only an explicit refresh or the first edit for a missing source can start a lookup. */
export async function lookUpModels(
  host: Host,
  repository: string,
  config: EffectiveConfig | null,
  needed: ReadonlySet<ModelSourceKey>,
  force: boolean,
) {
  const previous = localLists(host);
  const ask = (source: ModelSourceKey) => needed.has(source) && (force || !previous[source]);
  const clients = CLIENT_MODEL_SOURCES.filter(ask);
  const vendors = VENDOR_MODEL_SOURCES.filter(ask);
  // Refuse a misconfigured refresh before even the client lookups can start.
  if (vendors.length) namesOf(config);
  const answers = await Promise.all([
    clients.length ? refreshClientModels(host, { clients, repository, force }) : [],
    vendors.length ? refreshVendorModels(host, config, { vendors, force }) : [],
  ]);
  const lists = clients.length || vendors.length ? localLists(host) : previous;
  const status = new Map<ModelSourceKey, string>();
  for (const entry of [...answers[0], ...answers[1]]) {
    status.set(entry.source, entry.status);
    if (entry.status === 'not_signed_in' || entry.status === 'no_key') delete lists[entry.source];
  }
  const details = new Map<ModelSourceKey, string>();
  for (const entry of answers[1]) {
    if (entry.status === 'store_failed') {
      details.set(
        entry.source,
        `The ${labels[entry.source]} list could not be updated in the local store.`,
      );
      if (!entry.keptPrevious) delete lists[entry.source];
    }
  }
  for (const entry of answers[0]) {
    const notice = clientNotice(entry);
    if (notice) details.set(entry.source, notice);
  }
  return { lists, status, details };
}

export async function listModels(argv: readonly string[], host: Host) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    host.write(
      'temrax agents models [--refresh] [--repository <path>]\nShow local model lists. Use --refresh to look up the names again.',
    );
    return EXIT.passed;
  }
  const options = parseOptions(argv, { '--refresh': 'flag', '--repository': 'value' });
  let lists = localLists(host);
  let status = new Map<ModelSourceKey, string>();
  let details = new Map<ModelSourceKey, string>();
  if (options.flag('--refresh')) {
    const repository = checkout(host, options);
    const config = await keyConfig(repository);
    const allNames = namesOf(config);
    const credentials = cliCredentials({
      environment: host.environment,
      keyFile: placesOf(realHome(host.home)).keyFile,
      names: allNames.map(({ name }) => name),
    });
    const configuredVendors = VENDOR_MODEL_SOURCES.filter((vendor) => {
      const entry = allNames.find((item) => item.vendor === vendor);
      return entry !== undefined && Boolean(credentials.read(entry.name)?.trim());
    });
    const asked = [
      ...CLIENT_MODEL_SOURCES.map((source) => labels[source]),
      ...configuredVendors.map((vendor) => labels[vendor]),
    ];
    const limit =
      configuredVendors.length > 0
        ? 'waiting at most 15 seconds per vendor request, 10 seconds per client'
        : 'waiting at most 10 seconds per client';
    host.output(
      'stderr',
      Buffer.from(`Looking up model lists from ${asked.join(', ')} (${limit}).\n`),
    );
    ({ lists, status, details } = await lookUpModels(
      host,
      repository,
      config,
      new Set(MODEL_SOURCES),
      true,
    ));
  }
  const lines: string[] = [];
  for (const source of MODEL_SOURCES) {
    const list = lists[source];
    const result = status.get(source);
    const detail = details.get(source);
    if (detail) lines.push(detail);
    if (!detail || list)
      lines.push(sourceLabel(source, list) + (result ? ' · ' + result.replaceAll('_', ' ') : ''));
    if (result === 'refused' && VENDOR_MODEL_SOURCES.some((vendor) => vendor === source))
      lines.push(`  Update the key in your environment or run temrax keys set ${source}.`);
    if (!list) {
      lines.push('  No list. Price list and custom names are not checked.');
      continue;
    }
    lines.push('  ' + list.fetchedAt);
    if (!list.names.length) lines.push('  Empty list. No model offered.');
    for (const name of list.names) {
      const levels = list.efforts[name];
      lines.push(
        '  ' +
          name +
          ' · ' +
          (levels
            ? levels.join(', ') || 'no effort setting'
            : 'effort not confirmed by the vendor'),
      );
    }
  }
  host.write([...lines, 'Look up again with temrax agents models --refresh.'].join('\n'));
  return EXIT.passed;
}

/** Edit distance within the selected source, keeping list order on ties. */
export function nearestModel(name: string, names: readonly string[]): string | undefined {
  let best: string | undefined;
  let distance = Infinity;
  const needle = name.toLowerCase().slice(0, 200);
  for (const candidate of names) {
    if (Math.abs(candidate.length - needle.length) >= distance) continue;
    const row = Array.from({ length: needle.length + 1 }, (_, i) => i);
    for (const letter of candidate.toLowerCase()) {
      let diagonal = row[0]!;
      row[0] = diagonal + 1;
      for (let i = 1; i < row.length; i++) {
        const above = row[i]!;
        row[i] = Math.min(above + 1, row[i - 1]! + 1, diagonal + Number(needle[i - 1] !== letter));
        diagonal = above;
      }
    }
    if (row[needle.length]! < distance) {
      best = candidate;
      distance = row[needle.length]!;
    }
  }
  return best;
}
