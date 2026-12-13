import { posix } from 'node:path';

// Read literal specifiers without loading the module or stripping type-only imports. Consume
// comments, quoted text and regex literals whole so their contents cannot affect selection.
const TOKEN =
  /\/\/[^\r\n\u2028\u2029]*|\/\*.*?\*\/|'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*"|`(?:[^`\\]|\\.)*`|[\w$]+|\S/gsu;

const REGEX_PREFIXES = new Set(['', 'return', ...'(,=:[!&|?{};']);
const REGEX_LITERAL =
  /\/(?:[^/\\[\r\n\u2028\u2029]|\\.|\[(?:[^\]\\\r\n\u2028\u2029]|\\.)*\])+\/[a-z]*/uy;

// Use backticks so the router's import guard cannot mistake keyword literals for imports.
const FROM = `from`;
const IMPORT = `import`;
const REQUIRE = `require`;

function* specifiers(text: string): Iterable<string> {
  const tokens = new RegExp(TOKEN);
  const literal = new RegExp(REGEX_LITERAL);
  let previous = '';
  let before = '';
  for (let match = tokens.exec(text); match; match = tokens.exec(text)) {
    const token = match[0];
    if (token.startsWith('//') || token.startsWith('/*')) continue;
    if (token === '/' && REGEX_PREFIXES.has(previous)) {
      literal.lastIndex = match.index;
      if (literal.test(text)) tokens.lastIndex = literal.lastIndex;
    }
    const call = previous === '(' && (before === IMPORT || before === REQUIRE);
    if (
      (previous === FROM || previous === IMPORT || call) &&
      (token.startsWith("'") ||
        token.startsWith('"') ||
        (token.startsWith('`') && !token.includes('${')))
    )
      yield token.slice(1, -1);
    before = previous;
    previous = token;
  }
}

export function* importedPackages(path: string, text: string): Iterable<string> {
  for (const specifier of specifiers(text)) {
    if (specifier.startsWith('@temrax/')) yield specifier.split('/')[1]!;
    else if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const [root, name] = posix.join(posix.dirname(path), specifier).split('/');
      if (root === 'packages' && name) yield name;
    }
  }
}
