// The caller's values, read exactly once into a plain copy: each field once, each list by index up
// to its bound, so no getter, iterator or hole decides one check and another answer. Every check
// after this module and the answer read the copy only. The forms are those of the governance
// records the verdict binding is written in.
import type { DeclaredAuthor, ReviewedModel } from './types.ts';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const IDENTIFIER = /^[a-z][a-z0-9_-]{0,63}$/u;
const MODEL = /^[^\u0000-\u001f\u007f]{1,256}$/u;
const AUTHOR_KINDS: readonly string[] = ['author', 'co-author', 'writer'];
/** The most author entries the verdict binding holds. */
export const MAX_AUTHORS = 64;
/** The most scope items copied; a router view holds at most 50,000 entries a side. */
export const MAX_SCOPE_ITEMS = 1_048_576;

const isText = (value: unknown, form: RegExp): value is string =>
  typeof value === 'string' && form.test(value);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The named fields of a record, each read once; null for anything but a record. */
export function copyFields(
  value: unknown,
  fields: readonly string[],
): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const copy: Record<string, unknown> = {};
  for (const field of fields) copy[field] = value[field];
  return copy;
}

/**
 * The elements of a list by index, a hole as `undefined`, never through its iterator; null for
 * anything but a list, or a list longer than `bound`.
 */
export function copyList(value: unknown, bound: number): unknown[] | null {
  if (!Array.isArray(value)) return null;
  const length: unknown = value.length;
  if (typeof length !== 'number' || length > bound) return null;
  const copy: unknown[] = [];
  for (let index = 0; index < length; index += 1) copy.push(value[index]);
  return copy;
}

/** What the caller passed, each field read once; a value that is no object has no field. */
export interface CallerInput {
  readonly role: unknown;
  readonly base: unknown;
  readonly candidate: unknown;
  readonly diff: unknown;
  readonly view: unknown;
  readonly scope: unknown;
  readonly authors: unknown;
  readonly firstReview: unknown;
}

export function readInput(input: unknown): CallerInput {
  const field = isRecord(input) ? (name: string) => input[name] : () => undefined;
  return {
    role: field('role'),
    base: field('base'),
    candidate: field('candidate'),
    diff: field('diff'),
    view: field('view'),
    scope: field('scope'),
    authors: field('authors'),
    firstReview: field('firstReview'),
  };
}

/** The input in its forms; `view` is still to be checked against the router. */
export interface CheckedInput {
  readonly base: string;
  readonly candidate: string;
  readonly diff: string;
  readonly view: unknown;
  /** Absent: the view's changed items. */
  readonly scope: readonly string[] | undefined;
  readonly authors: { readonly candidate: string; readonly entries: readonly DeclaredAuthor[] };
  readonly firstReview: ReviewedModel | null;
}

function copyAuthor(value: unknown): DeclaredAuthor | null {
  const entry = copyFields(value, ['kind', 'family', 'model']);
  if (
    entry === null ||
    typeof entry.kind !== 'string' ||
    !AUTHOR_KINDS.includes(entry.kind) ||
    !isText(entry.family, IDENTIFIER) ||
    !isText(entry.model, MODEL)
  )
    return null;
  return { kind: entry.kind as DeclaredAuthor['kind'], family: entry.family, model: entry.model };
}

function copyAuthors(value: unknown): CheckedInput['authors'] | string {
  const declaration = copyFields(value, ['candidate', 'entries']);
  if (declaration === null || !isText(declaration.candidate, OBJECT_ID)) return 'authors.candidate';
  const listed = copyList(declaration.entries, MAX_AUTHORS);
  if (listed === null || listed.length < 1) return 'authors.entries';
  const entries = listed.map(copyAuthor);
  if (entries.some((entry) => entry === null)) return 'authors.entries';
  return { candidate: declaration.candidate, entries: entries as DeclaredAuthor[] };
}

function copyScope(value: unknown): readonly string[] | undefined | null {
  if (value === undefined) return undefined;
  const items = copyList(value, MAX_SCOPE_ITEMS);
  return items !== null && items.every((item) => typeof item === 'string')
    ? (items as string[])
    : null;
}

function copyFirstReview(value: unknown): ReviewedModel | null | undefined {
  if (value === undefined || value === null) return null;
  const copy = copyFields(value, ['family', 'model']);
  return copy !== null && isText(copy.family, IDENTIFIER) && isText(copy.model, MODEL)
    ? { family: copy.family, model: copy.model }
    : undefined;
}

/** The checked copy of `read`, or the first field outside its form. */
export function checkInput(read: CallerInput): CheckedInput | { readonly field: string } {
  const { base, candidate, diff } = read;
  if (!isText(base, OBJECT_ID)) return { field: 'base' };
  if (!isText(candidate, OBJECT_ID) || candidate.length !== base.length)
    return { field: 'candidate' };
  if (!isText(diff, DIGEST)) return { field: 'diff' };
  const scope = copyScope(read.scope);
  if (scope === null) return { field: 'scope' };
  const authors = copyAuthors(read.authors);
  if (typeof authors === 'string') return { field: authors };
  const firstReview = copyFirstReview(read.firstReview);
  if (firstReview === undefined) return { field: 'firstReview' };
  return { base, candidate, diff, view: read.view, scope, authors, firstReview };
}
