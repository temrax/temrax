// The report formats a test command can name in `format`: one import and one entry each.
import { jestJson } from './jest-json.ts';
import { junitXml } from './junit-xml.ts';
import { rspecJson } from './rspec-json.ts';
import { trx } from './trx.ts';
import type { ReportReader } from './types.ts';

const formats: Readonly<Record<string, ReportReader>> = {
  'jest-json': jestJson,
  'junit-xml': junitXml,
  'rspec-json': rspecJson,
  trx,
};

export function reportReader(format: string): ReportReader | null {
  return Object.hasOwn(formats, format) ? formats[format]! : null;
}
