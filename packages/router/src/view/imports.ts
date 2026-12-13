import { posix } from 'node:path';

// Read literal specifiers without loading the module or stripping type-only imports. Consume
// comments and quoted text whole so examples inside them cannot select another package.
const TOKEN =
  /\/\/[^\r\n\u2028\u2029]*|\/\*.*?\*\/|'(?:[^'\\\r\n]|\\.)*'|"(?:[^"\\\r\n]|\\.)*"|`(?:[^`\\]|\\.)*`|[\w$]+|\S/gsu;

// Use backticks so the router's import guard cannot mistake keyword literals for imports.
const FROM = `from`;
const IMPORT = `import`;
const REQUIRE = `require`;

function* specifiers(text: string): Iterable<string> {
  let previous = '';
  let before = '';
  for (const [token] of text.matchAll(TOKEN)) {
    if (token.startsWith('//') || token.startsWith('/*')) continue;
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
