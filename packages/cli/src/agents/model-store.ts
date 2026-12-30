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

const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
const MODEL_NAME = /^[^\s\p{Cc}]{1,200}$/u;
const EFFORT_NAME = /^[a-z][a-z0-9_-]{0,31}$/u;

export interface StoredModel {
  readonly name: string;
  /** Confirmed supported effort levels (`[]` = confirmed none; `null` = unknown). */
  readonly efforts: readonly string[] | null;
  readonly effortBasis: EffortBasis;
}

/**
 * Identifies the exact client binary queried for a snapshot (not whatever happens to sit on PATH
 * later). `label` holds no host path and is safe for static HTML; `location` replaces the user's
 * home folder with `~` so CLI refusals can distinguish installations without embedding usernames.
 */
export interface ProgramDescriptor {
  readonly label: string;
  readonly version: string | null;
  readonly location: string;
}

export interface ModelListSnapshot {
  readonly schemaVersion: 1;
  readonly source: ModelSourceKey;
  /** ISO-8601 UTC timestamp of this complete fetch. */
  readonly fetchedAt: string;
  /** Deduplicated, sorted bare model entries. Empty array `[]` means a complete empty list. */
  readonly models: readonly StoredModel[];
  /** Optional descriptor of the queried client binary (client snapshots only). */
  readonly program?: ProgramDescriptor;
}

export interface SourceAvailability {
  readonly source: ModelSourceKey;
  readonly fetchedAt: string;
  readonly stale: boolean;
  readonly ageDays: number;
  readonly names: readonly string[];
  readonly efforts: Readonly<Record<string, readonly string[] | null>>;
  readonly effortBasis: Readonly<Record<string, EffortBasis>>;
  readonly program?: ProgramDescriptor;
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

function sanitizeModels(models: readonly StoredModel[]): StoredModel[] {
  const seen = new Map<string, StoredModel>();
  for (const item of models) {
    if (typeof item.name !== 'string' || !MODEL_NAME.test(item.name)) continue;
    let efforts: readonly string[] | null = null;
    let effortBasis: EffortBasis = 'unknown';
    if (item.effortBasis === 'source' && Array.isArray(item.efforts)) {
      const valid = item.efforts.filter((e) => typeof e === 'string' && EFFORT_NAME.test(e));
      efforts = [...new Set(valid)];
      effortBasis = 'source';
    }
    if (!seen.has(item.name)) seen.set(item.name, { name: item.name, efforts, effortBasis });
  }
  return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function sanitizeProgram(raw: unknown): ProgramDescriptor | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined;
  const record = raw as Record<string, unknown>;
  if (typeof record.label !== 'string' || typeof record.location !== 'string') return undefined;
  const label = record.label.replace(/[\r\n\0]+/gu, ' ').trim();
  const location = record.location.replace(/[\r\n\0]+/gu, ' ').trim();
  if (label === '' || label.length > 160 || location === '' || location.length > 512)
    return undefined;
  let version: string | null = null;
  if (typeof record.version === 'string') {
    const cleanVersion = record.version.replace(/[\r\n\0]+/gu, ' ').trim();
    if (cleanVersion !== '' && cleanVersion.length <= 64) version = cleanVersion;
  } else if (record.version !== null && record.version !== undefined) {
    return undefined;
  }
  return { label, version, location };
}

function parseSnapshot(raw: unknown, expectedSource: ModelSourceKey): ModelListSnapshot | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (record.schemaVersion !== 1 || record.source !== expectedSource) return null;
  if (typeof record.fetchedAt !== 'string' || !Number.isFinite(Date.parse(record.fetchedAt)))
    return null;
  if (!Array.isArray(record.models)) return null;
  let program: ProgramDescriptor | undefined;
  if (record.program !== undefined) {
    program = sanitizeProgram(record.program);
    if (program === undefined) return null;
  }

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
  models.sort((a, b) => a.name.localeCompare(b.name));
  return {
    schemaVersion: 1,
    source: expectedSource,
    fetchedAt: record.fetchedAt,
    models,
    ...(program === undefined ? {} : { program }),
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

/** Writes one complete snapshot atomically to `<home>/.temrax/state/models/<source>.json`. */
export function writeModelSnapshot(host: StoreHost, snapshot: ModelListSnapshot): void {
  const home = realHome(host.home);
  const { root, models: folder } = placesOf(home);
  createOwnFolder(root, folder, host.platform, host.environment);
  const program = snapshot.program === undefined ? undefined : sanitizeProgram(snapshot.program);
  const clean: ModelListSnapshot = {
    schemaVersion: 1,
    source: snapshot.source,
    fetchedAt: snapshot.fetchedAt,
    models: sanitizeModels(snapshot.models),
    ...(program === undefined ? {} : { program }),
  };
  const payload = `${JSON.stringify(clean, null, 2)}\n`;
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
 * Removes a stored snapshot file safely (for example when a client is confirmed signed out or an
 * API key was removed). Refuses symlinks and returns `true` only if a regular snapshot was removed.
 */
export function removeModelSnapshot(host: StoreHost, source: ModelSourceKey): boolean {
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
      ...(snap.program === undefined ? {} : { program: snap.program }),
    };
  }

  return { bySource, sources };
}
