// Changes values in a JSON text and leaves every other byte as it is: a person wrote this file, and
// its Git difference should show the change alone. Pure. The caller has parsed the text already.
import { isDeepStrictEqual } from 'node:util';

type Container = Readonly<Record<string, unknown>> | readonly unknown[];
const isContainer = (value: unknown): value is Container =>
  typeof value === 'object' && value !== null;
const sameKind = (a: unknown, b: unknown): boolean =>
  isContainer(a) && isContainer(b) && Array.isArray(a) === Array.isArray(b);

/** What an entry of a list is about: its id, agent/role (with client or author) or provider. */
function nameOf(entry: unknown): string {
  const { id, agent, role, client, provider, family, model } = (entry ?? {}) as Readonly<
    Record<string, unknown>
  >;
  if (typeof agent === 'string' && typeof client === 'string') return `${agent}@${client}`;
  if (typeof role === 'string' && typeof client === 'string') return `${role}@${client}`;
  // A role has one list for each author.
  const author = family === undefined ? model && `model ${model}` : `family ${family}`;
  const name = id ?? agent ?? (role && author ? `${role}, ${author}` : (role ?? provider));
  return typeof name === 'string' ? name : JSON.stringify(entry);
}

const entriesOf = (value: Container): (readonly [string, unknown])[] =>
  Array.isArray(value)
    ? value.map((entry) => [nameOf(entry), entry] as const)
    : Object.entries(value);

const skipSpace = (text: string, at: number) => at + /^\s*/u.exec(text.slice(at))![0].length;

/** Where the value that starts at `at` ends. */
function endOfValue(text: string, at: number): number {
  const token = /"(?:[^"\\]|\\.)*"|[{}[\]]|[^\s,:"{}[\]]+/gu;
  token.lastIndex = at;
  let depth = 0;
  for (let match = token.exec(text); match; match = token.exec(text)) {
    if (/^[{[]$/u.test(match[0])) depth += 1;
    else if (/^[}\]]$/u.test(match[0])) depth -= 1;
    if (depth === 0) return token.lastIndex;
  }
  throw new Error('the text is no JSON value');
}

interface Part {
  readonly name: string;
  readonly start: number;
  /** Behind the key of an object member; the same as `start` in a list. */
  readonly value: number;
  readonly end: number;
}

function partsOf(text: string): Part[] {
  const isList = text.trimStart().startsWith('[');
  const parts: Part[] = [];
  let at = skipSpace(text, text.indexOf(isList ? '[' : '{') + 1);
  while (!/[}\]]/u.test(text[at]!)) {
    if (text[at] === ',') at = skipSpace(text, at + 1);
    const start = at;
    const keyEnd = endOfValue(text, start);
    const value = isList ? start : skipSpace(text, skipSpace(text, keyEnd) + 1);
    const end = isList ? keyEnd : endOfValue(text, value);
    const first: unknown = JSON.parse(text.slice(start, keyEnd));
    parts.push({ name: isList ? nameOf(first) : String(first), start, value, end });
    at = skipSpace(text, end);
  }
  return parts;
}

/** One entry in the form of a list that stands on one line. */
function inline(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(inline).join(', ')}]`;
  if (!isContainer(value)) return JSON.stringify(value);
  const members = Object.entries(value).map(
    ([key, own]) => `${JSON.stringify(key)}: ${inline(own)}`,
  );
  return members.length === 0 ? '{}' : `{ ${members.join(', ')} }`;
}

interface Layout {
  readonly newline: string;
  readonly unit: string;
}

const print = (value: unknown, { newline, unit }: Layout, depth: number) =>
  JSON.stringify(value, null, unit).replaceAll('\n', newline + unit.repeat(depth));

function editValue(
  text: string,
  before: unknown,
  after: unknown,
  layout: Layout,
  depth: number,
): string {
  if (isDeepStrictEqual(before, after)) return text;
  if (!sameKind(before, after)) return print(after, layout, depth);
  const old = new Map(entriesOf(before as Container));
  const entries = entriesOf(after as Container);
  const parts = partsOf(text);
  if (entries.length === 0 || parts.length === 0) return print(after, layout, depth);
  // What stands on one line stays on it.
  const isOneLine = !text.trim().includes('\n');
  const separator = isOneLine ? ', ' : `,${layout.newline}${layout.unit.repeat(depth + 1)}`;
  const edited = entries.map(([name, value], place) => {
    const index = parts.findIndex((part) => part.name === name);
    const part = parts[index];
    const gap = index > 0 ? text.slice(parts[index - 1]!.end, part!.start) : separator;
    const key = Array.isArray(after) ? '' : `${JSON.stringify(name)}: `;
    const own = part
      ? text.slice(part.start, part.value) +
        editValue(text.slice(part.value, part.end), old.get(name), value, layout, depth + 1)
      : key + (isOneLine ? inline(value) : print(value, layout, depth + 1));
    return (place === 0 ? '' : gap) + own;
  });
  return text.slice(0, parts[0]!.start) + edited.join('') + text.slice(parts.at(-1)!.end);
}

/** The text of a JSON object with the values of `after`. Only a text on one line is laid out anew unless `keepOneLine` is set. */
export function editJson(
  text: string,
  after: Readonly<Record<string, unknown>>,
  options: { readonly keepOneLine?: boolean } = {},
): string {
  const newline = text.includes('\r\n') ? '\r\n' : '\n';
  // The members of the file stand furthest left.
  const [unit] = [...text.matchAll(/^([ \t]+)"/gmu)]
    .map(([, indent]) => indent!)
    .sort((a, b) => a.length - b.length);
  const edited =
    !options.keepOneLine && unit === undefined && !text.trim().includes('\n')
      ? print(after, { newline, unit: '  ' }, 0) + newline
      : editValue(text, JSON.parse(text), after, { newline, unit: unit ?? '' }, 0);
  if (!isDeepStrictEqual(JSON.parse(edited), after)) throw new Error('the edited text differs');
  return edited;
}

/** Every difference between two JSON values, one per line: `- <place> <value>` or `+ …`. */
export function changesOf(before: unknown, after: unknown, place = ''): string[] {
  if (isDeepStrictEqual(before, after)) return [];
  const whole = [
    ...(before === undefined ? [] : [`- ${place} ${JSON.stringify(before)}`]),
    ...(after === undefined ? [] : [`+ ${place} ${JSON.stringify(after)}`]),
  ];
  const [old, now] = [before ?? after, after ?? before];
  if (!sameKind(old, now)) return whole;
  const maps = [before, after].map((value) => new Map(isContainer(value) ? entriesOf(value) : []));
  const inList = Array.isArray(now);
  const lines = [...new Set(maps.flatMap((map) => [...map.keys()]))].flatMap((name) => {
    const [from, to] = maps.map((map) => map.get(name));
    // A new or removed entry of a list is shown as a whole.
    if (inList && (from === undefined || to === undefined))
      return from === undefined
        ? [`+ ${place} ${JSON.stringify(to)}`]
        : [`- ${place} ${JSON.stringify(from)}`];
    return changesOf(from, to, inList ? `${place}[${name}]` : place ? `${place}.${name}` : name);
  });
  // The entries are the same in another order, or the value is empty.
  return lines.length > 0 ? lines : whole;
}
