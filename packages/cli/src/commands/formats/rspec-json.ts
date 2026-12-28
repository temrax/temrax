// RSpec's native `--format json` report. Reads individual examples and checks
// `summary.errors_outside_of_examples_count` so syntax and load errors that occur outside examples
// always produce a failed case even when earlier examples passed. Contradicting summary counts
// refuse as `UnreadableReport`. The base decides green and red, never this reader.
import {
  reportFormat,
  UnreadableReport,
  type FailureMessageSink,
  type ReportCase,
} from './types.ts';

const utf8 = new TextDecoder('utf-8', { fatal: true });

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function count(record: Record<string, unknown>, field: string): number {
  const value = record[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new UnreadableReport(`invalid "${field}" count`);
  return value;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function exampleCase(entry: unknown, index: number, onFailure?: FailureMessageSink): ReportCase {
  if (!isRecord(entry)) throw new UnreadableReport('example entry is not an object');
  const {
    status,
    full_description: fullDescription,
    description,
    id,
    exception,
    pending_message: pendingMessage,
  } = entry;
  if (typeof status !== 'string') throw new UnreadableReport('example entry is missing "status"');
  const label =
    nonEmptyString(fullDescription) ??
    nonEmptyString(description) ??
    nonEmptyString(id) ??
    '(no name)';
  if (status === 'failed') {
    if (isRecord(exception) && typeof exception.message === 'string')
      onFailure?.(index, exception.message);
    return { id: label, outcome: 'failed' };
  }
  if (status === 'pending') return { id: label, outcome: 'skipped' };
  if (status !== 'passed') throw new UnreadableReport(`unknown example status "${status}"`);
  if (exception !== undefined && exception !== null)
    throw new UnreadableReport('passed example carries an exception');
  if (pendingMessage !== undefined && pendingMessage !== null)
    throw new UnreadableReport('passed example carries a pending_message');
  return { id: label, outcome: 'passed' };
}

export const rspecJson = reportFormat((bytes, onFailure) => {
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    throw new UnreadableReport('invalid UTF-8');
  }
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new UnreadableReport('invalid JSON');
  }
  if (!isRecord(document)) throw new UnreadableReport('no RSpec JSON report');
  const examples = document['examples'];
  if (!Array.isArray(examples)) throw new UnreadableReport('missing "examples"');
  const summary = document['summary'];
  if (!isRecord(summary)) throw new UnreadableReport('missing "summary"');

  const exampleCount = count(summary, 'example_count');
  const failureCount = count(summary, 'failure_count');
  const pendingCount = count(summary, 'pending_count');
  const outsideErrors = count(summary, 'errors_outside_of_examples_count');

  const cases: ReportCase[] = [];
  let failed = 0;
  let skipped = 0;
  for (const entry of examples) {
    const parsed = exampleCase(entry, cases.length, onFailure);
    cases.push(parsed);
    if (parsed.outcome === 'failed') failed += 1;
    else if (parsed.outcome === 'skipped') skipped += 1;
  }

  if (exampleCount !== examples.length || failureCount !== failed || pendingCount !== skipped)
    throw new UnreadableReport('its totals disagree with its examples');

  // Syntax and load errors abort outside examples while leaving earlier examples passed.
  if (outsideErrors > 0) cases.push({ id: '(errors outside of examples)', outcome: 'failed' });

  return cases;
});
