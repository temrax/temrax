// A `node --test` reporter that writes the measured time of every test file, one line per file, at
// the end of the run. The `windows-test-part` job runs it next to the spec reporter, so the job log
// keeps both the readable result lines and these machine-readable ones, and
// scripts/ci/windows-times.ts reads them back.
//
//   node --test --test-reporter=spec --test-reporter-destination=stdout \
//     --test-reporter=./scripts/ci/test-file-times-reporter.ts --test-reporter-destination=stdout …
//
// The time of a file is the duration the test runner itself reports when the file is complete: the
// `test:complete` event of the file, which `node --test` names after the file (`data.name` is the
// file's name, `data.file` its path). It is the wall time of the file, module loading included,
// not a sum over test titles. The path is relative to the working directory, with forward slashes.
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

/** The path of the file an event completes, or undefined when it is anything else. */
function completedFile({ type, data }: TestEvent): string | undefined {
  if (type !== 'test:complete' || data.nesting !== 0 || data.file === undefined) return undefined;
  return data.name === path.basename(data.file) || data.name === data.file ? data.file : undefined;
}

/** One line per file, ordered by path. */
export function fileTimeLines(totals: ReadonlyMap<string, number>): string[] {
  return [...totals.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([file, ms]) => `${MARKER} ${JSON.stringify({ file, ms: Number(ms.toFixed(3)) })}\n`);
}

export default async function* reporter(source: AsyncIterable<TestEvent>): AsyncGenerator<string> {
  const totals = new Map<string, number>();
  for await (const event of source) {
    const completed = completedFile(event);
    if (completed === undefined) continue;
    const file = path.relative(process.cwd(), completed).replaceAll('\\', '/');
    totals.set(file, (totals.get(file) ?? 0) + (event.data.details?.duration_ms ?? 0));
  }
  yield* fileTimeLines(totals);
}
