// Adds read restrictions to the `.claude/settings.json` a team already has. The entries go into its
// text, so every other byte stays: order, indentation, line ends and all other settings.
import { isDeepStrictEqual } from 'node:util';

interface Value {
  readonly start: number;
  readonly end: number;
  readonly entries: readonly Entry[];
}

interface Entry {
  readonly key: string | null;
  readonly start: number;
  readonly value: Value;
}

const token = /"(?:[^"\\]|\\.)*"|[{}[\]:,]|[^\s{}[\]:,"]+/gu;

/** The places of all values in a text that `JSON.parse` accepts. */
function placesIn(text: string): Value {
  const tokens = [...text.matchAll(token)];
  let at = 0;
  const value = (): Value => {
    const { index: start, 0: word } = tokens[at++]!;
    const entries: Entry[] = [];
    if (word !== '{' && word !== '[') return { start, end: start + word.length, entries };
    while (!['}', ']'].includes(tokens[at]![0])) {
      const { index, 0: name } = tokens[at]!;
      if (word === '{') at += 2;
      entries.push({ key: word === '{' ? JSON.parse(name) : null, start: index, value: value() });
      if (tokens[at]![0] === ',') at += 1;
    }
    return { start, end: tokens[at++]!.index + 1, entries };
  };
  return value();
}

/** Appends members to an object or array in the form its last member has. */
function append(
  text: string,
  { start, end, entries }: Value,
  members: readonly { readonly key?: string; readonly value: unknown }[],
): string {
  const last = entries.at(-1);
  const lineOf = (place: number) => text.slice(text.lastIndexOf('\n', place - 1) + 1, place);
  const spread = last ? /^\s*$/u.test(lineOf(last.start)) : text.trim().includes('\n');
  const lineEnd = text.includes('\r\n') ? '\r\n' : '\n';
  const step = /\n([ \t]+)\S/u.exec(text)?.[1] ?? '  ';
  const outer = /^[ \t]*/u.exec(lineOf(start))![0];
  const indent = last && spread ? lineOf(last.start) : outer + step;
  const next = spread ? lineEnd + indent : ' ';
  const added = members.map(({ key, value }) => {
    const written = spread
      ? JSON.stringify(value, null, step).replaceAll('\n', lineEnd + indent)
      : JSON.stringify(value);
    return key === undefined ? written : `${JSON.stringify(key)}: ${written}`;
  });
  if (last)
    return (
      text.slice(0, last.value.end) +
      added.map((member) => `,${next}${member}`).join('') +
      text.slice(last.value.end)
    );
  const inside = added.join(`,${next}`);
  return (
    text.slice(0, start + 1) +
    (spread ? lineEnd + indent + inside + lineEnd + outer : inside) +
    text.slice(end - 1)
  );
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The text with every missing entry of `deny` in `permissions.deny`, or `null` when it is no plain
 * JSON object or keeps its restrictions in another form.
 */
export function withDenied(text: string, deny: readonly string[]): string | null {
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(settings)) return null;
  const permissions = settings['permissions'] ?? {};
  if (!isRecord(permissions) || settings['permissions'] === null) return null;
  const present = permissions['deny'] ?? [];
  if (
    permissions['deny'] === null ||
    !Array.isArray(present) ||
    !present.every((entry) => typeof entry === 'string')
  )
    return null;
  const missing = deny.filter((entry) => !present.includes(entry));
  if (missing.length === 0) return text;
  const root = placesIn(text);
  // `JSON.parse` takes the last of two equal names.
  const named = (value: Value | undefined, name: string) =>
    value?.entries.findLast(({ key }) => key === name)?.value;
  const place = named(root, 'permissions');
  const list = named(place, 'deny');
  const extended = list
    ? append(
        text,
        list,
        missing.map((value) => ({ value })),
      )
    : place
      ? append(text, place, [{ key: 'deny', value: missing }])
      : append(text, root, [{ key: 'permissions', value: { deny: missing } }]);
  const expected = {
    ...settings,
    permissions: { ...permissions, deny: [...present, ...missing] },
  };
  return isDeepStrictEqual(JSON.parse(extended), expected) ? extended : null;
}
