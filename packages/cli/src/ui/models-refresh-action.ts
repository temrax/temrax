// Closed local-service action handler for `POST /action/models-refresh`.
// Accepts ONLY `{}` or `{ sources: [...] }` from the closed set of 6 model sources, binds solely to
// the running `temrax ui` session's fixed repository, refuses unattended/remote sessions, runs
// `lookUpModels(..., true)`, and returns only safe labels and statuses (never executable paths,
// host paths, keys, or raw provider/client responses).
import { isCiEnvironment } from '@temrax/router';
import { startedByClient } from '@temrax/telemetry';
import { MODEL_SOURCES, VENDOR_MODEL_SOURCES, type ModelSourceKey } from '../agents/model-store.ts';
import { lookUpModels, sourceLabel } from '../agents/selection.ts';
import type { Host } from '../host.ts';
import { keyConfig, namesOf } from '../key-names.ts';
import { CliRefusal } from '../outcome.ts';

const ALLOWED_KEYS = new Set(['sources']);
const SOURCE_SET: ReadonlySet<string> = new Set(MODEL_SOURCES);
const VENDOR_SET: ReadonlySet<string> = new Set(VENDOR_MODEL_SOURCES);

export interface ModelsRefreshTarget {
  readonly repository: string;
  readonly host: Host;
}

export interface ModelsRefreshSourceResult {
  readonly source: ModelSourceKey;
  readonly label: string;
  readonly status: string;
  readonly count: number | null;
  readonly fetchedAt: string | null;
  readonly needsKeySetup: boolean;
}

export type ModelsRefreshResponse =
  | {
      readonly status: 200;
      readonly body: {
        readonly ok: true;
        readonly results: readonly ModelsRefreshSourceResult[];
      };
    }
  | {
      readonly status: 400 | 403;
      readonly body: {
        readonly ok: false;
        readonly code: string;
        readonly message: string;
      };
    };

function isUnattended(host: Host): boolean {
  const env = host.environment;
  return (
    isCiEnvironment(env) ||
    startedByClient(env) ||
    Boolean(env.CODEX_SANDBOX) ||
    Boolean(env.SSH_CLIENT || env.SSH_CONNECTION || env.SSH_TTY)
  );
}

function parseSources(payload: unknown): ReadonlySet<ModelSourceKey> | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const record = payload as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_KEYS.has(key)) return null;
  }
  if (record.sources === undefined) return new Set(MODEL_SOURCES);
  if (
    !Array.isArray(record.sources) ||
    record.sources.length === 0 ||
    record.sources.length > MODEL_SOURCES.length
  )
    return null;
  const selected = new Set<ModelSourceKey>();
  for (const item of record.sources) {
    if (
      typeof item !== 'string' ||
      item.startsWith('-') ||
      !SOURCE_SET.has(item) ||
      selected.has(item as ModelSourceKey)
    )
      return null;
    selected.add(item as ModelSourceKey);
  }
  return selected;
}

/** Refreshes local model snapshots for the session's fixed repository and returns safe summaries. */
export async function handleModelsRefreshAction(
  payload: unknown,
  target: ModelsRefreshTarget,
): Promise<ModelsRefreshResponse> {
  if (isUnattended(target.host)) {
    return {
      status: 403,
      body: {
        ok: false,
        code: 'terminal_required',
        message: 'Run temrax agents models --refresh in a local terminal of your own.',
      },
    };
  }
  const selected = parseSources(payload);
  if (selected === null) {
    return {
      status: 400,
      body: {
        ok: false,
        code: 'invalid_request',
        message: 'Model refresh takes no arguments or a list of known sources.',
      },
    };
  }
  try {
    const config = await keyConfig(target.repository);
    namesOf(config);
    const { lists, status, details } = await lookUpModels(
      target.host,
      target.repository,
      config,
      selected,
      true,
    );
    const results: ModelsRefreshSourceResult[] = MODEL_SOURCES.filter((source) =>
      selected.has(source),
    ).map((source) => {
      const list = lists[source];
      const state = status.get(source) ?? (list ? 'fresh' : 'unavailable');
      return {
        source,
        // Only the pre-launch installation notice is path-safe. Other details name executables.
        label:
          state === 'not_installed'
            ? (details.get(source) ?? sourceLabel(source, list, false))
            : sourceLabel(source, list, false),
        status: state,
        count: list ? list.names.length : null,
        fetchedAt: list?.fetchedAt ?? null,
        needsKeySetup: VENDOR_SET.has(source) && state === 'refused',
      };
    });
    return { status: 200, body: { ok: true, results } };
  } catch (error) {
    if (error instanceof CliRefusal) {
      return {
        status: 400,
        body: {
          ok: false,
          code: error.code,
          message: error.message,
        },
      };
    }
    return {
      status: 400,
      body: {
        ok: false,
        code: 'refresh_failed',
        message: 'Could not refresh model lists. Run temrax agents models --refresh in a terminal.',
      },
    };
  }
}
