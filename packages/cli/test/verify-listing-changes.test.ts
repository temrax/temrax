import test from 'node:test';
import { HIDING, write, helper, own, listing, comparison } from './support/verify-listing.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

const unlinked = `rmSync('src/.gitignore');${write('src/.gitignore', HIDING)}`;
const name = (what: string) => `listing and ignore files: a test file ${what}`;

for (const [what, when, code, before, expected] of [
  ['adds one that hides a file', 'list', write('src/.gitignore', HIDING) + helper, null, 'list'],
  ['adds one only as a step', 'run', write('src/.gitignore', HIDING) + helper, null, 'stale_plan'],
] as const)
  test(name(what), listing(what, when, code, before, expected));

// The same refusal as the first row above, decided by the comparison around the listing.
for (const [what, code, before] of [
  ['adds one that hides nothing but itself', write('src/.gitignore', own), null],
  ['changes the one that is there', write('src/.gitignore', HIDING), own],
  ['takes it away', "rmSync('src/.gitignore');", own],
  // Git reads no rules through a link, so the file with the same bytes hides what the link did not.
  ['puts a file in place of a link to its bytes', unlinked + helper, 'link'],
  ['adds one to the root', write('.gitignore', HIDING) + helper, null],
  ['changes the one of the root', write('.gitignore', HIDING), own],
  ['takes away the one of the root', "rmSync('.gitignore');", own],
] as const)
  test(name(what), comparison(what, code, before));
