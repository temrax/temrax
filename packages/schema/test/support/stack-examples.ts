// Invented protocol messages shared by the protocol tests; values in the form of a secret are
// assembled at run time by the tests that need them.
import { readFileSync } from 'node:fs';
import type { StackOperation } from '@temrax/schema/stack-protocol';

export type Json = Record<string, any>;
export const tree = 'b'.repeat(40);
const step = JSON.parse(
  readFileSync(new URL('../fixtures/verify-v1/step.json', import.meta.url), 'utf8'),
);
const { schemaVersion: _version, kind: _kind, ...stepBody } = step;
export const body = stepBody;
const { id: _id, ...stepDraft } = body;
export const draft = stepDraft;
export const inputs: { [K in StackOperation]: Json } = {
  describe: {},
  layout: { paths: ['src/alpha.ts', 'test/alpha.test.ts'] },
  affected: { changed: ['README.md', 'src/alpha.ts'] },
  steps: { groups: [{ group: 'toy-unit', members: draft.members }] },
  inventory: { steps: [body], reports: [{ step: body.id, report: 'reports/toy-list.json' }] },
  evidence: { step: body, report: 'reports/toy-unit.xml', exit: 0 },
};
export const outputs: { [K in StackOperation]: Json } = {
  describe: {
    adapter: 'toy-stack',
    adapterVersion: 1,
    pathClasses: ['source', 'test'],
    testKinds: ['unit'],
    runners: [{ runner: 'toy-runner', runnerVersion: 1 }],
    riskClasses: ['toy-risk'],
    fixed: [{ ...draft, fixed: true }],
  },
  layout: {
    classes: [
      { path: 'src/alpha.ts', class: 'source' },
      { path: 'test/alpha.test.ts', class: 'test' },
    ],
  },
  affected: {
    tests: [{ path: 'test/alpha.test.ts', testKind: 'unit' }],
    groups: [{ group: 'toy-unit', members: ['test/alpha.test.ts'] }],
    unknown: ['README.md'],
  },
  steps: {
    steps: [
      {
        group: 'toy-unit',
        step: draft,
        qualification: { outcome: 'qualified', reason: null },
        listing: null,
        report: { path: draft.outputs[0], stdout: false },
      },
    ],
  },
  inventory: {
    steps: [
      {
        step: body.id,
        outcome: 'listed',
        files: [
          { path: 'packages/toy/test/alpha.test.ts', testKind: 'unit', cases: 7 },
          { path: 'packages/toy/test/beta.test.ts', testKind: 'unit', cases: 5 },
        ],
      },
    ],
  },
  evidence: {
    step: body.id,
    cases: { total: 12, passed: 11, failed: 0, skipped: 1 },
    files: [
      { path: 'packages/toy/test/alpha.test.ts', testKind: 'unit', cases: 7, failed: 0 },
      { path: 'packages/toy/test/beta.test.ts', testKind: 'unit', cases: 5, failed: 0 },
    ],
    fingerprint: null,
    images: [],
  },
};
export const operations = Object.keys(inputs) as StackOperation[];
