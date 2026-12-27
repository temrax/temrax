import test from 'node:test';
import { all, verifySelection } from './support/command-paths.ts';

for (const [path, expected] of [
  ['mixed', all],
  ['temrax.config.json', all],
  ['temrax.config.json+shared', all],
] as const) {
  test('verify runs the declared commands for ' + path, verifySelection(path, expected));
}
