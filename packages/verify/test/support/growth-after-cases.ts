// Helpers shared by growth-after.test.ts and growth-after-2.test.ts. It registers no test.
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { type VerificationWorld } from './verification.ts';

export const architect = { role: 'architect', profile: 'toy-architect' };
export const started = (world: VerificationWorld) => world.witnessed.length;

/** A second candidate commit of the same change: a new head, the same base plan. */
export async function nextCandidate(world: VerificationWorld, text: string) {
  // The last run's reports go first: they are not part of the change.
  rmSync(join(world.world.toy.repository, '.toy-reports'), { recursive: true, force: true });
  world.world.toy.commit({ 'toy/src/alpha.ts': `export const alpha = ${text};\n` }, 'Toy again');
  return (await world.world.planNow()).plan;
}
