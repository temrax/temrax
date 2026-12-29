// What a reader of one report format gives. It turns bytes into cases or refuses them. It never
// decides whether a run is green; `judge.ts` does, the same way for every format.
export interface ReportCase {
  /** For people only. Names may repeat, so nothing is matched by them. */
  readonly id: string;
  /** Source declared by the reporter, distinct from the copied report's path. */
  readonly file?: string;
  readonly outcome: 'passed' | 'failed' | 'skipped';
  /** The project's own tool ran the case again before it passed. */
  readonly flaky?: boolean;
  /** Only requested while collecting observations from a report. */
  readonly values?: readonly (readonly [name: string, value: string])[];
  /** Only the first pair can come from a Node case name with ambiguous XML escaping. */
  readonly valueFromName?: true;
}

/**
 * Optional display-only sink receiving a failed case's raw failure message together with its
 * zero-based index in the returned `cases` array. Readers invoke it only for accepted reports.
 */
export type FailureMessageSink = (caseIndex: number, message: string) => void;

/** Reads one report from its exact bytes and throws `UnreadableReport` when it cannot. */
export type ReportReader = (
  bytes: Uint8Array,
  onFailure?: FailureMessageSink,
  sources?: Set<string>,
  collectValues?: 'command' | 'built-in',
) => readonly ReportCase[];

export class UnreadableReport extends Error {
  constructor(why: string) {
    super(why);
    this.name = 'UnreadableReport';
  }
}

/** Position in cases identifies the occurrence, even for equal names. */
export interface ReadCase extends ReportCase {
  readonly message?: string;
}

export type ReportReading =
  | { readonly outcome: 'read'; readonly cases: readonly ReadCase[] }
  | { readonly outcome: 'unreadable'; readonly problem: string };

/** Delay publication until the whole report, including its summary, has been accepted. */
export function reportFormat(decode: ReportReader): ReportReader {
  return (bytes, receive, sources, collectValues) => {
    if (!receive) return decode(bytes, undefined, sources, collectValues);
    const pending = new Map<number, string>();
    const cases = decode(
      bytes,
      (index, message) => pending.set(index, message),
      sources,
      collectValues,
    );
    for (const [index, message] of pending)
      if (cases[index]?.outcome === 'failed') receive(index, message);
    return cases;
  };
}
