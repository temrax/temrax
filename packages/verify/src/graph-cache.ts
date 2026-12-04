// The graph cache (REQ-VERIFY-002, claim 4): a runner's test graph for one tree, kept on disk outside
// the candidate under the exact inputs it was produced for, with the digest of the graph as written.
// An entry is used only for exactly its key and digest; anything else on disk is no entry and the
// graph is produced again. The folder is verifier state: a process with the user's rights can forge
// an entry with its digest, as it can change the installation (record 0009 decision 6, no sandbox).
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import type { TestGraphSource } from '@temrax/core/evidence';
import { canonicalJson, sha256 } from './canonical.ts';
import {
  maximumGraphLength,
  readTestGraph,
  testGraphText,
  TestGraphRefusal,
  type TestGraph,
  type TestGraphRefusalCode,
} from './graph.ts';
import { checkProvenance } from './provenance.ts';

/** Everything besides the tree's content that decides a runner's graph. */
export interface GraphKey {
  /** The bound tree's object ID. */
  readonly tree: string;
  readonly runner: { readonly runner: string; readonly runnerVersion: number };
  readonly adapter: { readonly name: string; readonly version: number };
  /** The digest of the base's configuration text. */
  readonly configuration: string;
  /** The environment profile digest. */
  readonly profile: string;
}
export interface GraphCache {
  /** An existing folder outside the candidate. */
  readonly folder: string;
  /** The candidate's working tree, which the folder must stay away from. */
  readonly candidate: string;
}
export type GraphFailure = 'producer_failed' | TestGraphRefusalCode | 'foreign_graph';
export type GraphLookup =
  | { readonly outcome: 'found'; readonly graph: TestGraph; readonly origin: 'cache' | 'produced' }
  | { readonly outcome: 'failed'; readonly reason: GraphFailure };
export interface GraphRequest {
  readonly key: GraphKey;
  readonly source: TestGraphSource;
  readonly cache: GraphCache | null;
}

function keyRecord(key: GraphKey): GraphKey {
  return {
    tree: key.tree,
    runner: { runner: key.runner.runner, runnerVersion: key.runner.runnerVersion },
    adapter: { name: key.adapter.name, version: key.adapter.version },
    configuration: key.configuration,
    profile: key.profile,
  };
}

/** The file name of the entry of `key`: the SHA-256 of the key's canonical text and `.json`. */
export function graphCacheEntryName(key: GraphKey): string {
  return sha256(canonicalJson(keyRecord(key))) + '.json';
}

function boundTo(graph: TestGraph, key: GraphKey): boolean {
  return (
    graph.tree === key.tree &&
    graph.runner === key.runner.runner &&
    graph.runnerVersion === key.runner.runnerVersion
  );
}
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The bytes of a regular file reached without a link, or `null`. */
function regularFileBytes(file: string): Uint8Array | null {
  const before = lstatSync(file, { throwIfNoEntry: false });
  if (before === undefined || !before.isFile() || before.size > maximumGraphLength) return null;
  const descriptor = openSync(file, 'r');
  try {
    const opened = fstatSync(descriptor);
    // The file opened must be the one looked at: a link put in its place meanwhile is no entry.
    if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev) return null;
    if (opened.size > maximumGraphLength) return null;
    return readFileSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** The graph of the entry of `key`, or `null` when there is no entry for exactly that key. */
function cachedGraph(folder: string, key: GraphKey): TestGraph | null {
  try {
    const bytes = regularFileBytes(join(folder, graphCacheEntryName(key)));
    if (bytes === null) return null;
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const value: unknown = JSON.parse(text);
    if (!isPlainRecord(value) || canonicalJson(value) !== text) return null;
    const keys = Object.keys(value).sort();
    if (keys.join(',') !== 'digest,graph,key,kind,schemaVersion') return null;
    if (value.schemaVersion !== 1 || value.kind !== 'test-graph-cache') return null;
    if (canonicalJson(value.key) !== canonicalJson(keyRecord(key))) return null;
    const graphText = canonicalJson(value.graph);
    // The digest the cache wrote over the graph: an entry altered without it is no entry.
    if (value.digest !== sha256(graphText)) return null;
    const graph = readTestGraph(graphText);
    return boundTo(graph, key) ? graph : null;
  } catch {
    // Unreadable, not UTF-8, not JSON, a refused graph: no entry.
    return null;
  }
}

function storeGraph(folder: string, key: GraphKey, graph: TestGraph): void {
  const name = graphCacheEntryName(key);
  const temporary = join(folder, `${name}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    const entry = {
      schemaVersion: 1,
      kind: 'test-graph-cache',
      key: keyRecord(key),
      graph,
      digest: sha256(testGraphText(graph)),
    };
    writeFileSync(temporary, canonicalJson(entry), { flag: 'wx' });
    renameSync(temporary, join(folder, name));
  } catch {
    // A cache that cannot be written leaves the found graph as it is.
    try {
      rmSync(temporary, { force: true });
    } catch {
      // A temporary file that cannot be removed is never read: its name is no entry name.
    }
  }
}

/**
 * The test graph of `key`: from the cache when an entry for exactly that key is there, else from
 * the source, read exactly, bound to the key's tree and runner, and written as the entry.
 */
export async function graphFor(request: GraphRequest): Promise<GraphLookup> {
  const { key, source, cache } = request;
  if (cache !== null) {
    checkProvenance(cache.candidate, [{ role: 'cache', location: cache.folder }]);
    const cached = cachedGraph(cache.folder, key);
    if (cached !== null) return { outcome: 'found', graph: cached, origin: 'cache' };
  }
  let text: string;
  try {
    text = await source.produce(key.tree);
  } catch {
    return { outcome: 'failed', reason: 'producer_failed' };
  }
  let graph: TestGraph;
  try {
    graph = readTestGraph(text);
  } catch (error) {
    if (error instanceof TestGraphRefusal) return { outcome: 'failed', reason: error.code };
    throw error;
  }
  if (!boundTo(graph, key)) return { outcome: 'failed', reason: 'foreign_graph' };
  if (cache !== null) storeGraph(cache.folder, key, graph);
  return { outcome: 'found', graph, origin: 'produced' };
}
