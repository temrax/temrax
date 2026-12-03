// Exact reading of one JSON text from a tool: `JSON.parse` keeps the last of two equal member
// names and turns number tokens such as `-1e-400` or `1.0` into plain numbers, so the text is first
// walked token by token. Two equal names in one object refuse; with `integers`, every number token
// must be a plain non-negative integer.

const space = /[ \t\n\r]*/uy;
const literal = /true|false|null/uy;
const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/uy;
const integer = /^(?:0|[1-9][0-9]{0,15})$/u;
const stringToken = /"(?:[^"\\\u0000-\u001f]|\\["\\/bfnrt]|\\u[0-9a-fA-F]{4})*"/uy;

function at(pattern: RegExp, text: string, index: number): string | null {
  pattern.lastIndex = index;
  return pattern.exec(text)?.[0] ?? null;
}

/** The value of `text` when it is one JSON value with no repeated member name; else a throw. */
export function readJson(text: string, options: { readonly integers?: boolean } = {}): unknown {
  let index = 0;
  const fail = (): never => {
    throw new Error('json-shape');
  };
  const skip = () => {
    index += at(space, text, index)!.length;
  };
  const string = (): string => {
    const token = at(stringToken, text, index) ?? fail();
    index += token.length;
    return JSON.parse(token) as string;
  };
  const value = (depth: number): void => {
    if (depth > 64) fail();
    skip();
    const first = text[index];
    if (first === '{' || first === '[') {
      const close = first === '{' ? '}' : ']';
      const names = new Set<string>();
      index += 1;
      skip();
      if (text[index] === close) {
        index += 1;
        return;
      }
      for (;;) {
        if (first === '{') {
          skip();
          const name = string();
          if (names.has(name)) fail();
          names.add(name);
          skip();
          if (text[index] !== ':') fail();
          index += 1;
        }
        value(depth + 1);
        skip();
        if (text[index] === ',') {
          index += 1;
          continue;
        }
        if (text[index] !== close) fail();
        index += 1;
        return;
      }
    }
    if (first === '"') {
      string();
      return;
    }
    const word = at(literal, text, index);
    if (word !== null) {
      index += word.length;
      return;
    }
    const token = at(number, text, index) ?? fail();
    if (options.integers === true && !integer.test(token)) fail();
    index += token.length;
  };
  value(0);
  skip();
  if (index !== text.length) fail();
  return JSON.parse(text);
}
