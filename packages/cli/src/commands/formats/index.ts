// The report formats a test command can name in `format`: one import and one entry each.
import { junitXml } from './junit-xml.ts';
import { rspecJson } from './rspec-json.ts';
import type { ReportReader } from './types.ts';

const formats: Readonly<Record<string, ReportReader>> = {
  'junit-xml': junitXml,
  'rspec-json': rspecJson,
};

export function reportReader(format: string): ReportReader | null {
  return Object.hasOwn(formats, format) ? formats[format]! : null;
}
