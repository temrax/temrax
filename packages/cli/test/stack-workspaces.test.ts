// The installed `node` adapter with its three runners on a workspace project: Vitest declared only
// in members, Playwright at the root with a configuration the runner reads. A changed unit test is
// a test the plan runs, never source; a workspace declaration the runners cannot read leaves no
// plan at all. Answered in process through the adapter's own request handling; invented project.
import assert from 'node:assert/strict';
import { bindLaunchers, launcherIdentity, projectLockfile, projectTools } from '@temrax/stack-node';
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
import { lockfileOf } from '../../stack-node/test/support/lockfile.ts';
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

/**
 * The answer without the one part of it that only an installed Vitest decides: whether its listing
 * gets the option that Vitest knows from 4.1.0 on. The listing cannot start before the installation.
 */
function planOf(answer: ReturnType<typeof ask<'steps'>>) {
  if (answer.outcome !== 'answered') return answer;
  const steps = answer.output.steps.map((entry) => ({
    ...entry,
    listing: entry.listing && {
      ...entry.listing,
      args: entry.listing.args.filter((argument) => argument !== '--staticParse=false'),
    },
  }));
  return { ...answer, output: { steps } };
}

for (const [group, name, file, version, bin] of [
  ['vitest', 'vitest', 'src/sum.test.ts', '4.1.10', 'vitest.mjs'],
  ['playwright', '@playwright/test', 'e2e/home.spec.ts', '1.61.1', 'cli.js'],
] as const) {
  test(`the ${group} plan binds the lockfile before any launcher is installed`, (t) => {
    const manifest = { name: 'demo', version: '1.0.0', devDependencies: { [name]: version } };
    const installed = {
      version,
      resolved: `https://registry.npmjs.org/${name}/-/tool-${version}.tgz`,
      integrity: 'sha512-' + Buffer.alloc(64, 17).toString('base64'),
      bin: { [group]: bin },
    };
    const location = 'node_modules/' + name;
    const root = project(t, {
      'package.json': JSON.stringify(manifest),
      'package-lock.json': JSON.stringify({
        lockfileVersion: 3,
        packages: { '': manifest, [location]: installed },
      }),
      ...(group === 'playwright'
        ? { 'playwright.config.ts': "export default { testDir: 'e2e' };\n" }
        : {}),
      [file]: '',
    });
    const steps = () => ask(root, 'steps', { groups: [{ group, members: [file] }] });
    const before = steps();
    assert.equal(before.outcome, 'answered', JSON.stringify(before));
    if (before.outcome !== 'answered') return;
    const entry = before.output.steps[0]!;
    const tool = entry.step.command.tool;
    assert.match(tool, /^pkg-[a-f0-9]{48}$/u);
    assert.equal(entry.listing?.tool, tool);
    assert.equal(bindLaunchers(root, [tool])[0]?.outcome, 'missing');
    mkdirSync(join(root, location), { recursive: true });
    writeFileSync(
      join(root, location, 'package.json'),
      JSON.stringify({ name, version, bin: installed.bin }),
    );
    writeFileSync(join(root, location, bin), "throw new Error('planning started a project tool')");
    const evidence = join(root, 'node_modules/.package-lock.json');
    writeFileSync(
      evidence,
      JSON.stringify({ lockfileVersion: 3, packages: { [location]: installed } }),
    );
    assert.deepEqual(planOf(steps()), before);
    for (const other of ['typescript', group === 'vitest' ? '@playwright/test' : 'vitest']) {
      const declared = {
        ...manifest,
        devDependencies: { [name]: version, [other]: 'npm:other@1.0.0' },
      };
      writeFileSync(join(root, 'package.json'), JSON.stringify(declared));
      writeFileSync(
        join(root, 'package-lock.json'),
        JSON.stringify({
          lockfileVersion: 3,
          packages: {
            '': declared,
            [location]: installed,
            ['node_modules/' + other]: { ...installed, name: 'other', version: '1.0.0' },
          },
        }),
      );
      const parsed = projectLockfile(root);
      assert.equal(parsed.outcome, 'read');
      assert.equal(launcherIdentity(parsed.lockfile, '.', projectTools[group]).outcome, 'found');
      const alias =
        other === 'typescript' ? 'compiler' : group === 'vitest' ? 'playwright' : 'vitest';
      assert.equal(launcherIdentity(parsed.lockfile, '.', projectTools[alias]).outcome, 'unknown');
      assert.equal(bindLaunchers(root, [tool])[0]?.outcome, 'bound');
      // An unresolvable second test runner still leaves test ownership unknown.
      if (other === 'typescript') assert.deepEqual(planOf(steps()), before);
      else assert.equal(steps().outcome, 'refused');
    }
    const [bound] = bindLaunchers(root, [tool]);
    assert.equal(bound?.outcome, 'bound');
    assert.equal(bound?.launcher, join(root, location, bin));
    writeFileSync(
      evidence,
      JSON.stringify({
        lockfileVersion: 3,
        packages: {
          [location]: {
            ...installed,
            integrity: 'sha512-' + Buffer.alloc(64, 18).toString('base64'),
          },
        },
      }),
    );
    assert.equal(bindLaunchers(root, [tool])[0]?.outcome, 'integrity_mismatch');
    // A tool's own unresolved declaration still blocks planning and rebinding an old plan.
    const aliased = { ...manifest, devDependencies: { [name]: 'npm:other@1.0.0' } };
    writeFileSync(join(root, 'package.json'), JSON.stringify(aliased));
    writeFileSync(
      join(root, 'package-lock.json'),
      JSON.stringify({ lockfileVersion: 3, packages: { '': aliased, [location]: installed } }),
    );
    assert.equal(steps().outcome, 'refused');
    assert.equal(bindLaunchers(root, [tool])[0]?.outcome, 'unreadable');
  });
}

test('a clean pnpm plan identifies each workspace tool and refuses a broken lock after install', (t) => {
  const lock = lockfileOf(workspaceProject);
  const root = project(t, {
    ...Object.fromEntries(
      Object.entries(workspaceProject).filter(([path]) => !path.includes('node_modules/')),
    ),
    'pnpm-lock.yaml': lock,
  });
  const steps = () =>
    ask(root, 'steps', {
      groups: [
        { group: 'playwright', members: ['e2e/home.spec.ts'] },
        { group: 'vitest', members: ['apps/web/src/view.test.ts', 'libs/core/src/sum.test.ts'] },
      ],
    });
  const before = steps();
  assert.equal(before.outcome, 'answered', JSON.stringify(before));
  if (before.outcome !== 'answered') return;
  const tools = before.output.steps.map(({ step }) => step.command.tool);
  assert.equal(new Set(tools).size, 3);
  for (const tool of tools) assert.match(tool, /^pkg-[a-f0-9]{48}$/u);

  for (const [path, text] of Object.entries(workspaceProject)) {
    if (!path.includes('node_modules/')) continue;
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  mkdirSync(join(root, 'node_modules/.pnpm'), { recursive: true });
  writeFileSync(join(root, 'node_modules/.pnpm/lock.yaml'), lock);
  assert.deepEqual(planOf(steps()), before);
  assert.deepEqual(
    bindLaunchers(root, tools).map(({ outcome }) => outcome),
    ['bound', 'bound', 'bound'],
  );
  writeFileSync(join(root, 'pnpm-lock.yaml'), 'broken');
  assert.equal(steps().outcome, 'refused');
  assert.equal(
    bindLaunchers(root, tools).every(({ outcome }) => outcome !== 'bound'),
    true,
  );
});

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
