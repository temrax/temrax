// A `node --test` reporter that writes the measured time of every test file, one line per file, at
// the end of the run. The `windows-test-part` job runs it next to the spec reporter, so the job log
// keeps both the readable result lines and these machine-readable ones, and
// scripts/ci/windows-times.ts reads them back.
//
//   node --test --test-reporter=spec --test-reporter-destination=stdout \
//     --test-reporter=./scripts/ci/test-file-times-reporter.ts --test-reporter-destination=stdout …
//
// The time of a file is the duration the test runner itself reports when the file is complete: the
// `test:complete` event of the file, the wall time of the file with its module loading, not a sum
// over test titles. The runner names that event after the argument the file was started with (a
// relative path as given, or the bare file name), so the name is no key. What sets the event of a
// file apart is that no `test:pass` or `test:fail` event goes with it: every test or suite at the
// top level of a file completes with one, whatever its title. The path in the line is relative to
// the working directory, with forward slashes.
import path from 'node:path';

export const MARKER = 'TEMRAX_FILE_TIME';

interface TestEvent {
  readonly type: string;
  readonly data: {
    readonly name?: string;
    readonly file?: string;
    readonly nesting?: number;
    readonly details?: { readonly duration_ms?: number };
  };
}

/** One line per file, ordered by path. */
export function fileTimeLines(totals: ReadonlyMap<string, number>): string[] {
  return [...totals.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([file, ms]) => `${MARKER} ${JSON.stringify({ file, ms: Number(ms.toFixed(3)) })}\n`);
}

/** The file and duration of a top-level event, or undefined for anything else. */
function topLevel({ data }: TestEvent): { file: string; name: string; ms: number } | undefined {
  if (data.nesting !== 0 || data.file === undefined) return undefined;
  return { file: data.file, name: data.name ?? '', ms: data.details?.duration_ms ?? 0 };
}

export default async function* reporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const completed: { file: string; name: string; ms: number }[] = [];
  const results = new Map<string, number>();
  const key = ({ file, name, ms }: { file: string; name: string; ms: number }) =>
    JSON.stringify([file, name, ms]);
  for await (const event of source) {
    const top = topLevel(event);
    if (top === undefined) continue;
    if (event.type === 'test:complete') completed.push(top);
    else if (event.type === 'test:pass' || event.type === 'test:fail')
      results.set(key(top), (results.get(key(top)) ?? 0) + 1);
  }
  // A completion that a result accounts for is a test or suite; one left over is a file.
  const totals = new Map<string, number>();
  for (const top of completed) {
    const left = results.get(key(top)) ?? 0;
    if (left > 0) {
      results.set(key(top), left - 1);
      continue;
    }
    const file = path.relative(process.cwd(), top.file).replaceAll('\\', '/');
    totals.set(file, Math.max(totals.get(file) ?? 0, top.ms));
  }
  yield* fileTimeLines(totals);
}
