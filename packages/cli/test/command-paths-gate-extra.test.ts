import test from 'node:test';
import { checkGreenPlan } from './support/command-paths-gate.ts';

for (const [label, mode, rewrite] of [
  ['extra unrequired command', 'scoped', () => '--commands=node:junit-xml,node-2:junit-xml'],
] as const) {
  test(
    'the gate refuses a green plan and genuine receipts with a ' + label,
    checkGreenPlan(mode, rewrite),
  );
}
