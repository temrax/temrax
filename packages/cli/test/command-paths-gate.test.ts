import test from 'node:test';
import { checkGreenPlan } from './support/command-paths-gate.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

for (const [label, mode, rewrite] of [
  ['missing required command', 'shared', (arg: string) => arg.split(',')[0]!],
  ['substituted command of the same count', 'scoped', () => '--commands=node-2:junit-xml'],
] as const) {
  test(
    'the gate refuses a green plan and genuine receipts with a ' + label,
    checkGreenPlan(mode, rewrite),
  );
}
