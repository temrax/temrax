// The forms of the assignment's inputs, those of the governance records the verdict binding is
// written in: a value outside its form closes the path before any other check reads it.
import type { AssignmentInput } from './types.ts';

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const DIGEST = /^[0-9a-f]{64}$/u;
const IDENTIFIER = /^[a-z][a-z0-9_-]{0,63}$/u;
const MODEL = /^[^\u0000-\u001f\u007f]{1,256}$/u;
const AUTHOR_KINDS: readonly string[] = ['author', 'co-author', 'writer'];
/** The most author entries the verdict binding holds. */
export const MAX_AUTHORS = 64;

const isText = (value: unknown, form: RegExp): value is string =>
  typeof value === 'string' && form.test(value);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isReviewedModel(value: unknown): boolean {
  return isRecord(value) && isText(value.family, IDENTIFIER) && isText(value.model, MODEL);
}

function isAuthorEntry(value: unknown): boolean {
  return (
    isRecord(value) &&
    typeof value.kind === 'string' &&
    AUTHOR_KINDS.includes(value.kind) &&
    isText(value.family, IDENTIFIER) &&
    isText(value.model, MODEL)
  );
}

// Every element of a list, a hole of a sparse list as `undefined`: `every` and `some` skip holes,
// so a list with one would pass a check its later readers then trip over.
const elements = (list: readonly unknown[]): unknown[] => Array.from(list);

/** The first field of `input` outside its form, or null when every field has its form. */
export function malformedField(input: AssignmentInput): string | null {
  const { base, candidate, diff, scope, authors, firstReview } = input;
  if (!isText(base, OBJECT_ID)) return 'base';
  if (!isText(candidate, OBJECT_ID) || candidate.length !== base.length) return 'candidate';
  if (!isText(diff, DIGEST)) return 'diff';
  if (
    scope !== undefined &&
    (!Array.isArray(scope) || elements(scope).some((item) => typeof item !== 'string'))
  )
    return 'scope';
  if (!isRecord(authors) || !isText(authors.candidate, OBJECT_ID)) return 'authors.candidate';
  const entries: unknown = authors.entries;
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > MAX_AUTHORS)
    return 'authors.entries';
  if (!elements(entries).every(isAuthorEntry)) return 'authors.entries';
  if (firstReview !== undefined && firstReview !== null && !isReviewedModel(firstReview))
    return 'firstReview';
  return null;
}
