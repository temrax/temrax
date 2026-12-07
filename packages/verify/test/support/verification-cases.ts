// Helpers shared by verification.test.ts and verification-2.test.ts. It registers no test.
import assert from 'node:assert/strict';
import { parseVerifyResult } from '@temrax/schema/verify-result';
import { type Verification } from '../../src/index.ts';
import { type VerificationWorld } from './verification.ts';

export const architect = { role: 'architect', profile: 'toy-architect' };
export const started = (world: VerificationWorld) => world.witnessed.length;

export async function recorded(world: VerificationWorld, verification: Verification) {
  assert.ok(verification.recorded !== null);
  const bytes = await world.store.get(verification.recorded);
  assert.ok(bytes !== null, 'the result is recorded');
  return parseVerifyResult(Buffer.from(bytes).toString('utf8'));
}
