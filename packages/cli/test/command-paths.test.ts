import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import type { TestCommandConfig } from '@temrax/schema/config';
import { gitMarkerStore, readCommandChange, readMarker, selectCommands } from '@temrax/verify';
import { run } from '../src/cli.ts';
import { APPROVE, CONTRACT, MARKER_REF } from './support/verify-marker.ts';
import { gitPath, removeAll } from './support/world.ts';
import { EXIT } from '../src/outcome.ts';
import { contractHead } from '../../gate/test/support/world.ts';
import { type Host } from '../src/host.ts';
import { ABSENT_GREEN, APPROVER, gateWorld, git, teamGateConfig } from './support/gate-world.ts';
import { adapter } from './support/queue-world.ts';
import {
  command,
  commandWorld,
  configuration,
  makeRepository,
  TOOL,
} from './support/test-command.ts';
import {
  backend,
  web,
  docs,
  commands,
  all,
  reason,
  commandFiles as files,
  files as renameFiles,
} from './support/command-paths.ts';

const stackOf = (list: readonly TestCommandConfig[]) => ({
  adapter: 'command' as const,
  commands: list,
});
// The whole selection: what runs, and every command left out with its reason.
const answer = (
  list: readonly TestCommandConfig[],
  { run, skipped }: ReturnType<typeof selectCommands>,
  expected: readonly string[],
) => {
  assert.deepEqual(run.map((c) => c.name).sort(), expected);
  assert.deepEqual(
    skipped,
    list.filter((c) => !expected.includes(c.name)).map(({ name }) => ({ name, reason })),
  );
};

const owned = (name: string, paths?: string[]) => command({ name, paths });
const protectedScope = [
  owned('backend', ['backend/', 'shared/']),
  owned('docs', ['docs/']),
  owned('web', ['.mvn/wrapper/', 'shared/', 'temrax.config.json', 'web/']),
];
const withLint = [...protectedScope, owned('lint')];
const unscoped = all.map((name) => owned(name));

test('one changed set selects the owners, or everything when a path has none', () => {
  for (const [list, changed, expected] of [
    [commands, ['shared/a'], ['backend', 'web']],
    [commands, ['WEB/a'], all],
    [commands, ['web-old/a'], all],
    [commands, ['README', 'web/a'], all],
    [commands, ['shared/a', 'temrax.config.json'], all],
    [protectedScope, ['backend/a'], ['backend']],
    [withLint, ['web/a'], ['lint', 'web']],
    [withLint, ['README', 'web/a'], ['backend', 'docs', 'lint', 'web']],
    [unscoped, ['web/a'], all],
    [protectedScope, ['temrax.config.json'], all],
    [protectedScope, ['shared/a', 'temrax.config.json'], all],
  ] as const)
    answer(list, selectCommands(stackOf(list), changed), expected);
});

test('a rename selects by both of its paths, in exact spelling', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-rename-')));
  t.after(() => removeAll(root));
  const repository = makeRepository(root, renameFiles);
  const base = git(repository, ['rev-parse', 'HEAD']);
  const move = (from: string, to: string) => git(repository, ['mv', from, to]);
  for (const [list, rename, changed, expected] of [
    [commands, () => move('backend/a', 'outside'), ['backend/a', 'outside'], all],
    [
      commands,
      () => {
        mkdirSync(join(repository, 'web'), { recursive: true });
        move('outside-file', 'web/moved-in');
      },
      ['outside-file', 'web/moved-in'],
      all,
    ],
    [
      commands,
      () => {
        // Two steps with the emptied folder removed work the same on Windows and Linux.
        move('web/existing', 'rename-case.tmp');
        rmSync(join(repository, 'web'), { recursive: true, force: true });
        mkdirSync(join(repository, 'Web'));
        move('rename-case.tmp', 'Web/existing');
      },
      ['Web/existing', 'web/existing'],
      all,
    ],
    [
      protectedScope,
      () => move('backend/a', 'backend/moved'),
      ['backend/a', 'backend/moved'],
      ['backend'],
    ],
  ] as const) {
    git(repository, ['switch', '--quiet', '--detach', base]);
    rename();
    git(repository, ['commit', '-qm', 'Rename']);
    const head = git(repository, ['rev-parse', 'HEAD']);
    const change = await readCommandChange(
      { repository, git: gitPath() },
      base,
      head,
      stackOf(list),
    );
    assert.deepEqual(change.changed, changed);
    assert.equal(change.recovered, false);
    answer(list, change.commands, expected);
  }
});

test('an unscoped check cannot hide an unowned file or a wrapper', () => {
  const stack = {
    adapter: 'command',
    commands: [
      { ...backend, tool: './mvnw', wrapper: ['mvnw', 'web/wrapper/'] },
      { ...web, paths: ['shared/', 'temrax.config.json', 'web/'] },
      docs,
      command({ name: 'lint' }),
    ],
  };
  const run = (paths: readonly string[] | null) =>
    selectCommands(stack, paths).run.map((c) => c.name);
  for (const paths of [
    null,
    [],
    ['web-old/a'],
    ['WEB/a'],
    ['web./a'],
    ['web/a', 'README'],
    ['temrax.config.json'],
    ['TEMRAX.CONFIG.JSON'],
    ['web/wrapper/a'],
    ['MVNW'],
  ])
    assert.deepEqual(run(paths), ['backend', 'web', 'docs', 'lint']);
  for (const path of ['web/a', 'web']) assert.deepEqual(run([path]), ['web', 'lint']);
  assert.deepEqual(run(['shared/a']), ['backend', 'web', 'lint']);
  // `"paths": "repository"` means "always run me", never "I own this path".
  const repoLint = { ...web, name: 'repo-lint', paths: 'repository' as const };
  assert.deepEqual(
    selectCommands({ adapter: 'command', commands: [backend, repoLint] }, [
      'pnpm-lock.yaml',
    ]).run.map((c) => c.name),
    ['backend', 'repo-lint'],
  );
  assert.deepEqual(
    selectCommands({ adapter: 'command', commands: [backend, docs, repoLint] }, ['docs/a']).run.map(
      (c) => c.name,
    ),
    ['docs', 'repo-lint'],
  );
  // Exact file prefix matches only that exact file, never a sibling with a shared prefix.
  const cfg = command({ name: 'cfg', paths: ['app.json'] });
  assert.deepEqual(
    selectCommands({ adapter: 'command', commands: [cfg, docs, repoLint] }, ['app.json']).run.map(
      (c) => c.name,
    ),
    ['cfg', 'repo-lint'],
  );
  assert.deepEqual(
    selectCommands({ adapter: 'command', commands: [cfg, docs, repoLint] }, [
      'app.json.bak',
    ]).run.map((c) => c.name),
    ['cfg', 'docs', 'repo-lint'],
  );
});

test('the serialized gate accepts the same web-only selection confirmed by the team', async (t) => {
  const config = configuration(commands);
  const w = await gateWorld(t, {
    configText: JSON.stringify({
      ...config,
      ...teamGateConfig.extra,
      mergeGovernance: { ...config.mergeGovernance, approvers: [APPROVER] },
    }),
    contract: { ...contractHead({ risks: [], surfaces: [] }), criteria: [] },
    files: {
      ...files,
      'package.json': '{}',
      'tool.mjs': TOOL,
      '.gitignore': 'target/\n.temrax/\n',
    },
    delivery: { 'web/a': 'new' },
  });
  git(w.bare, ['config', '--local', 'temrax.account', APPROVER]);
  const host: Host = {
    ...w.host,
    execution: (slot) => (basename(slot) === 'adapter' ? adapter : w.host.execution(slot)),
  };
  const invoke = async (args: string[]) => {
    const exit = await w.run(args, host);
    const line = w.last();
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    return line;
  };
  const common = [
    '--repository',
    w.checkout,
    '--base',
    w.base,
    '--git',
    gitPath(),
    '--contract',
    w.contractFile,
  ];
  const confirmed = await invoke(['verify', 'confirm', ...common, '--head', w.head, ...APPROVE]);
  git(w.checkout, ['switch', '--detach', confirmed.plan.head]);
  const checked = await invoke(['verify', 'run', ...common, '--approval', confirmed.approval]);
  assert.deepEqual(
    checked.plan.groups.map(({ group }: { group: string }) => group),
    ['web'],
  );
  const gated = await invoke(
    w.gateArgs().map((arg) => (arg === ABSENT_GREEN ? checked.green : arg)),
  );
  assert.equal(gated.outcome, 'merged');
  assert.equal(git(w.bare, ['rev-parse', 'main^{tree}']), confirmed.subject.tree);
});

test('a missing selected tool still accounts for every skipped command', async (t) => {
  const config = configuration([backend, { ...web, tool: 'missing-temrax-tool' }, docs]);
  const world = commandWorld(t, files, config, { 'web/a': 'new' });
  const { exit, line } = await world.verify();
  assert.equal(exit, EXIT.domainBlocked);
  assert.equal(line.reason, 'tool_missing');
  assert.equal(line.detail.command, 'web');
  assert.deepEqual(line.skippedCommands, [
    { name: 'backend', reason },
    { name: 'docs', reason },
  ]);
});

for (const [path, complete] of [
  ['web/a', false],
  ['README', true],
] as const) {
  test('an aggregate requires repository coverage to advance after editing ' + path, async (t) => {
    const world = commandWorld(t, { ...files, 'package.json': '{}' }, configuration(commands), {
      [path]: 'new',
    });
    const { repository, host, head, base, lines } = world;
    const git = gitPath();
    const contract = join(world.root, 'contract.json');
    writeFileSync(contract, JSON.stringify(CONTRACT));
    const common = [
      '--repository',
      repository,
      '--base',
      base,
      '--git',
      git,
      '--contract',
      contract,
    ];
    assert.equal(await run(['verify', 'approve', ...common, ...APPROVE], host), EXIT.passed);
    const { approval } = JSON.parse(lines.at(-1)!);
    await run(
      ['verify', 'aggregate', ...common, '--approval', approval, '--assign-candidate', head],
      host,
    );
    const result = JSON.parse(lines.at(-1)!);
    assert.equal(
      result.aggregate?.end?.outcome,
      complete ? 'advanced' : 'kept',
      JSON.stringify(result),
    );
    const { marker } = await readMarker(gitMarkerStore({ repository, git, ref: MARKER_REF }));
    assert.equal(marker?.running, null);
    assert.equal(marker?.lastGreen, complete ? head : null);
  });
}

test('a tracked report blocks even an omitted producer, an omitted missing tool does not', async (t) => {
  for (const tracked of [true, false]) {
    const omitted = {
      ...backend,
      tool: 'missing-temrax-tool',
      reports: [{ files: tracked ? 'docs/junit.xml' : 'out/junit.xml' }],
    };
    const world = commandWorld(t, files, configuration([omitted, web, docs]), {
      'docs/junit.xml': 'tracked',
    });
    const { exit, line } = await world.verify();
    assert.equal(exit, tracked ? EXIT.domainBlocked : EXIT.passed, JSON.stringify(line));
    if (tracked) {
      assert.equal(line.reason, 'report_tracked');
      assert.equal(line.detail.command, 'backend');
    } else
      assert.deepEqual(
        line.plan.groups.map(({ group }: { group: string }) => group),
        ['docs'],
      );
  }
});

test('team confirmation cannot exclude either owner of a shared edit', async (t) => {
  const config = configuration(commands);
  const w = await gateWorld(t, {
    configText: JSON.stringify({
      ...config,
      ...teamGateConfig.extra,
      mergeGovernance: { ...config.mergeGovernance, approvers: [APPROVER] },
    }),
    contract: { ...contractHead({ risks: [], surfaces: [] }), criteria: [] },
    files: {
      ...files,
      'package.json': '{}',
      'tool.mjs': TOOL,
      '.gitignore': 'target/\n.temrax/\n',
    },
    delivery: { 'shared/a': 'new' },
  });
  git(w.bare, ['config', '--local', 'temrax.account', APPROVER]);
  const host: Host = {
    ...w.host,
    execution: (slot) => (basename(slot) === 'adapter' ? adapter : w.host.execution(slot)),
  };
  const args = [
    'verify',
    'confirm',
    '--repository',
    w.checkout,
    '--base',
    w.base,
    '--git',
    gitPath(),
    '--contract',
    w.contractFile,
    '--head',
    w.head,
    ...APPROVE,
  ];
  for (const group of ['backend', 'web']) {
    assert.equal(
      await w.run([...args, '--exclude', group], host),
      EXIT.refused,
      JSON.stringify(w.last()),
    );
    assert.equal(w.last().refusal, 'invalid_option');
  }
  assert.equal(await w.run(args, host), EXIT.passed, JSON.stringify(w.last()));
  assert.deepEqual(
    w.last().plan.groups.map(({ mandatory }: { mandatory: string }) => mandatory),
    ['paths', 'paths'],
  );
});

test('a working diff restores all tools only for the exact confirmed recovery plan', async (t) => {
  const {
    baseConfiguration,
    changedPaths,
    expectedCommandPlan,
    planBinding,
    repositoryHead,
    treeOf,
  } = await import('@temrax/verify');
  const { commandProfile } = await import('../src/commands/profile.ts');
  const world = commandWorld(t, files, configuration(commands), { 'web/a': 'new' });
  const { base, head, repository, host } = world;
  const candidate = { repository, git: gitPath() };
  const config = await baseConfiguration(candidate, base);
  const paths = await changedPaths(candidate, base, head);
  assert.deepEqual(paths, ['web/a']);
  const plan = expectedCommandPlan(base, config, paths, true);
  const binding = planBinding({
    base,
    head,
    tree: await treeOf(candidate, head),
    basePlan: plan,
    contract: repositoryHead(),
    profile: '0'.repeat(64),
  });
  const tools = async (confirmed: typeof binding) => {
    const profile = await commandProfile({
      candidate,
      host,
      base,
      configuration: config,
      state: world.root,
      tools: new Map(),
      confirmed,
    });
    return [...profile.tools.keys()].sort();
  };
  assert.deepEqual(await tools(binding), ['command-backend', 'command-docs', 'command-web']);
  for (const field of ['head', 'tree', 'base', 'basePlan'])
    assert.deepEqual(
      await tools({ ...binding, [field]: '0'.repeat(binding.head.length) }),
      ['command-web'],
      field,
    );
});
