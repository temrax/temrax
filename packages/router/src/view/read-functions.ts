import { Buffer } from 'node:buffer';
import type { ReadFunctions } from '../providers/openai-responses-api.ts';
import { MAX_LINE_BYTES } from './release-rules.ts';
import { baseOnlyView, SIDES } from './view.ts';
import type { Change, ReleasedFile, ReviewView, Side } from './view.ts';

// The largest answer of one call. A longer answer stops at a whole line and ends with a visible
// marker naming the argument that continues it; a released line is never longer than
// MAX_LINE_BYTES, so every page holds at least one line and nothing becomes unreachable.
export const MAX_ANSWER_BYTES = 256 * 1024;
const MAX_QUERY_CHARACTERS = 200;
export const NO_FINAL_NEWLINE = '\\ No newline at end of file';

const commitParameter = {
  type: 'string',
  enum: ['candidate', 'base'],
  description: 'The commit side, candidate by default.',
};
const startParameter = {
  type: 'integer',
  description: 'The 0-based entry to start from, given by a previous answer that continues.',
};

const DEFINITIONS = [
  {
    type: 'function',
    name: 'list_files',
    description: 'List the released files of one side whose path starts with prefix.',
    parameters: {
      type: 'object',
      properties: {
        prefix: { type: 'string', description: 'Path prefix, empty for all.' },
        commit: commitParameter,
        start: startParameter,
      },
      required: ['prefix'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'read_file',
    description: 'Read a released file of one side with 1-based line numbers.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Exact path as listed, no normalization.' },
        commit: commitParameter,
        start_line: { type: 'integer' },
        end_line: { type: 'integer' },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'search_code',
    description: 'Find lines of released files of one side that contain query literally.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '1 to 200 characters, matched literally.' },
        prefix: { type: 'string', description: 'Path prefix, empty for all.' },
        commit: commitParameter,
        start: startParameter,
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    type: 'function',
    name: 'read_diff',
    description:
      'Without path: the commit pair, the change list and every omission. With path: the diff of that changed path.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Exact changed path.' },
        start: startParameter,
      },
      required: [],
      additionalProperties: false,
    },
  },
] as const;

export const READ_FUNCTION_NAMES: readonly string[] = DEFINITIONS.map(
  (definition) => definition.name,
);

// Answers that refuse a call never echo the call's arguments or any content.
const refuse = (reason: string) => `refused: ${reason}`;

// The lines from `start` that fit into one answer, then a marker if any are left.
function page(
  lines: readonly string[],
  start: number,
  continueWith: (next: number) => string,
): string {
  const taken: string[] = [];
  let bytes = 0;
  let next = start;
  for (; next < lines.length; next += 1) {
    const size = Buffer.byteLength(lines[next]!) + 1;
    if (taken.length > 0 && bytes + size > MAX_ANSWER_BYTES - 128) break;
    taken.push(lines[next]!);
    bytes += size;
  }
  if (next < lines.length) taken.push(`[continues: call again with ${continueWith(next)}]`);
  return taken.join('\n');
}

const SIGNS = { added: 'A', deleted: 'D', modified: 'M' } as const;

function changeLine(change: Change): string {
  const withheld = SIDES.filter((side) => change[side] !== null && change[side] !== 'released').map(
    (side) => `${side} ${change[side]}`,
  );
  return `${SIGNS[change.status]} ${change.path}${withheld.length ? ` (withheld: ${withheld.join(', ')})` : ''}`;
}

// The commit pair, the change list with withheld sides and every omission: `read_diff` without a
// path, and the head of the checkout's `changes.txt`.
export function changeListLines(view: ReviewView): string[] {
  return [
    `view ${view.sha256}`,
    `base ${view.base}`,
    ...(baseOnlyView(view) ? [] : [`candidate ${view.candidate}`]),
    '',
    'changes:',
    ...view.changes.map(changeLine),
    '',
    'omissions:',
    ...view.omissions.map((omission) => `${omission.item} (${omission.reason})`),
    ...(view.listingDigest === undefined || view.listing === undefined
      ? []
      : [
          '',
          `listing: ${view.listingDigest} (base ${view.listing.base.length}, candidate ${view.listing.candidate.length} unloaded paths, listing.txt in the checkout only)`,
        ]),
  ];
}

/** The checkout's `listing.txt`: canonical filtered paths whose SHA-256 equals `listingDigest`. */
export function listingText(view: ReviewView): string {
  if (view.listing === undefined || view.listingDigest === undefined) return '';
  return SIDES.flatMap((side) => view.listing![side].map((path) => `${side}:${path}`)).join('\n');
}

// The checkout's `changes.txt`: the change list, then every released diff.
export function changesText(view: ReviewView): string {
  return [
    ...changeListLines(view),
    '',
    ...view.changes.flatMap((change) => (change.diff === null ? [] : [change.diff])),
  ].join('\n');
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const isStart = (value: unknown): value is number | undefined =>
  value === undefined || (Number.isSafeInteger(value) && (value as number) >= 0);

// The read functions over one view, limited to the names the read profile allows. They hold no
// file system handle: every answer comes from the view's released texts by exact lookup, so no
// path outside the view can be reached.
export function readFunctions(
  view: ReviewView,
  allowed: readonly string[] = READ_FUNCTION_NAMES,
): ReadFunctions {
  const byPath = Object.fromEntries(
    SIDES.map((side) => [side, new Map(view.files[side].map((file) => [file.path, file]))]),
  ) as Record<Side, Map<string, ReleasedFile>>;
  const changes = new Map(view.changes.map((change) => [change.path, change]));
  const side = (value: unknown): Side | null =>
    value === undefined || value === 'candidate' ? 'candidate' : value === 'base' ? 'base' : null;
  const prefixOf = (value: unknown): string | null =>
    value === undefined ? '' : typeof value === 'string' ? value : null;

  const handlers: Record<string, (args: Record<string, unknown>) => string> = {
    list_files(args) {
      const commit = side(args.commit);
      const prefix = prefixOf(args.prefix);
      if (commit === null || prefix === null || !isStart(args.start))
        return refuse('invalid arguments');
      const paths = view.files[commit]
        .map((file) => file.path)
        .filter((path) => path.startsWith(prefix));
      if (paths.length === 0) return '(no files)';
      return page(paths, args.start ?? 0, (next) => `start=${next}`);
    },
    read_file(args) {
      const commit = side(args.commit);
      if (commit === null || typeof args.path !== 'string') return refuse('invalid arguments');
      const file = byPath[commit].get(args.path);
      if (!file) return refuse('not a released file of this side');
      if (file.text === '') return '(empty file)';
      const lines = file.text.split('\n');
      if (lines.at(-1) === '') lines.pop();
      const first = args.start_line ?? 1;
      const last = args.end_line ?? lines.length;
      if (
        !Number.isSafeInteger(first) ||
        !Number.isSafeInteger(last) ||
        (first as number) < 1 ||
        (last as number) < (first as number) ||
        (first as number) > lines.length
      )
        return refuse('invalid line range');
      const end = Math.min(last as number, lines.length);
      const numbered = lines.slice(0, end).map((line, index) => `${index + 1}: ${line}`);
      // A last line without a final newline is marked, so the answer keeps every byte of the file.
      if (end === lines.length && !file.text.endsWith('\n'))
        numbered[end - 1] = `${numbered[end - 1]}\n${NO_FINAL_NEWLINE}`;
      return page(numbered, (first as number) - 1, (next) => `start_line=${next + 1}`);
    },
    search_code(args) {
      const commit = side(args.commit);
      const prefix = prefixOf(args.prefix);
      const { query } = args;
      if (commit === null || prefix === null || !isStart(args.start))
        return refuse('invalid arguments');
      if (typeof query !== 'string' || query.length < 1 || query.length > MAX_QUERY_CHARACTERS)
        return refuse('query must have 1 to 200 characters');
      const hits: string[] = [];
      for (const file of view.files[commit]) {
        if (!file.path.startsWith(prefix)) continue;
        file.text.split('\n').forEach((line, index) => {
          if (line.includes(query)) hits.push(`${file.path}:${index + 1}: ${line}`);
        });
      }
      if (hits.length === 0) return '(no hits)';
      return page(hits, args.start ?? 0, (next) => `start=${next}`);
    },
    read_diff(args) {
      if (!isStart(args.start)) return refuse('invalid arguments');
      if (args.path === undefined)
        return page(changeListLines(view), args.start ?? 0, (next) => `start=${next}`);
      if (typeof args.path !== 'string') return refuse('invalid arguments');
      const change = changes.get(args.path);
      if (!change) return refuse('not a changed path');
      if (change.diff === null) return refuse('a side of this change is withheld');
      return page(
        change.diff.replace(/\n$/u, '').split('\n'),
        args.start ?? 0,
        (next) => `start=${next}`,
      );
    },
  };

  const names = READ_FUNCTION_NAMES.filter((name) => allowed.includes(name));
  return {
    definitions: DEFINITIONS.filter((definition) => names.includes(definition.name)),
    call(name, rawArguments) {
      const handler = names.includes(name) ? handlers[name] : undefined;
      if (!handler) return refuse('unknown function');
      let args: unknown;
      try {
        args = rawArguments === '' ? {} : JSON.parse(rawArguments);
      } catch {
        return refuse('invalid arguments');
      }
      return isRecord(args) ? handler(args) : refuse('invalid arguments');
    },
  };
}

// Line length bound used by the view (re-exported for the checkout and tests).
export { MAX_LINE_BYTES };
