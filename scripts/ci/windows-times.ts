// Draft for CI-3: per-file times of the Windows package tests, read from saved job logs of
// `windows-test` parts. Writes scripts/ci/windows-times.json.
//
//   node scripts/ci/windows-times.ts <log> ...
//
// The spec reporter names tests, not files: each top-level result line (`✔ title (12.3ms)`) is
// given to the test file whose source declares that title, literally or as a template literal
// with its `${…}` parts as wildcards. A title no file or several files declare is not counted.
// A file's time is the sum of its top-level tests; tests of a file run one after the other.
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
export const TIMES_FILE = 'scripts/ci/windows-times.json';
const PACKAGE_TEST = /^packages\/[^/]+\/test\/.+\.test\.ts$/;
const RESULT_LINE = /^\S+ [✔✖﹣] (.*) \(([\d.]+)ms\)(?: # SKIP)?\r?$/;
const TEST_CALL = /\btest\(\s*(['"`])((?:\\.|(?!\1).)*)\1/gs;

interface Declarations {
  readonly literal: Map<string, Set<string>>;
  readonly templates: { readonly pattern: RegExp; readonly file: string }[];
}

export function declarationsOf(
  files: readonly string[],
  read: (file: string) => string,
): Declarations {
  const literal = new Map<string, Set<string>>();
  const templates: { pattern: RegExp; file: string }[] = [];
  for (const file of files)
    for (const [, quote, raw = ''] of read(file).matchAll(TEST_CALL)) {
      const title = raw.replace(/\\(['"`\\])/g, '$1');
      if (quote === '`' && title.includes('${')) {
        const source = title
          .split(/\$\{[^}]*\}/)
          .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
          .join('.*');
        templates.push({ pattern: new RegExp(`^${source}$`, 's'), file });
      } else literal.set(title, (literal.get(title) ?? new Set()).add(file));
    }
  return { literal, templates };
}

function ownerOf(title: string, declarations: Declarations): string | undefined {
  const literal = declarations.literal.get(title);
  const owners =
    literal ??
    new Set(
      declarations.templates.filter(({ pattern }) => pattern.test(title)).map(({ file }) => file),
    );
  return owners.size === 1 ? [...owners][0] : undefined;
}

/** Milliseconds per test file from the text of job logs; unattributed lines are left out. */
export function timesFromLogs(
  logs: readonly string[],
  declarations: Declarations,
): Record<string, number> {
  const times = new Map<string, number>();
  for (const log of logs)
    for (const line of log.split('\n')) {
      const match = RESULT_LINE.exec(line);
      if (match === null) continue;
      const owner = ownerOf(match[1] ?? '', declarations);
      if (owner !== undefined) times.set(owner, (times.get(owner) ?? 0) + Number(match[2]));
    }
  return Object.fromEntries(
    [...times.entries()]
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([file, ms]) => [file, Math.round(ms)]),
  );
}

function main(): void {
  const files = execFileSync('git', ['ls-files', '-z', 'packages'], { cwd: ROOT, encoding: 'utf8' })
    .split('\0')
    .filter((file) => PACKAGE_TEST.test(file));
  const declarations = declarationsOf(files, (file) => readFileSync(path.join(ROOT, file), 'utf8'));
  const logs = process.argv.slice(2).map((file) => readFileSync(file, 'utf8'));
  const times = timesFromLogs(logs, declarations);
  writeFileSync(path.join(ROOT, TIMES_FILE), `${JSON.stringify(times, null, 2)}\n`);
  process.stdout.write(`${Object.keys(times).length} of ${files.length} test files measured\n`);
}

if (import.meta.main) main();
