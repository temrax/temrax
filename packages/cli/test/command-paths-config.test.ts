import test from 'node:test';
import { all, verifySelection } from './support/command-paths.ts';

for (const [path, expected] of [['temrax.config.json', all]] as const) {
  test('verify runs the declared commands for ' + path, verifySelection(path, expected));
}
