// Inputs of the assignment tests: an in-memory Git object store the router's view reads, a view
// over two small commits, and version-5 configurations built through the real resolver.
import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { resolveConfig } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import { buildView, objectId } from '@temrax/router';
import type { GitObject, ModelProfile, ReviewView } from '@temrax/router';
import type { AssignmentInput, DeclaredAuthor } from '../../src/index.ts';

const bytes = (value: string) => new Uint8Array(Buffer.from(value, 'utf8'));

// A commit of flat files (no folders), stored under the ids Git would give the objects.
function memoryRepository() {
  const store = new Map<string, GitObject>();
  const put = (type: string, content: Uint8Array) => {
    const id = objectId(type, content, 40);
    store.set(id, { type, bytes: content });
    return id;
  };
  const commit = (files: Readonly<Record<string, string>>) => {
    const entries = Object.entries(files)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([name, text]) =>
        Buffer.concat([
          Buffer.from(`100644 ${name}\0`),
          Buffer.from(put('blob', bytes(text)), 'hex'),
        ]),
      );
    const tree = put('tree', Buffer.concat(entries));
    return put(
      'commit',
      bytes(
        `tree ${tree}\nauthor A <a@example.invalid> 0 +0000\ncommitter A <a@example.invalid> 0 +0000\n\nm\n`,
      ),
    );
  };
  const objects = {
    read: async (id: string) => {
      const object = store.get(id);
      if (!object) throw new Error(`missing object ${id}`);
      return object;
    },
  };
  return { objects, commit };
}

const security = {
  exclude: [],
  secretPatterns: [],
  readProfile: { denyPaths: [], allowedTools: [] },
};

const repository = memoryRepository();
export const base = repository.commit({ 'kept.ts': 'export const kept = 1;\n', 'old.ts': 'a\n' });
export const candidate = repository.commit({
  'kept.ts': 'export const kept = 2;\n',
  'new.ts': 'b\n',
});
export const otherCandidate = repository.commit({ 'kept.ts': 'export const kept = 3;\n' });
export const view: ReviewView = await buildView({
  objects: repository.objects,
  base,
  candidate,
  security,
});
export const otherView: ReviewView = await buildView({
  objects: repository.objects,
  base,
  candidate: otherCandidate,
  security,
});
// A pair whose view withholds a file on each side (the fixed exclusions of the router).
const withheldBase = repository.commit({ 'kept.ts': 'export const kept = 1;\n', '.env': 'A=1\n' });
const withheldCandidate = repository.commit({
  'kept.ts': 'export const kept = 2;\n',
  '.env.local': 'B=2\n',
});
export const withheldView: ReviewView = await buildView({
  objects: repository.objects,
  base: withheldBase,
  candidate: withheldCandidate,
  security,
});
export const diff = createHash('sha256').update('the retained diff').digest('hex');

export const profiles = {
  sol: { id: 'sol', provider: 'openai', family: 'gpt', model: 'gpt-6.1-sol', effort: 'xhigh' },
  solHigh: {
    id: 'sol-high',
    provider: 'openai',
    family: 'gpt',
    model: 'gpt-6.1-sol',
    effort: 'high',
  },
  astra: { id: 'astra', provider: 'openai', family: 'gpt', model: 'gpt-6.2-astra', effort: 'high' },
  opus: {
    id: 'opus',
    provider: 'anthropic',
    family: 'claude',
    model: 'claude-opus-5-5',
    effort: 'high',
  },
  fable: {
    id: 'fable',
    provider: 'anthropic',
    family: 'claude',
    model: 'claude-fable-5-2',
    effort: 'high',
  },
} satisfies Record<string, ModelProfile>;

export interface ConfigOptions {
  readonly assignments?: Readonly<Record<string, readonly string[]>>;
  readonly policies?: Readonly<Record<string, string>>;
  readonly familyMode?: 'cross-family' | 'single-family';
  readonly override?: Readonly<Record<string, readonly string[]>>;
  readonly version?: 4 | 5 | 6;
  /** Further sections of the project layer, such as `observation`. */
  readonly sections?: Readonly<Record<string, unknown>>;
}

const toAssignments = (lists: Readonly<Record<string, readonly string[]>>) =>
  Object.entries(lists).map(([role, list]) => ({ role, profiles: list }));

/** A configuration with every profile above, the given role lists and family policies. */
export function configOf(options: ConfigOptions = {}): EffectiveConfig {
  const version = options.version ?? 5;
  const project = {
    schemaVersion: version,
    router: { assignments: toAssignments(options.assignments ?? {}) },
    models: Object.values(profiles),
    ...options.sections,
    ...(version >= 5
      ? {
          review: {
            familyPolicy: Object.entries(options.policies ?? {}).map(([role, policy]) => ({
              role,
              policy,
            })),
            ...(options.familyMode ? { familyMode: options.familyMode } : {}),
          },
        }
      : {}),
  };
  const override = options.override
    ? JSON.stringify({
        schemaVersion: version,
        router: { assignments: toAssignments(options.override) },
      })
    : undefined;
  return resolveConfig({ project: JSON.stringify(project), override });
}

export const author = (family: string, model: string): DeclaredAuthor => ({
  kind: 'author',
  family,
  model,
});
export const coAuthor = (family: string, model: string): DeclaredAuthor => ({
  kind: 'co-author',
  family,
  model,
});
export const writer = (family: string, model: string): DeclaredAuthor => ({
  kind: 'writer',
  family,
  model,
});
export const claudeAuthor = author('claude', 'claude-opus-5-5');

/** An assignment input for `role` over the standard view, authored by a Claude model. */
export function inputOf(fields: Partial<AssignmentInput> = {}): AssignmentInput {
  return {
    role: 'review',
    base,
    candidate,
    diff,
    view,
    authors: { candidate, entries: [claudeAuthor] },
    ...fields,
  };
}
