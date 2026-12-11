// The invariant of the project's data release (REQ-SEC-003): a release only narrows. Over generated
// commit pairs, whose path sets hold case collisions, files the global rules withhold (fixed and
// configured exclusions, an unsafe name, binary content) and changes on both sides, and over releases
// with every choice of sides and provider exclusions: every file a provider's view releases is
// released by the global view with the same content, and every diff it shows is the global view's.
// The twin is the old order, the provider's exclusions merged into the global ones before the
// case-collision check; the same check finds inputs where it releases more.
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderRelease } from '@temrax/schema/config';
import { buildView, releasedSecurity } from '../src/index.ts';
import type { ReviewView, SecurityRules } from '../src/index.ts';
import { memoryObjects } from './support/objects.ts';

/** The global rules of this test: one configured exclusion; the fixed ones apply as always. */
const GLOBAL = { exclude: ['vendor/**'], secretPatterns: [] as string[] };

/** Paths the generator draws from: case collisions, withheld files and ordinary ones. */
const PATHS: readonly string[] = [
  'src/a.ts',
  'src/A.ts',
  'Src/b.ts',
  'docs/guide.md',
  'DOCS/extra.md',
  'docs',
  'lib/x.ts',
  'LIB/y.ts',
  'notes.md',
  'NOTES.md',
  '.env',
  'keys/server.pem',
  'id_rsa',
  'vendor/lib.js',
  'con.txt',
  'bin/blob.dat',
];

const RELEASES: readonly Omit<ProviderRelease, 'provider' | 'operations' | 'attachments'>[] = [
  { sides: ['base', 'candidate'] },
  { sides: ['candidate'] },
  { sides: ['base'] },
  { sides: ['base', 'candidate'], exclude: ['src/a.ts'] },
  { sides: ['base', 'candidate'], exclude: ['src'] },
  { sides: ['base', 'candidate'], exclude: ['**/*.md'] },
  { sides: ['base', 'candidate'], exclude: ['notes.md', 'lib/**'] },
  { sides: ['candidate'], exclude: ['Src/**', 'docs'] },
  { sides: ['base'], exclude: ['LIB'] },
  { sides: ['base', 'candidate'], exclude: ['nothing-here/**'] },
];

/** A small deterministic generator, so every run checks the same inputs. */
function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function contentOf(path: string, version: number): string {
  if (path === 'bin/blob.dat') return `binary\u0000${version}`;
  return `content of ${path}, version ${version}\n`;
}

/** One side's files: a random subset of the paths, each at version 1 or 2. */
function sideFiles(next: () => number): Record<string, string> {
  const files: Record<string, string> = {};
  for (const path of PATHS) {
    // A path and a directory of the same name cannot both stand in one tree.
    if (path === 'docs' && Object.keys(files).some((name) => name.startsWith('docs/'))) continue;
    if (path.startsWith('docs/') && 'docs' in files) continue;
    if (next() < 0.55) files[path] = contentOf(path, next() < 0.5 ? 1 : 2);
  }
  return files;
}

const PAIRS = 40;

interface Pair {
  readonly objects: ReturnType<typeof memoryObjects>;
  readonly base: string;
  readonly candidate: string;
}

function pairs(): Pair[] {
  const next = generator(20261211);
  return Array.from({ length: PAIRS }, () => {
    const objects = memoryObjects();
    return {
      objects,
      base: objects.commit(sideFiles(next)),
      candidate: objects.commit(sideFiles(next)),
    };
  });
}

const view = (pair: Pair, security: SecurityRules): Promise<ReviewView> =>
  buildView({ objects: pair.objects, base: pair.base, candidate: pair.candidate, security });

/** What a narrowed view releases beyond the global view: files and diffs, one line each. */
function beyond(global: ReviewView, narrowed: ReviewView): string[] {
  const extra: string[] = [];
  for (const side of ['base', 'candidate'] as const) {
    const allowed = new Set(global.files[side].map((file) => `${file.path} ${file.sha256}`));
    for (const file of narrowed.files[side])
      if (!allowed.has(`${file.path} ${file.sha256}`)) extra.push(`${side}:${file.path}`);
  }
  const globalDiffs = new Map(global.changes.map((change) => [change.path, change.diff]));
  for (const change of narrowed.changes)
    if (change.diff !== null && globalDiffs.get(change.path) !== change.diff)
      extra.push(`diff:${change.path}`);
  return extra;
}

const releaseOf = (entry: (typeof RELEASES)[number]): ProviderRelease => ({
  provider: 'openai',
  operations: ['review'],
  attachments: false,
  ...entry,
});

test(`a provider's view never releases more than the global view: ${PAIRS} generated pairs, ${RELEASES.length} releases`, async () => {
  let checked = 0;
  let narrowedSomething = 0;
  for (const pair of pairs()) {
    const global = await view(pair, GLOBAL);
    for (const entry of RELEASES) {
      const narrowed = await view(pair, releasedSecurity(GLOBAL, releaseOf(entry)));
      assert.deepEqual(beyond(global, narrowed), [], JSON.stringify(entry));
      checked += 1;
      if (
        narrowed.files.base.length + narrowed.files.candidate.length <
        global.files.base.length + global.files.candidate.length
      )
        narrowedSomething += 1;
    }
  }
  assert.equal(checked, PAIRS * RELEASES.length);
  // The inputs exercise the rule: many releases withhold files the global view releases.
  assert.ok(narrowedSomething > checked / 4, `${narrowedSomething} of ${checked} narrowed`);
});

test('twin: the old order, provider exclusions merged into the global ones, releases more on some generated pairs', async () => {
  const widened: string[] = [];
  for (const pair of pairs()) {
    const global = await view(pair, GLOBAL);
    for (const entry of RELEASES) {
      if (entry.exclude === undefined) continue;
      const merged: SecurityRules = {
        exclude: [...GLOBAL.exclude, ...entry.exclude],
        secretPatterns: GLOBAL.secretPatterns,
        sides: [...entry.sides],
      };
      widened.push(...beyond(global, await view(pair, merged)));
    }
  }
  assert.ok(widened.length > 0, 'the old order released nothing more');
});
