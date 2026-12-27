import test from 'node:test';
import { all, verifySelection } from './support/command-paths.ts';

for (const [path, expected] of [
  ['rename', ['backend', 'web']],
  ['rename-out', all],
  ['rename-in', all],
  ['rename-same', ['web']],
  ['rename-case', all],
] as const) {
  test('verify runs the declared commands for ' + path, verifySelection(path, expected));
}
