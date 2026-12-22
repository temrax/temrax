// The report formats a test command can name in `format`: one import and one entry each.
import { trx } from './trx.ts';
import { junitXml } from './junit-xml.ts';
import type { ReportReader } from './types.ts';

const formats: Readonly<Record<string, ReportReader>> = {
  trx,
  'junit-xml': junitXml,
};

export function reportReader(format: string): ReportReader | null {
  return Object.hasOwn(formats, format) ? formats[format]! : null;
}
