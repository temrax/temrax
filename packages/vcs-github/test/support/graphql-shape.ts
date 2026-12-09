// The answer GitHub gives for a GraphQL text, built from the text's own selection: every field it
// selects and no other. A reader that reads a field the text does not select fails on such an
// answer, and an exact reader refuses it when the text selects a field the reader does not read.
// So a test that reads it ties the text to its reader. Arguments and variables are skipped, the
// fields of an inline fragment join its parent, and `nodes` is a list of one object.

/** The fields a selection set names, each with its own selection, or `null` for a leaf. */
export type Selection = ReadonlyMap<string, Selection | null>;

const TOKEN = /\.\.\.|"(?:[^"\\]|\\.)*"|\$?[A-Za-z_][A-Za-z0-9_]*|[{}():!,[\]=]/gu;

/** The selection of the one operation in `text` (`query` or `mutation`). */
export function selectionOf(text: string): Selection {
  const tokens = text.match(TOKEN) ?? [];
  let at = 0;
  const expect = (token: string) => {
    if (tokens[at] !== token) throw new Error(`expected ${token} at token ${at} of the text`);
    at += 1;
  };
  const skipArguments = () => {
    if (tokens[at] !== '(') return;
    for (let depth = 0; ;) {
      const token = tokens[at++];
      if (token === undefined) throw new Error('unclosed arguments');
      if (token === '(') depth += 1;
      else if (token === ')' && (depth -= 1) === 0) return;
    }
  };
  const set = (): Map<string, Selection | null> => {
    expect('{');
    const fields = new Map<string, Selection | null>();
    while (tokens[at] !== '}') {
      if (tokens[at] === undefined) throw new Error('unclosed selection');
      if (tokens[at] === '...') {
        at += 1;
        expect('on');
        at += 1;
        for (const [name, inner] of set()) fields.set(name, inner);
        continue;
      }
      const name = tokens[at++]!;
      skipArguments();
      fields.set(name, tokens[at] === '{' ? set() : null);
    }
    at += 1;
    return fields;
  };
  if (tokens[at] !== 'query' && tokens[at] !== 'mutation') throw new Error('no operation');
  at += 1;
  skipArguments();
  const selection = set();
  if (at !== tokens.length) throw new Error('text after the operation');
  return selection;
}

/**
 * The answer text for `text`, each leaf the value `leaves` names for `<parent>.<field>` or, failing
 * that, for its field name.
 */
export function answerFor(text: string, leaves: Readonly<Record<string, unknown>>): string {
  const build = (selection: Selection, parent: string): Record<string, unknown> =>
    Object.fromEntries(
      [...selection].map(([name, inner]) => {
        if (inner !== null)
          return [name, name === 'nodes' ? [build(inner, name)] : build(inner, name)];
        const key = Object.hasOwn(leaves, `${parent}.${name}`) ? `${parent}.${name}` : name;
        if (!Object.hasOwn(leaves, key)) throw new Error(`no value for the leaf ${name}`);
        return [name, leaves[key]];
      }),
    );
  return JSON.stringify({ data: build(selectionOf(text), 'data') });
}

/**
 * Where the answer text `answer` leaves the selection of `text`, or `null` when it has exactly the
 * selected fields: every selected object holds exactly its fields, `nodes` is a list of such objects,
 * a leaf is no object or list, and a selected field may be `null`.
 */
export function selectionMismatch(text: string, answer: string): string | null {
  const check = (selection: Selection, value: unknown, path: string): string | null => {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      return `${path} is not an object`;
    const own = Object.keys(value).sort();
    const wanted = [...selection.keys()].sort();
    if (own.join() !== wanted.join()) return `${path} has ${own.join()} for ${wanted.join()}`;
    for (const [name, inner] of selection) {
      const field = (value as Record<string, unknown>)[name];
      const at = `${path}.${name}`;
      if (field === null) continue;
      if (inner === null) {
        if (typeof field === 'object') return `${at} is not a leaf`;
      } else if (name === 'nodes') {
        if (!Array.isArray(field)) return `${at} is not a list`;
        for (const [index, node] of field.entries()) {
          const found = check(inner, node, `${at}[${index}]`);
          if (found !== null) return found;
        }
      } else {
        const found = check(inner, field, at);
        if (found !== null) return found;
      }
    }
    return null;
  };
  const document: unknown = JSON.parse(answer);
  if (typeof document !== 'object' || document === null || Array.isArray(document))
    return 'the answer is not an object';
  if (Object.keys(document).join() !== 'data') return 'the answer holds more than data';
  return check(selectionOf(text), (document as { data: unknown }).data, 'data');
}
