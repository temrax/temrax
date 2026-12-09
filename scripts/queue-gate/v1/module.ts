// The module reader of the wrapper: whether a launcher file's text is a TypeScript module Node
// would load, and which modules it imports statically, read exactly and never run.
//
// The types are stripped in this process (`stripTypeScriptTypes`; a parse error or syntax that is
// not erasable throws). The result is parsed as a JavaScript module by V8 in a child process
// (`vm.SourceTextModule`, which parses and lists the module's requests without linking or running
// it). Node's own `--check` of a TypeScript file with imports parses nothing (seen on Node 24), so
// it is not used. A dynamic import or CommonJS loading anywhere in the text cannot be read as a
// static request and is refused.

import { spawnSync } from 'node:child_process';
import { stripTypeScriptTypes } from 'node:module';

import type { ModuleRead } from './imports.ts';
import { isRecord, parseExactJson } from './json.ts';

const DYNAMIC = /\bimport\s*\(|\brequire\s*\(|\bcreateRequire\b/u;
const PARSE_TIMEOUT_MS = 30_000;

/** The child's program: parse standard input as a module, answer its requests as JSON. */
const PARSER = [
  "import { SourceTextModule } from 'node:vm';",
  'const chunks = [];',
  'for await (const chunk of process.stdin) chunks.push(chunk);',
  "const code = Buffer.concat(chunks).toString('utf8');",
  'let answer;',
  'try {',
  '  const parsed = new SourceTextModule(code);',
  '  const requests = parsed.moduleRequests ?? parsed.dependencySpecifiers.map((specifier) => ({ specifier }));',
  '  answer = { parses: true, specifiers: requests.map((request) => request.specifier) };',
  '} catch {',
  '  answer = { parses: false, specifiers: null };',
  '}',
  'process.stdout.write(JSON.stringify(answer));',
].join('\n');

/** The child's answer, read exactly; anything else throws. */
export function parserAnswerOf(text: string): ModuleRead {
  const answer = parseExactJson(text);
  if (!isRecord(answer) || Object.keys(answer).sort().join(',') !== 'parses,specifiers')
    throw new Error('the module parser answered in another form');
  const { parses, specifiers } = answer;
  if (parses === false && specifiers === null) return { parses: false, specifiers: null };
  if (
    parses !== true ||
    !Array.isArray(specifiers) ||
    !specifiers.every((specifier) => typeof specifier === 'string')
  )
    throw new Error('the module parser answered in another form');
  return { parses: true, specifiers: specifiers as string[] };
}

/** Reads one launcher file's text; a parser that cannot run throws (the wrapper then fails). */
export function readModule(text: string): ModuleRead {
  let script: string;
  try {
    script = stripTypeScriptTypes(text);
  } catch {
    return { parses: false, specifiers: null };
  }
  const result = spawnSync(
    process.execPath,
    ['--experimental-vm-modules', '--no-warnings', '--input-type=module', '-e', PARSER],
    { input: script, encoding: 'utf8', timeout: PARSE_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
  );
  if (result.error || result.status !== 0) throw new Error('the module parser could not run');
  const read = parserAnswerOf(result.stdout);
  if (read.parses && DYNAMIC.test(text)) return { parses: true, specifiers: null };
  return read;
}
