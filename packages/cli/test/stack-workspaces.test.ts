// The installed `node` adapter with its three runners on a workspace project: Vitest declared only
// in members, Playwright at the root with a configuration the runner reads. A changed unit test is
// a test the plan runs, never source; a workspace declaration the runners cannot read leaves no
// plan at all. Answered in process through the adapter's own request handling; invented project.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  parseStackResponse,
  stackRequestText,
  type StackOperation,
  type StackRequest,
} from '@temrax/schema/stack-protocol';
import { composeStack, serveStack } from '../src/stacks.ts';

const tree = 'd'.repeat(40);
const vitestDeclared = JSON.stringify({ devDependencies: { vitest: '4.1.10' } });
const vitestIn = (folder: string) => ({
  [`${folder}/node_modules/vitest/package.json`]: JSON.stringify({
    name: 'vitest',
    version: '4.1.10',
    bin: { vitest: './vitest.mjs' },
  }),
  [`${folder}/node_modules/vitest/vitest.mjs`]: '',
});
const workspaceProject = {
  'package.json': JSON.stringify({ devDependencies: { '@playwright/test': '1.61.1' } }),
  'node_modules/@playwright/test/package.json': JSON.stringify({
    name: '@playwright/test',
    version: '1.61.1',
    bin: { playwright: 'cli.js' },
  }),
  'node_modules/@playwright/test/cli.js': '',
  'playwright.config.ts': "export default { testDir: 'e2e' };\n",
  'e2e/home.spec.ts': '',
  'pnpm-workspace.yaml': 'packages:\n  - apps/*\n  - libs/*\n',
  'apps/web/package.json': vitestDeclared,
  ...vitestIn('apps/web'),
  'apps/web/src/view.ts': '',
  'apps/web/src/view.test.ts': '',
  'libs/core/package.json': vitestDeclared,
  ...vitestIn('libs/core'),
  'libs/core/src/sum.ts': '',
  'libs/core/src/sum.test.ts': '',
};

function project(t: TestContext, files: Readonly<Record<string, string>>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'temrax-stack-workspaces-')));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

function ask<K extends StackOperation>(
  root: string,
  operation: K,
  input: Extract<StackRequest, { operation: K }>['input'],
) {
  const request = stackRequestText<K>(operation, tree, input as never);
  return parseStackResponse<K>(serveStack('node', root, request), request);
}

test('a changed unit test of a member is a test the plan runs, never source', (t) => {
  const root = project(t, workspaceProject);
  const layout = ask(root, 'layout', {
    paths: ['libs/core/src/sum.test.ts', 'libs/core/src/sum.ts'],
  });
  assert.deepEqual(layout.outcome === 'answered' && layout.output.classes, [
    { path: 'libs/core/src/sum.test.ts', class: 'test' },
    { path: 'libs/core/src/sum.ts', class: 'source' },
  ]);
  const affected = ask(root, 'affected', { changed: ['libs/core/src/sum.test.ts'] });
  assert.equal(affected.outcome, 'answered');
  if (affected.outcome !== 'answered') return;
  assert.deepEqual(affected.output.groups, [
    { group: 'playwright', members: ['e2e/home.spec.ts'] },
    { group: 'vitest', members: ['apps/web/src/view.test.ts', 'libs/core/src/sum.test.ts'] },
  ]);
  assert.deepEqual(affected.output.unknown, []);
  const steps = ask(root, 'steps', {
    groups: [
      { group: 'vitest', members: ['apps/web/src/view.test.ts', 'libs/core/src/sum.test.ts'] },
    ],
  });
  assert.equal(steps.outcome, 'answered');
  if (steps.outcome !== 'answered') return;
  assert.deepEqual(
    steps.output.steps.map((entry) => [
      entry.step.label,
      entry.step.members,
      entry.step.command.cwd,
      entry.qualification.outcome,
      entry.report?.path,
      entry.listing?.cwd,
      entry.listing?.report,
    ]),
    [
      [
        'vitest-w1',
        ['apps/web/src/view.test.ts'],
        'apps/web',
        'qualified',
        'apps/web/.temrax/reports/vitest-w1.xml',
        'apps/web',
        'apps/web/.temrax/reports/vitest-w1.list.json',
      ],
      [
        'vitest-w2',
        ['libs/core/src/sum.test.ts'],
        'libs/core',
        'qualified',
        'libs/core/.temrax/reports/vitest-w2.xml',
        'libs/core',
        'libs/core/.temrax/reports/vitest-w2.list.json',
      ],
    ],
  );
  assert.deepEqual(composeStack('node', root).diagnose(), []);
});

test('a workspace declaration the runners cannot read leaves no plan, never one without its tests', (t) => {
  const root = project(t, {
    ...workspaceProject,
    'pnpm-workspace.yaml': 'packages:\n  - "apps/**"\n',
  });
  for (const answer of [
    ask(root, 'layout', { paths: ['libs/core/src/sum.test.ts'] }),
    ask(root, 'affected', { changed: ['libs/core/src/sum.test.ts'] }),
  ])
    assert.deepEqual(
      [answer.outcome, answer.outcome === 'refused' && answer.reason],
      ['refused', 'unavailable'],
    );
  assert.deepEqual(composeStack('node', root).diagnose(), [
    { runner: 'node', reason: 'workspace_unread' },
    { runner: 'playwright', reason: 'workspace_unread' },
    { runner: 'vitest', reason: 'workspace_unread' },
  ]);
});

test('a Playwright configuration that is code is named to the operator, and nothing is planned', (t) => {
  const root = project(t, {
    ...workspaceProject,
    'playwright.config.ts':
      "import { shared } from './shared.ts';\nexport default { ...shared };\n",
  });
  const affected = ask(root, 'affected', { changed: [] });
  assert.deepEqual(
    [affected.outcome, affected.outcome === 'refused' && affected.reason],
    ['refused', 'unavailable'],
  );
  assert.deepEqual(composeStack('node', root).diagnose(), [
    { runner: 'playwright', reason: 'configuration_code' },
  ]);
});
