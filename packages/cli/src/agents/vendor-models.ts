// Refresh orchestration for API-key vendor model lists (V1.373 Part A).
// Reads API keys strictly via `cliCredentials`, calls `fetchVendorModels` over the fixed vendor
// address, and persists only complete responses via `model-store.ts`. Never runs during delivery,
// never overwrites an older complete snapshot on offline/refusal/broken page, and never leaks keys.
import type { EffectiveConfig } from '@temrax/core/config';
import { fetchVendorModels, Secret } from '@temrax/router';
import type { ConnectionProvider, VendorModel } from '@temrax/router';
import type { Host } from '../host.ts';
import { namesOf } from '../key-names.ts';
import { cliCredentials } from '../keys.ts';
import { placesOf, realHome } from '../places.ts';
import {
  deleteModelSnapshot,
  InvalidModelSnapshot,
  isSnapshotStale,
  readModelSnapshot,
  VENDOR_MODEL_SOURCES,
  writeModelSnapshot,
} from './model-store.ts';

export interface VendorRefreshEntry {
  readonly source: ConnectionProvider;
  readonly status: 'updated' | 'fresh' | 'no_key' | 'refused' | 'unconfirmed' | 'store_failed';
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
  const all = namesOf(config);
  const requested = vendors.map((id) => all.find(({ vendor }) => vendor === id)!);
  const credentials = cliCredentials({
    environment: host.environment,
    keyFile: placesOf(realHome(host.home)).keyFile,
    names: requested.map(({ name }) => name),
  });

  return Promise.all(
    requested.map(async ({ vendor, name }): Promise<VendorRefreshEntry> => {
      const rawKey = credentials.read(name)?.trim();
      if (!rawKey) {
        let status: VendorRefreshEntry['status'] = 'no_key';
        try {
          deleteModelSnapshot(host, vendor);
        } catch {
          status = 'store_failed';
        }
        return {
          source: vendor,
          status,
          fetchedAt: null,
          keptPrevious: false,
          count: null,
        };
      }

      const existing = readModelSnapshot(host, vendor);
      if (!force && existing !== null && !isSnapshotStale(existing, nowMs)) {
        return {
          source: vendor,
          status: 'fresh',
          fetchedAt: existing.fetchedAt,
          keptPrevious: true,
          count: existing.models.length,
        };
      }

      const answer = await fetchVendorModels(vendor, new Secret(rawKey), host.transport, { nowMs });
      if (answer.state === 'connected') {
        try {
          saveVendorModels(host, vendor, answer.models, now);
          return {
            source: vendor,
            status: 'updated',
            fetchedAt: now.toISOString(),
            keptPrevious: false,
            count: answer.models.length,
          };
        } catch (error) {
          return {
            source: vendor,
            status: error instanceof InvalidModelSnapshot ? 'unconfirmed' : 'store_failed',
            fetchedAt: existing?.fetchedAt ?? null,
            keptPrevious: existing !== null,
            count: existing?.models.length ?? null,
          };
        }
      }

      return {
        source: vendor,
        status: answer.state,
        fetchedAt: existing?.fetchedAt ?? null,
        keptPrevious: existing !== null,
        count: existing?.models.length ?? null,
      };
    }),
  );
}
