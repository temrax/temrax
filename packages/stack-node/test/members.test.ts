// Whole-suite obligations that run in a workspace member: the report, its other outputs and the
// listing lie below the member's folder, found from the report path the step identity binds; an
// obligation that keeps no member is a suite no step lists. And the operator's view of runners
// that cannot read the project. Invented runners and paths.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { identifyStep } from '@temrax/core/evidence';
import {
  parseStackResponse,
  stackRequestText,
  type StackOperation,
  type StackRequest,
} from '@temrax/schema/stack-protocol';
import {
  listingPath,
  nodeStack,
  obligationOf,
  reportOf,
  reportPath,
  serveStackRequest,
  type RunnerObligation,
  type StackRunner,
} from '@temrax/stack-node';

const tree = 'c'.repeat(40);

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-stack-members-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

const evidence = {
  cases: { total: 1, passed: 1, failed: 0, skipped: 0 },
  files: [{ path: 'apps/one/a.test.ts', testKind: 'member-unit', cases: 1, failed: 0 }],
  fingerprint: null,
  images: [],
};
const files = ['apps/one/a.test.ts', 'apps/two/b.test.ts'];

/** A whole-suite runner with one obligation per folder `apps/<name>`, run in that folder. */
function memberRunner(overrides: Partial<StackRunner> = {}): StackRunner {
  const folderOf = (file: string) => file.split('/').slice(0, 2).join('/');
  const inFolder = (folder: string | undefined, path: string) =>
    folder === undefined ? path : path.slice(folder.length + 1);
  return {
    runner: 'member',
    runnerVersion: 1,
    testKind: 'member-unit',
    tests: () => ({ outcome: 'found', files, definite: false }),
    wholeSuite: true,
    reportExtension: 'xml',
    obligations: (members) =>
      ['apps/one', 'apps/two'].map((folder, index): RunnerObligation => ({
        name: `w${index + 1}`,
        members: members.filter((member) => folderOf(member) === folder),
        capture: false,
        folder,
      })),
    command: (obligation, report) => ({
      tool: 'node',
      args: ['toy.mjs', `--report=${inFolder(obligation.folder, report)}`],
      cwd: obligation.folder ?? '.',
    }),
    outputs: (report) => [report.replace(/\.xml$/u, '.extra.json'), report],
    reportsOnStdout: false,
    listing: (obligation, report) => ({
      tool: 'node',
      args: ['toy.mjs', '--list', `--json=${inFolder(obligation.folder, report)}`],
      cwd: obligation.folder ?? '.',
      report,
      stdout: false,
    }),
    inventory: () => [{ path: 'apps/one/a.test.ts', testKind: 'member-unit', cases: 1 }],
    qualify: () => ({ outcome: 'qualified', reason: null }),
    evidence: () => evidence,
    read: () => evidence,
    ...overrides,
  };
}

function ask<K extends StackOperation>(
  root: string,
  runner: StackRunner,
  operation: K,
  input: Extract<StackRequest, { operation: K }>['input'],
) {
  const request = stackRequestText<K>(operation, tree, input as never);
  const response = serveStackRequest(request, nodeStack({ root, runners: [runner] }));
  const answer = parseStackResponse<K>(response, request);
  return answer.outcome === 'answered'
    ? { outcome: answer.outcome, output: answer.output }
    : { outcome: answer.outcome, reason: answer.reason };
}

test('report and listing paths may lie below a member folder; the listing sits next to the report', () => {
  assert.equal(
    reportPath('member-w1', 'xml', 'apps/one'),
    'apps/one/.temrax/reports/member-w1.xml',
  );
  assert.equal(
    listingPath('apps/one/.temrax/reports/member-w1.xml'),
    'apps/one/.temrax/reports/member-w1.list.json',
  );
  assert.equal(listingPath('.temrax/reports/toy.json'), '.temrax/reports/toy.list.json');
  for (const path of [
    '../apps/.temrax/reports/toy.xml',
    'apps/../.temrax/reports/toy.xml',
    './.temrax/reports/toy.xml',
    '-apps/.temrax/reports/toy.xml',
    'apps//.temrax/reports/toy.xml',
    'apps/.temrax/reports/toy.results.json',
    'apps/.temrax/reports/Toy.xml',
    '/apps/.temrax/reports/toy.xml',
  ])
    assert.equal(listingPath(path), null, path);
  assert.equal(
    reportOf({
      outputs: ['apps/one/.temrax/reports/m.extra.json', 'apps/one/.temrax/reports/m.xml'],
    }),
    'apps/one/.temrax/reports/m.xml',
  );
});

test('a member obligation is one step that runs in the member and writes below it', (t) => {
  const root = project(t, { 'package.json': '{}' });
  const answer = ask(root, memberRunner(), 'steps', {
    groups: [{ group: 'member', members: files }],
  });
  assert.equal(answer.outcome, 'answered');
  if (answer.outcome !== 'answered') return;
  assert.deepEqual(
    answer.output.steps.map((entry) => [
      entry.step.label,
      entry.step.members,
      entry.step.command.cwd,
      entry.step.command.args,
      entry.step.outputs,
      entry.report,
      entry.listing?.report,
    ]),
    [
      [
        'member-w1',
        ['apps/one/a.test.ts'],
        'apps/one',
        ['toy.mjs', '--report=.temrax/reports/member-w1.xml'],
        ['apps/one/.temrax/reports/member-w1.extra.json', 'apps/one/.temrax/reports/member-w1.xml'],
        { path: 'apps/one/.temrax/reports/member-w1.xml', stdout: false },
        'apps/one/.temrax/reports/member-w1.list.json',
      ],
      [
        'member-w2',
        ['apps/two/b.test.ts'],
        'apps/two',
        ['toy.mjs', '--report=.temrax/reports/member-w2.xml'],
        ['apps/two/.temrax/reports/member-w2.extra.json', 'apps/two/.temrax/reports/member-w2.xml'],
        { path: 'apps/two/.temrax/reports/member-w2.xml', stdout: false },
        'apps/two/.temrax/reports/member-w2.list.json',
      ],
    ],
  );
});

function memberStep() {
  const runner = memberRunner();
  const [obligation] = runner.obligations(files);
  const report = reportPath('member-w1', 'xml', obligation!.folder);
  return identifyStep({
    label: 'member-w1',
    class: 'test',
    testKind: 'member-unit',
    runner: 'member',
    members: ['apps/one/a.test.ts'],
    command: runner.command(obligation!, report),
    inputs: 'repository',
    outputs: [...runner.outputs(report)],
    resources: [],
    needs: { window: false, capture: false },
    fixed: false,
    risks: [],
    criteria: [],
  });
}

test('the obligation of a member step carries its folder from the step command', () => {
  assert.deepEqual(obligationOf(memberStep()), {
    name: '',
    members: ['apps/one/a.test.ts'],
    capture: false,
    folder: 'apps/one',
  });
});

test('inventory and evidence read the member listing found from the bound report path', (t) => {
  const root = project(t, {
    'package.json': '{}',
    'apps/one/.temrax/reports/member-w1.xml': '<testsuites/>',
    'apps/one/.temrax/reports/member-w1.extra.json': 'extra',
    'apps/one/.temrax/reports/member-w1.list.json': 'member listing',
    '.temrax/reports/member-w1.list.json': 'root listing',
  });
  let given: string | null = 'unset';
  const runner = memberRunner({
    read: (input) => {
      given = input.listing === null ? null : Buffer.from(input.listing).toString('utf8');
      return evidence;
    },
  });
  const step = memberStep();
  const own = [{ step: step.id, report: 'apps/one/.temrax/reports/member-w1.list.json' }];
  const listed = ask(root, runner, 'inventory', { steps: [step], reports: own });
  assert.deepEqual(listed.outcome === 'answered' && listed.output.steps[0]!.outcome, 'listed');
  const atRoot = [{ step: step.id, report: '.temrax/reports/member-w1.list.json' }];
  assert.deepEqual(ask(root, runner, 'inventory', { steps: [step], reports: atRoot }), {
    outcome: 'refused',
    reason: 'invalid_request',
  });
  const answer = ask(root, runner, 'evidence', {
    step,
    report: 'apps/one/.temrax/reports/member-w1.xml',
    exit: 0,
  });
  assert.equal(answer.outcome, 'answered');
  assert.equal(given, 'member listing');
});

test('an obligation that keeps no member is a suite no step lists: unavailable everywhere', (t) => {
  const root = project(t, { 'package.json': '{}' });
  // Another runner's definite claim takes the only file of the second member.
  const definite: StackRunner = {
    ...memberRunner(),
    runner: 'claimer',
    testKind: 'claimer-unit',
    wholeSuite: false,
    tests: () => ({ outcome: 'found', files: ['apps/two/b.test.ts'], definite: true }),
    obligations: (members) => [{ name: '', members, capture: false }],
  };
  const stack = nodeStack({ root, runners: [memberRunner(), definite] });
  const answer = <K extends StackOperation>(
    operation: K,
    input: Extract<StackRequest, { operation: K }>['input'],
  ) => {
    const request = stackRequestText<K>(operation, tree, input as never);
    return parseStackResponse<K>(serveStackRequest(request, stack), request);
  };
  for (const outcome of [
    answer('layout', { paths: files }),
    answer('affected', { changed: [] }),
    answer('steps', { groups: [{ group: 'member', members: ['apps/one/a.test.ts'] }] }),
  ])
    assert.deepEqual(
      [outcome.outcome, outcome.outcome === 'refused' && outcome.reason],
      ['refused', 'unavailable'],
    );
  // A runner whose obligations are none at all is unknown as well.
  const none = memberRunner({ obligations: () => [] });
  assert.deepEqual(ask(root, none, 'affected', { changed: [] }), {
    outcome: 'refused',
    reason: 'unavailable',
  });
});

test('diagnose names each runner that cannot read the project, with its reason', (t) => {
  const root = project(t, { 'package.json': '{}' });
  const unknown = (runner: string, reason?: string): StackRunner =>
    memberRunner({
      runner,
      tests: () => (reason === undefined ? { outcome: 'unknown' } : { outcome: 'unknown', reason }),
    });
  const stack = nodeStack({
    root,
    runners: [unknown('zeta', 'configuration_code'), memberRunner(), unknown('alpha')],
  });
  assert.deepEqual(stack.diagnose(), [
    { runner: 'alpha', reason: null },
    { runner: 'zeta', reason: 'configuration_code' },
  ]);
  assert.deepEqual(nodeStack({ root, runners: [memberRunner()] }).diagnose(), []);
});
