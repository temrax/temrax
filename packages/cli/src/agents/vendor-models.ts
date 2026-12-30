// Refresh orchestration for API-key vendor model lists (V1.373 Part A).
// Reads API keys strictly via `cliCredentials`, calls `fetchVendorModels` over the fixed vendor
// address, and persists only complete responses via `model-store.ts`. Never runs during delivery,
// never overwrites an older complete snapshot on offline/refusal/broken page, and never leaks keys.
import type { EffectiveConfig } from '@temrax/core/config';
import { fetchVendorModels, Secret } from '@temrax/router';
import type { ConnectionProvider, VendorModel } from '@temrax/router';
import type { Host } from '../host.ts';
import { cliCredentials, usualKeyName } from '../keys.ts';
import { placesOf, realHome } from '../places.ts';
import {
  deleteModelSnapshot,
  isSnapshotStale,
  readModelSnapshot,
  VENDOR_MODEL_SOURCES,
  writeModelSnapshot,
} from './model-store.ts';

export interface VendorRefreshEntry {
  readonly source: ConnectionProvider;
  readonly status: 'updated' | 'fresh' | 'no_key' | 'refused' | 'unconfirmed';
  readonly fetchedAt: string | null;
  readonly keptPrevious: boolean;
  readonly count: number | null;
}

export interface RefreshVendorModelsOptions {
  readonly vendors?: readonly ConnectionProvider[];
  /** When `true` ("Look up again" / `--refresh`), refreshes even fresh snapshots. */
  readonly force?: boolean;
  readonly now?: Date;
}

/** Persists a freshly fetched complete vendor model list (e.g. right after `temrax keys set`). */
export function saveVendorModels(
  host: Pick<Host, 'home' | 'platform' | 'environment'>,
  provider: ConnectionProvider,
  models: readonly VendorModel[],
  now = new Date(),
): void {
  writeModelSnapshot(host, {
    schemaVersion: 1,
    source: provider,
    fetchedAt: now.toISOString(),
    models,
  });
}

function keyNameFor(config: EffectiveConfig | null, vendor: ConnectionProvider): string {
  return (
    config?.credentials.names.find(({ provider }) => provider === vendor)?.name ??
    usualKeyName(vendor)
  );
}

/**
 * Refreshes vendor model lists over configured API keys when missing, older than 7 days, or forced.
 * Never called during `deliver`, `verify`, `gate`, or `review`. On offline, refused key, or broken
 * page, leaves any earlier complete snapshot untouched with its original timestamp.
 */
export async function refreshVendorModels(
  host: Host,
  config: EffectiveConfig | null,
  options: RefreshVendorModelsOptions = {},
): Promise<readonly VendorRefreshEntry[]> {
  const vendors = options.vendors ?? VENDOR_MODEL_SOURCES;
  const force = options.force ?? false;
  const now = options.now ?? host.now?.() ?? new Date();
  const nowMs = now.getTime();
  const names = vendors.map((vendor) => keyNameFor(config, vendor));
  const credentials = cliCredentials({
    environment: host.environment,
    keyFile: placesOf(realHome(host.home)).keyFile,
    names,
  });

  const results: VendorRefreshEntry[] = [];
  for (const vendor of vendors) {
    const rawKey = credentials.read(keyNameFor(config, vendor))?.trim();
    if (!rawKey) {
      deleteModelSnapshot(host, vendor);
      results.push({
        source: vendor,
        status: 'no_key',
        fetchedAt: null,
        keptPrevious: false,
        count: null,
      });
      continue;
    }

    const existing = readModelSnapshot(host, vendor);
    if (!force && existing !== null && !isSnapshotStale(existing, nowMs)) {
      results.push({
        source: vendor,
        status: 'fresh',
        fetchedAt: existing.fetchedAt,
        keptPrevious: true,
        count: existing.models.length,
      });
      continue;
    }

    const answer = await fetchVendorModels(vendor, new Secret(rawKey), host.transport, { nowMs });
    if (answer.state === 'connected') {
      try {
        saveVendorModels(host, vendor, answer.models, now);
        results.push({
          source: vendor,
          status: 'updated',
          fetchedAt: now.toISOString(),
          keptPrevious: false,
          count: answer.models.length,
        });
        continue;
      } catch {
        results.push({
          source: vendor,
          status: 'unconfirmed',
          fetchedAt: existing?.fetchedAt ?? null,
          keptPrevious: existing !== null,
          count: existing?.models.length ?? null,
        });
        continue;
      }
    }

    results.push({
      source: vendor,
      status: answer.state,
      fetchedAt: existing?.fetchedAt ?? null,
      keptPrevious: existing !== null,
      count: existing?.models.length ?? null,
    });
  }

  return results;
}
