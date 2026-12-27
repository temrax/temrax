import test from 'node:test';
import { HIDING, write, helper, own, listing } from './support/verify-listing.ts';

const unlinked = `rmSync('src/.gitignore');${write('src/.gitignore', HIDING)}`;

for (const [what, when, code, before, expected] of [
  ['adds one that hides a file', 'list', write('src/.gitignore', HIDING) + helper, null, 'list'],
  ['adds one that hides nothing but itself', 'list', write('src/.gitignore', own), null, 'list'],
  ['changes the one that is there', 'list', write('src/.gitignore', HIDING), own, 'list'],
  ['takes it away', 'list', "rmSync('src/.gitignore');", own, 'list'],
  // Git reads no rules through a link, so the file with the same bytes hides what the link did not.
  ['puts a file in place of a link to its bytes', 'list', unlinked + helper, 'link', 'list'],
  ['adds one to the root', 'list', write('.gitignore', HIDING) + helper, null, 'list'],
  ['changes the one of the root', 'list', write('.gitignore', HIDING), own, 'list'],
  ['takes away the one of the root', 'list', "rmSync('.gitignore');", own, 'list'],
  ['adds one only as a step', 'run', write('src/.gitignore', HIDING) + helper, null, 'stale_plan'],
] as const)
  test(
    `listing and ignore files: a test file ${what}`,
    listing(what, when, code, before, expected),
  );
