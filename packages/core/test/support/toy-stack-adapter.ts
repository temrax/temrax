// A stub stack adapter for the tests: one request on stdin, one response on stdout, then exit.
// Invented layout: sources below `src/`, tests below `test/` named `<name>.test.ts`. The first
// argument picks a fault to show that the core reads every answer exactly; the arguments come from
// the test's own fixed vector, never from a request.
import { readFileSync } from 'node:fs';
import {
  parseStackRequest,
  stackRequestDigest,
  type StackRequest,
  type StepDraft,
} from '@temrax/schema/stack-protocol';
import { toyRunner } from './toy-runner.ts';

const fault = process.argv[2] ?? 'none';
const text = readFileSync(0, 'utf8');
let request: StackRequest;
try {
  request = parseStackRequest(text);
} catch {
  process.stdout.write(
    JSON.stringify({
      protocol: 'temrax-stack',
      version: 1,
      operation: 'describe',
      request: stackRequestDigest(text),
      outcome: 'refused',
      reason: 'invalid_request',
    }),
  );
  process.exit(0);
}

const build: StepDraft = {
  label: 'toy-build',
  class: 'build',
  testKind: null,
  runner: null,
  members: [],
  command: { tool: 'toy-compiler', args: ['--project', '.'], cwd: '.' },
  inputs: ['src/'],
  outputs: ['dist/'],
  resources: [],
  needs: { window: false, capture: false },
  fixed: true,
  risks: [],
  criteria: [],
};
const testOf = (path: string) =>
  path.startsWith('test/') && path.endsWith('.test.ts')
    ? path
    : path.startsWith('src/') && path.endsWith('.ts')
      ? 'test/' + path.slice(4, -3) + '.test.ts'
      : null;
const mapped = (path: string) => testOf(path) !== null;

function output(): unknown {
  switch (request.operation) {
    case 'describe':
      return {
        adapter: 'toy-stack',
        adapterVersion: 1,
        pathClasses: ['source', 'test'],
        testKinds: ['unit'],
        runners: [{ runner: toyRunner.runner, runnerVersion: toyRunner.runnerVersion }],
        riskClasses: ['toy-risk'],
        fixed: [build],
      };
    case 'layout':
      return {
        classes: request.input.paths.map((path) => ({
          path,
          class: path.startsWith('test/') ? 'test' : path.startsWith('src/') ? 'source' : null,
        })),
      };
    case 'affected': {
      const tests = [
        ...new Set(request.input.changed.flatMap((path) => testOf(path) ?? [])),
      ].sort();
      return {
        tests: tests.map((path) => ({ path, testKind: 'unit' })),
        groups: tests.length === 0 ? [] : [{ group: 'toy-unit', members: tests }],
        unknown: request.input.changed.filter((path) => !mapped(path)),
      };
    }
    case 'steps':
      return {
        steps: request.input.groups.map(({ group, members }) => {
          const step: StepDraft = {
            label: group,
            class: 'test',
            testKind: 'unit',
            runner: toyRunner.runner,
            members: [...members],
            command: {
              tool: 'toy-test',
              args: ['--report', 'reports/' + group + '.txt', ...members],
              cwd: '.',
            },
            inputs: ['src/', 'test/'],
            outputs: ['reports/' + group + '.txt'],
            resources: [],
            needs: { window: false, capture: group.endsWith('-image') },
            fixed: false,
            risks: [],
            criteria: [],
          };
          // The toy runner lists cases through a command the core runs, never by itself.
          const listing = {
            tool: 'toy-list',
            args: ['--list', ...members],
            cwd: '.',
            report: 'reports/' + group + '-list.txt',
            stdout: false,
          };
          const report = { path: 'reports/' + group + '.txt', stdout: false };
          return { group, step, qualification: toyRunner.qualify(step), listing, report };
        }),
      };
    case 'inventory': {
      // Listed only from the report of a listing the core ran; without one, not listable.
      const reports = new Map(request.input.reports.map((entry) => [entry.step, entry.report]));
      return {
        steps: request.input.steps.map((step) => {
          const report = reports.get(step.id);
          if (report === undefined) return { step: step.id, outcome: 'not_listable', files: null };
          try {
            const counts = new Map(
              readFileSync(report, 'utf8')
                .split('\n')
                .filter((line) => line.trim() !== '')
                .map((line) => line.trim().split(' ') as [string, string]),
            );
            const files = step.members.map((path) => ({
              path,
              testKind: 'unit',
              cases: Number(counts.get(path) ?? 0),
            }));
            return { step: step.id, outcome: 'listed', files };
          } catch {
            return { step: step.id, outcome: 'failed', files: null };
          }
        }),
      };
    }
    case 'evidence':
      return {
        step: request.input.step.id,
        ...toyRunner.evidence(
          readFileSync(request.input.report),
          request.input.step,
          request.input.exit,
        ),
      };
  }
}

const response: Record<string, unknown> = {
  protocol: 'temrax-stack',
  version: 1,
  operation: request.operation,
  request: stackRequestDigest(text),
  outcome: 'answered',
  output: output(),
};
if (fault === 'refuse') {
  delete response.output;
  Object.assign(response, { outcome: 'refused', reason: 'unreadable_tree' });
}
if (fault === 'version-2') response.version = 2;
if (fault === 'version-fraction') response.version = 1.5;
if (fault === 'other-request') response.request = '0'.repeat(64);
if (fault === 'other-operation')
  response.operation = request.operation === 'describe' ? 'layout' : 'describe';
if (fault === 'extra-field') response.callback = 'temrax verify --check';
let body = JSON.stringify(response);
if (fault === 'version-token') body = body.replace('"version":1', '"version":1.0');
if (fault === 'truncated') body = body.slice(0, -1);
process.stdout.write(body);
process.exit(fault === 'exit-1' ? 1 : 0);
