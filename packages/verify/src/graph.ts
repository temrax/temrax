// The test graph one runner's graph source answers for one tree (REQ-VERIFY-002, claim 4, claim 8
// at the graph boundary): which modules each test loads. It is read exactly: canonical text only,
// every field of its form, every import a module of the graph. Selection reaches through it.
import { Buffer } from 'node:buffer';
import { canonicalJson } from './canonical.ts';

export interface GraphModule {
  readonly path: string;
  /** The modules it loads, each a module of the graph. */
  readonly imports: readonly string[];
  /** `true` when it loads anything the graph cannot name as a module. */
  readonly open: boolean;
}
export interface TestGraph {
  readonly schemaVersion: 1;
  readonly kind: 'test-graph';
  readonly tree: string;
  readonly runner: string;
  readonly runnerVersion: number;
  readonly tests: readonly string[];
  readonly modules: readonly GraphModule[];
  /**
   * The paths that decide how the runner finds and loads its tests (its configuration and what that
   * loads, manifests, lock files, compiler settings): a change to one narrows nothing.
   */
  readonly configuration: readonly string[];
}

export type TestGraphRefusalCode = 'invalid_json' | 'invalid_document' | 'unsupported_version';
export class TestGraphRefusal extends Error {
  readonly code: TestGraphRefusalCode;
  constructor(code: TestGraphRefusalCode) {
    super(code);
    this.name = 'TestGraphRefusal';
    this.code = code;
  }
}

/** At most 32 MiB of text: a graph is never larger. */
export const maximumGraphLength = 32 * 1024 * 1024;
const maximumModules = 262144;
const objectId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const identifier = /^[a-z][a-z0-9_-]{0,63}$/u;
// The record path form of `@temrax/schema/verify`.
const recordPath =
  /^(?=.{1,1024}$)(?!\.\.?(?:\/|$))[^\u0000-\u001f\u007f/\\:*?"<>|]+(?:\/(?!\.\.?(?:\/|$))[^\u0000-\u001f\u007f/\\:*?"<>|]+)*$/u;

function invalidUnless(condition: boolean): asserts condition {
  if (!condition) throw new TestGraphRefusal('invalid_document');
}
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function hasExactly(record: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(record).sort();
  return own.length === keys.length && [...keys].sort().every((key, index) => own[index] === key);
}
export function isGraphPath(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && recordPath.test(value);
}
/** Strictly ascending by UTF-16 code units: sorted and without repetition. */
function ascending(values: readonly string[]): boolean {
  return values.every((value, index) => index === 0 || values[index - 1]! < value);
}
function pathList(value: unknown): readonly string[] {
  invalidUnless(Array.isArray(value) && value.every(isGraphPath) && ascending(value));
  return value;
}

/**
 * Reads a test graph from its text. Refuses `invalid_json` for text that is not JSON,
 * `unsupported_version` for another integer version, and `invalid_document` for anything else
 * that is not exactly a graph of version 1 in its canonical text.
 */
export function readTestGraph(text: string): TestGraph {
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maximumGraphLength)
    throw new TestGraphRefusal('invalid_document');
  // A byte-order mark is no part of canonical text.
  if (text.startsWith('\uFEFF')) throw new TestGraphRefusal('invalid_document');
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new TestGraphRefusal('invalid_json');
  }
  invalidUnless(isPlainRecord(value));
  const version = value.schemaVersion;
  invalidUnless(typeof version === 'number' && Number.isSafeInteger(version) && version >= 1);
  if (version !== 1) throw new TestGraphRefusal('unsupported_version');
  // Exactly the canonical text: no white space, no byte-order mark, no repeated key, sorted keys.
  let canonical: string;
  try {
    canonical = canonicalJson(value);
  } catch {
    throw new TestGraphRefusal('invalid_document');
  }
  invalidUnless(canonical === text);
  invalidUnless(
    hasExactly(value, [
      'configuration',
      'kind',
      'modules',
      'runner',
      'runnerVersion',
      'schemaVersion',
      'tests',
      'tree',
    ]),
  );
  invalidUnless(value.kind === 'test-graph');
  invalidUnless(typeof value.tree === 'string' && objectId.test(value.tree));
  invalidUnless(typeof value.runner === 'string' && identifier.test(value.runner));
  const runnerVersion = value.runnerVersion;
  invalidUnless(
    typeof runnerVersion === 'number' &&
      Number.isSafeInteger(runnerVersion) &&
      runnerVersion >= 1 &&
      runnerVersion <= 2147483647,
  );
  const tests = pathList(value.tests);
  const configuration = pathList(value.configuration);
  invalidUnless(Array.isArray(value.modules) && value.modules.length <= maximumModules);
  const modules: GraphModule[] = [];
  for (const entry of value.modules as unknown[]) {
    invalidUnless(isPlainRecord(entry) && hasExactly(entry, ['imports', 'open', 'path']));
    invalidUnless(isGraphPath(entry.path) && typeof entry.open === 'boolean');
    modules.push({ path: entry.path, imports: pathList(entry.imports), open: entry.open });
  }
  invalidUnless(ascending(modules.map((module) => module.path)));
  const known = new Set(modules.map((module) => module.path));
  invalidUnless(tests.every((test) => known.has(test)));
  invalidUnless(modules.every((module) => module.imports.every((path) => known.has(path))));
  return {
    schemaVersion: 1,
    kind: 'test-graph',
    tree: value.tree,
    runner: value.runner,
    runnerVersion,
    tests,
    modules,
    configuration,
  };
}

/** The canonical text of a graph, as a graph source writes it. */
export function testGraphText(graph: TestGraph): string {
  return canonicalJson(graph);
}

/** What a test reaches: every module it loads, transitively, itself included. */
export interface Reach {
  readonly modules: ReadonlySet<string>;
  /** `true` when an open module or a module outside the tree is among them. */
  readonly open: boolean;
}

/**
 * The reach of each test of the graphs, over the union of their imports. A module that is not a
 * path of the tree (`inTree` false) counts as open: a change of its sources would not name it.
 */
export function reachOfTests(
  graphs: readonly TestGraph[],
  inTree: (path: string) => boolean,
): ReadonlyMap<string, Reach> {
  const imports = new Map<string, Set<string>>();
  const open = new Set<string>();
  for (const graph of graphs)
    for (const module of graph.modules) {
      const known = imports.get(module.path) ?? new Set<string>();
      for (const path of module.imports) known.add(path);
      imports.set(module.path, known);
      if (module.open || !inTree(module.path)) open.add(module.path);
    }
  const reach = new Map<string, Reach>();
  for (const test of graphs.flatMap((graph) => graph.tests)) {
    if (reach.has(test)) continue;
    const seen = new Set<string>([test]);
    const pending = [test];
    while (pending.length > 0) {
      const module = pending.pop()!;
      for (const next of imports.get(module) ?? [])
        if (!seen.has(next)) {
          seen.add(next);
          pending.push(next);
        }
    }
    reach.set(test, { modules: seen, open: [...seen].some((module) => open.has(module)) });
  }
  return reach;
}
