// Verdict and role-result records for the outcome and report tests: the version-1 examples of the
// record schemas, read by their reader, and variants of them read back the same way.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalGovernanceText, parseGovernanceRecord } from '@temrax/schema/governance';
import type { RoleResult, Verdict } from '@temrax/schema/governance';

const fixtures = join(import.meta.dirname, '../../../schema/test/fixtures/governance-v1');

export const exampleVerdict = parseGovernanceRecord(
  readFileSync(join(fixtures, 'verdict.json'), 'utf8'),
  'verdict',
);
export const exampleResult = parseGovernanceRecord(
  readFileSync(join(fixtures, 'role-result.json'), 'utf8'),
  'role-result',
);

/** A verdict like the example with other fields; the reader must accept it. */
export function verdictWith(
  fields: Partial<Omit<Verdict, 'kind' | 'schemaVersion' | 'team'>>,
): Verdict {
  return parseGovernanceRecord(
    canonicalGovernanceText({ ...exampleVerdict, ...fields }),
    'verdict',
  );
}

/** A role result like the example with other fields; the reader must accept it. */
export function resultWith(
  fields: Partial<Omit<RoleResult, 'kind' | 'schemaVersion' | 'team'>>,
): RoleResult {
  if (exampleResult.schemaVersion !== 1) throw new Error('expected the version 1 example');
  return parseGovernanceRecord(
    canonicalGovernanceText({ ...exampleResult, ...fields }),
    'role-result',
  );
}
