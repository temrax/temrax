// The project's `node --test` files: the project declares them in its `test` script as `node
// --test`, alone or followed by glob patterns; the files are found the way Node's test runner finds
// them (its `createTestFileList`: the same glob with `node_modules` excluded, sorted). Any other script
// is not read: its tests are unknown, never an empty set. Only a project without a `test` script, or
// whose script plainly runs the tool of another shipped runner, has no tests of this runner.
import { globSync } from 'node:fs';
import { sep } from 'node:path';

/** A glob pattern Node may expand: relative, no parent segment, no drive, no shell character. */
const patternToken = /^(?![/~])(?!.*(?:^|\/)\.\.(?:\/|$))[A-Za-z0-9._*?/{},@+-]{1,256}$/u;
const scriptPrefix = 'node --test';
/**
 * What Node runs for `node --test` alone: `kDefaultPattern` of its
 * `lib/internal/test_runner/utils.js`, the same in 24.12 and later and in 26. Node drops the
 * TypeScript names only under `--no-strip-types`; keeping them never misses a file Node runs.
 */
const defaultPattern = '**/{test,test/**/*,test-*,*[._-]test}.{js,mjs,cjs,ts,mts,cts}';
/** Tools of the other shipped runners: a script that plainly runs one of them is not this runner's. */
const otherRunnerTools: ReadonlySet<string> = new Set(['vitest', 'playwright']);
const shellSyntax = /[&|;<>`$()\\'"%!^]/u;

export type NodeTestScript =
  | { readonly outcome: 'read'; readonly patterns: readonly string[] }
  | { readonly outcome: 'unknown' }
  | { readonly outcome: 'other' };

/** Whether `script` plainly runs another shipped runner's tool: its first word, no shell syntax. */
function runsOtherRunner(script: string): boolean {
  const words = script.split(/\s+/u);
  return (
    otherRunnerTools.has(words[0]!) &&
    !shellSyntax.test(script) &&
    !words.some((word) => word === 'node' || word === '--test')
  );
}

/**
 * Reads the patterns of a `test` script `node --test "a/*.test.ts" b/**\/*.test.mjs`: one space
 * between tokens, each pattern bare or in double quotes. Exactly `node --test` stands for Node's
 * default pattern. No script, or one that plainly runs another shipped runner's tool (`vitest …`,
 * `playwright …`), is `other`: not this runner's. Everything else is unknown: `node --test` in
 * another shape (options, spacing), shell syntax, another script or tool that may run Node's test
 * runner.
 */
export function readNodeTestScript(script: unknown): NodeTestScript {
  if (script === undefined) return { outcome: 'other' };
  if (typeof script !== 'string') return { outcome: 'unknown' };
  if (script === scriptPrefix) return { outcome: 'read', patterns: [defaultPattern] };
  if (!script.startsWith(scriptPrefix + ' '))
    return runsOtherRunner(script) ? { outcome: 'other' } : { outcome: 'unknown' };
  const tokens = script.slice(scriptPrefix.length + 1).split(' ');
  const patterns: string[] = [];
  for (const [index, token] of tokens.entries()) {
    const quoted = token.length >= 2 && token.startsWith('"') && token.endsWith('"');
    const pattern = quoted ? token.slice(1, -1) : token;
    if (index === 0 && pattern === '--') continue;
    // The runner cannot replay options. Their arguments must never become test patterns.
    if (pattern.startsWith('-') || !patternToken.test(pattern)) return { outcome: 'unknown' };
    patterns.push(pattern);
  }
  return { outcome: 'read', patterns: patterns.length ? patterns : [defaultPattern] };
}

/** The test files Node would run for `patterns` in `root`, as sorted repository-relative paths. */
export function findNodeTestFiles(root: string, patterns: readonly string[]): readonly string[] {
  const found = globSync([...patterns], {
    cwd: root,
    exclude: (name: string) => name === 'node_modules',
  });
  return [...new Set(found.map((file) => file.split(sep).join('/')))].sort();
}
