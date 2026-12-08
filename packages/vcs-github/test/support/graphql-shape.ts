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

/** The answer text for `text`, each leaf the value `leaves` names for its field name. */
export function answerFor(text: string, leaves: Readonly<Record<string, unknown>>): string {
  const build = (selection: Selection): Record<string, unknown> =>
    Object.fromEntries(
      [...selection].map(([name, inner]) => {
        if (inner !== null) return [name, name === 'nodes' ? [build(inner)] : build(inner)];
        if (!Object.hasOwn(leaves, name)) throw new Error(`no value for the leaf ${name}`);
        return [name, leaves[name]];
      }),
    );
  return JSON.stringify({ data: build(selectionOf(text)) });
}
