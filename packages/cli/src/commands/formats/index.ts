// The report formats a test command can name in `format`: one import and one entry each.
import { goJson } from './go-json.ts';
import { jestJson } from './jest-json.ts';
import { junitXml } from './junit-xml.ts';
import { rspecJson } from './rspec-json.ts';
import { trx } from './trx.ts';
import { firstLinesBounded } from '../failure-text.ts';
import { UnreadableReport, type ReportReader, type ReportReading } from './types.ts';

const formats: Readonly<Record<string, ReportReader>> = {
  'go-json': goJson,
  'jest-json': jestJson,
  'junit-xml': junitXml,
  'rspec-json': rspecJson,
  trx,
};

export function reportReader(format: string): ReportReader | null {
  return Object.hasOwn(formats, format) ? formats[format]! : null;
}

/** No partial results, format guessing or second pass over a retained output tail. */
export function readReport(reader: ReportReader, bytes: Uint8Array, details = true): ReportReading {
  const messages = new Map<number, string>();
  try {
    const cases = reader(
      bytes,
      details ? (index, message) => messages.set(index, firstLinesBounded(message)) : undefined,
    );
    if (!details) return { outcome: 'read', cases };
    return {
      outcome: 'read',
      cases: cases.map((entry, index) => {
        const message = entry.outcome === 'failed' ? messages.get(index) : undefined;
        return message ? { ...entry, message } : entry;
      }),
    };
  } catch (error) {
    if (!(error instanceof UnreadableReport)) throw error;
    return { outcome: 'unreadable', problem: error.message };
  }
}
