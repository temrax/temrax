// A reminder for the next delivery, never an input to verification or the gate.
// Read and replace it while this verification owns the checkout.
import { createHash, randomUUID } from 'node:crypto';
import {
  lstatSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parseVerifyResult, type VerifyResult } from '@temrax/schema/verify-result';
import { sanitizeLines } from './commands/failure-text.ts';
import type { PlannedChange, VerifyPlaces } from './verify-plan.ts';

type Change = Pick<PlannedChange, 'candidate' | 'head' | 'tree' | 'base'>;
type Failures = { readonly failed: readonly string[] };

function pointer(places: VerifyPlaces, change: Change) {
  const checkout = realpathSync.native(change.candidate.repository);
  const key = JSON.stringify([checkout, change.base, change.head, change.tree]);
  return join(places.root, 'delivery-' + createHash('sha256').update(key).digest('hex'));
}

function testName(name: unknown) {
  if (typeof name !== 'string') return '';
  return sanitizeLines(name)
    .join(' ')
    .replace(/[\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .trim()
    .slice(0, 160);
}

export function rememberDelivery(
  places: VerifyPlaces,
  change: Change,
  result: VerifyResult,
  cause: { readonly failures?: readonly Failures[]; readonly commands?: readonly Failures[] },
) {
  try {
    const path = pointer(places, change);
    const failed =
      result.verdict === 'failed'
        ? [...(cause.commands ?? []), ...(cause.failures ?? [])].find((step) => step.failed.length)
            ?.failed[0]
        : undefined;
    const temporary = path + '.' + randomUUID();
    writeFileSync(temporary, JSON.stringify({ run: result.run, test: testName(failed) }), {
      flag: 'wx',
      mode: 0o600,
    });
    try {
      renameSync(temporary, path);
    } catch {
      unlinkSync(temporary);
    }
  } catch {
    // A missing reminder must never change the original outcome.
  }
}

function read(file: string, limit: number) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > limit || realpathSync.native(file) !== file) return null;
  return readFileSync(file, 'utf8');
}

export function previousDelivery(places: VerifyPlaces, change: Change): string | null {
  try {
    const note = read(pointer(places, change), 2048);
    if (!note) return null;
    const { run, test } = JSON.parse(note);
    if (typeof run !== 'string' || !/^[a-f0-9]{64}$/u.test(run)) return null;
    const text = read(join(places.results, run, 'verify-result.json'), 64 * 1024);
    if (!text) return null;
    const result = parseVerifyResult(text);
    if (
      result.run !== run ||
      result.candidate !== change.head ||
      result.tree !== change.tree ||
      result.base !== change.base ||
      result.mode !== 'required'
    )
      return null;
    const subject = 'The previous delivery check for this change';
    if (result.verdict === 'blocked') return `${subject} was blocked (${result.reason}).`;
    if (result.verdict === 'passed') return `${subject} passed.`;
    const name = testName(test);
    return name
      ? `${subject} failed in ${JSON.stringify(name)}.`
      : `${subject} failed without a test name.`;
  } catch {
    // Absent, unreadable or incomplete history is not evidence of a result.
    return null;
  }
}
