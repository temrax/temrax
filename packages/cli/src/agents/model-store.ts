// Owner-only persistent store for real model lists per API vendor (`anthropic`, `openai`, `google`)
// and per coding client (`claude-code`, `codex`, `antigravity`). Each source lives in its own file
// under `<home>/.temrax/state/models/<source>.json`, written atomically only after a complete fetch.
// Holds bare model names, confirmed effort levels (or `unknown`), and the retrieval timestamp —
// never any API key, account identifier, or unvalidated vendor field.
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { Host } from '../host.ts';
import { createOwnFolder, placesOf, realHome, restrictFile } from '../places.ts';

export const VENDOR_MODEL_SOURCES = ['anthropic', 'openai', 'google'] as const;
export const CLIENT_MODEL_SOURCES = ['claude-code', 'codex', 'antigravity'] as const;
export const MODEL_SOURCES = [...VENDOR_MODEL_SOURCES, ...CLIENT_MODEL_SOURCES] as const;

export type VendorModelSource = (typeof VENDOR_MODEL_SOURCES)[number];
export type ClientModelSource = (typeof CLIENT_MODEL_SOURCES)[number];
export type ModelSourceKey = (typeof MODEL_SOURCES)[number];
export type EffortBasis = 'source' | 'unknown';

/** Lists older than seven days trigger a refresh on the next command that asks for them. */
export const MODEL_LIST_STALE_MS = 7 * 24 * 60 * 60 * 1000;

/** Maximum serialized size accepted for one model snapshot file (enforced on write and read). */
export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MODEL_NAME = /^[^\s\p{Cc}]{1,200}$/u;
const EFFORT_NAME = /^[a-z][a-z0-9_-]{0,31}$/u;

export interface QueriedProgram {
  /** Safe display label without local host paths (safe for static HTML). */
  readonly label: string;
  /** Program version reported by the queried client, if known. */
  readonly version?: string;
  /** Local executable path actually queried (local CLI refusal text only; never emit into static HTML). */
  readonly path?: string;
}

export interface StoredModel {
  readonly name: string;
  /** Confirmed supported effort levels (`[]` = confirmed none; `null` = unknown). */
  readonly efforts: readonly string[] | null;
  readonly effortBasis: EffortBasis;
}

export interface ModelListSnapshot {
  readonly schemaVersion: 1;
  readonly source: ModelSourceKey;
  /** ISO-8601 UTC timestamp of this complete fetch. */
  readonly fetchedAt: string;
  /** Deduplicated, sorted bare model entries. Empty array `[]` means a complete empty list. */
  readonly models: readonly StoredModel[];
  /** Optional descriptor of the exact local client binary that produced this list. */
  readonly program?: QueriedProgram;
}

export interface SourceAvailability {
  readonly source: ModelSourceKey;
  readonly fetchedAt: string;
  readonly stale: boolean;
  readonly ageDays: number;
  readonly names: readonly string[];
  readonly efforts: Readonly<Record<string, readonly string[] | null>>;
  readonly effortBasis: Readonly<Record<string, EffortBasis>>;
  readonly program?: QueriedProgram;
}

export interface AvailableModelsResult {
  /** Direct drop-in for `standardClientEdits({ availableModels })` and router lookups. */
  readonly bySource: Partial<Record<ModelSourceKey, readonly string[]>>;
  readonly sources: Partial<Record<ModelSourceKey, SourceAvailability>>;
}

type StoreHost = Pick<Host, 'home' | 'platform' | 'environment'>;

function snapshotPath(host: StoreHost, source: ModelSourceKey): string {
  return join(placesOf(realHome(host.home)).models, `${source}.json`);
}

function parseTextField(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string' || value.length > maxLength || /[\p{Cc}]/u.test(value)) return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function parseProgram(raw: unknown): QueriedProgram | undefined | 'invalid' {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'invalid';
  const record = raw as Record<string, unknown>;
  const label = parseTextField(record.label, 200);
  if (label === null) return 'invalid';
  let version: string | undefined;
  if (record.version !== undefined) {
    const parsed = parseTextField(record.version, 100);
    if (parsed === null) return 'invalid';
    version = parsed;
  }
  let path: string | undefined;
  if (record.path !== undefined) {
    const parsed = parseTextField(record.path, 1024);
    if (parsed === null) return 'invalid';
    path = parsed;
  }
  return {
    label,
    ...(version !== undefined ? { version } : {}),
    ...(path !== undefined ? { path } : {}),
  };
}

/** A rejected payload is distinct from failure to write a valid list. */
export class InvalidModelSnapshot extends Error {}

function validateModels(models: readonly StoredModel[]): StoredModel[] {
  const seen = new Map<string, StoredModel>();
  for (const item of models) {
    if (typeof item.name !== 'string' || !MODEL_NAME.test(item.name))
      throw new InvalidModelSnapshot('model snapshot contains an invalid model name');
    let efforts: readonly string[] | null;
    if (item.effortBasis === 'source') {
      if (
        !Array.isArray(item.efforts) ||
        !item.efforts.every((e) => typeof e === 'string' && EFFORT_NAME.test(e))
      )
        throw new InvalidModelSnapshot('model snapshot contains invalid effort levels');
      efforts = [...new Set(item.efforts)];
    } else if (item.effortBasis === 'unknown') {
      if (item.efforts !== null)
        throw new InvalidModelSnapshot(
          'model snapshot with unknown effort basis must use null efforts',
        );
      efforts = null;
    } else {
      throw new InvalidModelSnapshot('model snapshot contains an invalid effort basis');
    }
    if (!seen.has(item.name))
      seen.set(item.name, { name: item.name, efforts, effortBasis: item.effortBasis });
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function parseSnapshot(raw: unknown, expectedSource: ModelSourceKey): ModelListSnapshot | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== 1 || record.source !== expectedSource) return null;
  if (typeof record.fetchedAt !== 'string' || !Number.isFinite(Date.parse(record.fetchedAt)))
    return null;
  if (!Array.isArray(record.models)) return null;

  const models: StoredModel[] = [];
  const seen = new Set<string>();
  for (const entry of record.models) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return null;
    const item = entry as Record<string, unknown>;
    if (typeof item.name !== 'string' || !MODEL_NAME.test(item.name)) return null;
    if (item.effortBasis !== 'source' && item.effortBasis !== 'unknown') return null;
    let efforts: readonly string[] | null;
    if (item.efforts === null) {
      if (item.effortBasis !== 'unknown') return null;
      efforts = null;
    } else if (Array.isArray(item.efforts)) {
      if (item.effortBasis !== 'source') return null;
      if (!item.efforts.every((e) => typeof e === 'string' && EFFORT_NAME.test(e))) return null;
      efforts = [...new Set(item.efforts as string[])];
    } else {
      return null;
    }
    if (!seen.has(item.name)) {
      seen.add(item.name);
      models.push({ name: item.name, efforts, effortBasis: item.effortBasis });
    }
  }
  const program = parseProgram(record.program);
  if (program === 'invalid') return null;

  models.sort((a, b) => a.name.localeCompare(b.name));
  return {
    schemaVersion: 1,
    source: expectedSource,
    fetchedAt: record.fetchedAt,
    models,
    ...(program !== undefined ? { program } : {}),
  };
}

/** Reads one stored snapshot, returning `null` when absent, symlinked, oversized, or corrupted. */
export function readModelSnapshot(
  host: StoreHost,
  source: ModelSourceKey,
): ModelListSnapshot | null {
  const file = snapshotPath(host, source);
  const stats = lstatSync(file, { throwIfNoEntry: false });
  if (!stats || !stats.isFile() || stats.size > MAX_SNAPSHOT_BYTES) return null;
  if (host.platform !== 'win32' && stats.mode & 0o077) return null;
  try {
    return parseSnapshot(JSON.parse(readFileSync(file, 'utf8')) as unknown, source);
  } catch {
    return null;
  }
}

/**
 * Writes one complete snapshot atomically to `<home>/.temrax/state/models/<source>.json`.
 * Refuses invalid entries or payloads exceeding `MAX_SNAPSHOT_BYTES` before writing so an existing
 * complete snapshot is never replaced by a partial or unreadable file.
 */
export function writeModelSnapshot(host: StoreHost, snapshot: ModelListSnapshot): void {
  if (!MODEL_SOURCES.includes(snapshot.source))
    throw new InvalidModelSnapshot('model snapshot has an invalid source');
  if (!Number.isFinite(Date.parse(snapshot.fetchedAt)))
    throw new InvalidModelSnapshot('model snapshot has an invalid fetchedAt timestamp');
  const program = parseProgram(snapshot.program);
  if (program === 'invalid')
    throw new InvalidModelSnapshot('model snapshot has an invalid program descriptor');
  const clean: ModelListSnapshot = {
    schemaVersion: 1,
    source: snapshot.source,
    fetchedAt: snapshot.fetchedAt,
    models: validateModels(snapshot.models),
    ...(program !== undefined ? { program } : {}),
  };
  const payload = `${JSON.stringify(clean, null, 2)}\n`;
  if (Buffer.byteLength(payload, 'utf8') > MAX_SNAPSHOT_BYTES)
    throw new InvalidModelSnapshot('model snapshot exceeds maximum allowed size');

  const home = realHome(host.home);
  const { root, models: folder } = placesOf(home);
  createOwnFolder(root, folder, host.platform, host.environment);
  const target = join(folder, `${snapshot.source}.json`);
  const draft = join(folder, `.${snapshot.source}.${randomBytes(6).toString('hex')}.tmp`);
  try {
    const fd = openSync(draft, 'wx', 0o600);
    try {
      restrictFile(draft, host.platform, host.environment);
      writeFileSync(fd, payload, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(draft, target);
  } finally {
    rmSync(draft, { force: true });
  }
}

/**
 * Deletes one stored snapshot when its source is confirmed absent (`no_key` / `not_signed_in`),
 * so reopening the page falls back cleanly without carrying stale account-specific lists.
 * Never follows symlinks or throws when the file is already absent.
 */
export function deleteModelSnapshot(host: StoreHost, source: ModelSourceKey): boolean {
  if (!MODEL_SOURCES.includes(source)) return false;
  const file = snapshotPath(host, source);
  const stats = lstatSync(file, { throwIfNoEntry: false });
  if (!stats || !stats.isFile()) return false;
  rmSync(file, { force: true });
  return true;
}

export function isSnapshotStale(
  snapshot: Pick<ModelListSnapshot, 'fetchedAt'>,
  nowMs = Date.now(),
): boolean {
  const fetchedMs = Date.parse(snapshot.fetchedAt);
  if (!Number.isFinite(fetchedMs)) return true;
  return nowMs - fetchedMs > MODEL_LIST_STALE_MS;
}

export function readAllModelSnapshots(
  host: StoreHost,
): Partial<Record<ModelSourceKey, ModelListSnapshot>> {
  const result: Partial<Record<ModelSourceKey, ModelListSnapshot>> = {};
  for (const source of MODEL_SOURCES) {
    const snap = readModelSnapshot(host, source);
    if (snap !== null) result[source] = snap;
  }
  return result;
}

/**
 * Shared model-availability view for `standardClientEdits`, `temrax agents set`, and `temrax ui`.
 * Distinguishes an absent source (`undefined` → catalog fallback) from a complete empty list (`[]`).
 */
export function availableModels(host: StoreHost, nowMs = Date.now()): AvailableModelsResult {
  const snapshots = readAllModelSnapshots(host);
  const bySource: Partial<Record<ModelSourceKey, readonly string[]>> = {};
  const sources: Partial<Record<ModelSourceKey, SourceAvailability>> = {};

  for (const source of MODEL_SOURCES) {
    const snap = snapshots[source];
    if (!snap) continue;
    const fetchedMs = Date.parse(snap.fetchedAt);
    const ageMs = Math.max(0, nowMs - fetchedMs);
    const names = snap.models.map(({ name }) => name);
    const efforts: Record<string, readonly string[] | null> = {};
    const effortBasis: Record<string, EffortBasis> = {};
    for (const model of snap.models) {
      efforts[model.name] = model.efforts;
      effortBasis[model.name] = model.effortBasis;
    }
    bySource[source] = names;
    sources[source] = {
      source,
      fetchedAt: snap.fetchedAt,
      stale: isSnapshotStale(snap, nowMs),
      ageDays: Math.floor(ageMs / (24 * 60 * 60 * 1000)),
      names,
      efforts,
      effortBasis,
      ...(snap.program !== undefined ? { program: snap.program } : {}),
    };
  }

  return { bySource, sources };
}
