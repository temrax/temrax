import assert from 'node:assert/strict';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import {
  decisionRecord,
  diffDigest,
  judgeDelivery,
  qaBaseMoved,
  qaResults,
  renderGateReport,
} from '@temrax/gate';
import { canonicalGovernanceText, governanceRecordDigest } from '@temrax/schema/governance';
import { enforcingCovers, basePlan, canonicalJson, selectCommands, sha256 } from '@temrax/verify';
import { gateRepository } from '../../gate/test/support/repository.ts';
import {
  configOf,
  contractDigest,
  deliveryOf,
  digestOf,
  projectText,
  received,
  roleResult,
} from '../../gate/test/support/world.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { run } from '../src/cli.ts';
import { commandStack } from '../src/commands/adapter.ts';
import { project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { git } from './support/gate-world.ts';
import { setup as qaWorld } from './support/qa-world.ts';
import { command, configuration, makeRepository } from './support/test-command.ts';
import { makeHost } from './support/world.ts';

const options = {
  version: 8,
  extra: { qa: { required: [{ role: 'qa', paths: ['src/'] }] } },
} as const;
const config = configOf(options);

for (const [label, path, source, moved, link] of [
  ['dynamic import', 'src/use.ts', 'import(name)', 'src/idle.ts'],
  ['template import', 'src/use.ts', 'import(`./${name}.ts`)', 'src/idle.ts'],
  ['glob', 'src/use.ts', 'import.meta.globEager("./*.ts")', 'src/idle.ts'],
  [
    'loader',
    'src/use.ts',
    "import {createRequire} from 'node:module'; createRequire(import.meta.url)",
    'src/idle.ts',
  ],
  ['absolute web path', 'src/use.ts', "import '/lib/price.js'", 'src/real/tax.js', 'lib'],
  ['absolute Python module', 'src/use.py', 'import lib.price', 'src/real/tax.py', 'lib'],
  [
    'Python package below source root',
    'src/use.py',
    'from shop.lib import price',
    'src/real/tax.py',
    'python/shop/lib',
  ],
  ['quoted apostrophe', 'src/use.ts', 'import "../shop\'s/price.js"', "shop's/price.js"],
  ['hash import', 'src/use.ts', "import '#money/price'", 'money/price.ts'],
  ['line comment', 'src/use.ts', "import {rate} from // shared\n 'money/price'", 'money/price.ts'],
  ['relative name', 'src/use.ts', "import '../my-lib/price-tag.js'", 'my_lib/price_tag.ts'],
] as const) {
  test(`QA rechecks ${label} on both sides of the delivery`, async (t) => {
    const repo = gateRepository(t, {
      config: options,
      baseFiles: {
        [path]: '',
        [moved]: 'old',
        ...(link ? { [moved.replace('tax.', 'price.')]: 'old' } : {}),
        'package.json': '{"imports":{"#money/*":"./money/*.ts"}}',
      },
      delivery: {},
    });
    let anchor = repo.base;
    if (link) {
      const target = link === 'lib' ? 'src/real' : '../../src/real';
      const helper = repo.commitOn(anchor, { 'link-target': target });
      const blob = repo.run('rev-parse', helper + ':link-target');
      const plain = repo.commitOn(anchor, { [path]: source });
      const advance = repo.commitOn(anchor, { [moved]: 'new' });
      assert.equal(
        await qaBaseMoved(repo.git, { base: advance, head: plain }, anchor, config),
        false,
      );
      repo.run('checkout', '--quiet', '--detach', anchor);
      repo.run('update-index', '--add', '--cacheinfo', `120000,${blob},${link}`);
      repo.run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Track directory link');
      repo.run('checkout-index', '--', link);
      anchor = repo.run('rev-parse', 'HEAD');
    }
    for (const before of [false, true]) {
      const start = before ? repo.commitOn(anchor, { [path]: source }) : anchor;
      const head = repo.commitOn(start, { [path]: before ? '' : source });
      if (link) assert.match(repo.run('ls-tree', head, '--', link), /^120000 /u);
      const plan = received(roleResult({ base: start, head: start }));
      for (const [file, stale] of [
        ['docs/other.md', false],
        [moved, true],
      ] as const) {
        const base = repo.commitOn(start, { [file]: 'new' });
        assert.equal(await qaBaseMoved(repo.git, { base, head }, start, config), stale, file);
        for (const candidate of [head, repo.mergeOf(base, head)]) {
          const [result] = await qaResults(
            repo.git,
            { base, head: candidate },
            config,
            plan.record.binding.request,
            [plan],
          );
          assert.equal(result?.validity.status, stale ? 'stale' : 'effective', file);
          assert.equal(result?.digest, plan.digest);
        }
      }
    }
  });
}

test('QA compares complete path segments and keeps near misses', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    delivery: { 'src/subject.ts': "import '../other/d.ts'" },
  });
  const plan = received(roleResult({ base: repo.base, head: repo.base }));
  const blob = repo.run('rev-parse', repo.base + ':src/b.ts');
  // Keep names with Windows-incompatible endings in Git trees only.
  for (const suffix of ['.', ' ', ''])
    for (const [path, want] of [
      [`SRC${suffix}/SUBJECT.TS${suffix}`, 'stale'],
      [`Other${suffix}/D.TS${suffix}`, 'stale'],
      [`.Temrax${suffix}/TEST-CONCEPT.MD${suffix}`, 'stale'],
      [`OtherX${suffix}/D.TS${suffix}`, 'effective'],
    ] as const) {
      const [folder, file] = path.split('/');
      const child = git(repo.git.repository, ['mktree'], `100644 blob ${blob}\t${file}\n`);
      const root = git(
        repo.git.repository,
        ['mktree'],
        `${repo.run('ls-tree', repo.base)}\n040000 tree ${child}\t${folder}\n`,
      );
      const base = repo.run('commit-tree', root, '-p', repo.base, '-m', 'Variant');
      assert.equal(repo.run('diff', '--name-only', '-z', repo.base, base), path + '\0');
      const [entry] = await qaResults(
        repo.git,
        { base, head: repo.head },
        config,
        plan.record.binding.request,
        [plan],
      );
      assert.equal(entry?.validity.status, want, JSON.stringify(path));
    }
});

test('a deleted gitlink was unreadable on the base alone', async (t) => {
  const repo = gateRepository(t, { config: options });
  function linked(tree: string, parent: string) {
    repo.run('read-tree', tree);
    repo.run('update-index', '--add', '--cacheinfo', `160000,${repo.base},src/module`);
    return repo.run('commit-tree', repo.run('write-tree'), '-p', parent, '-m', 'Link');
  }
  const movement = repo.commitOn(repo.base, { 'src/b.ts': 'moved' });
  const unrelated = repo.commitOn(repo.base, { 'other.md': 'moved' });
  const start = linked(repo.base, repo.base);
  const head = repo.run('commit-tree', repo.base + '^{tree}', '-p', start, '-m', 'Remove link');
  const plan = received(roleResult({ base: start, head: start }));
  for (const [file, want] of [
    ['src/b.ts', 'stale'],
    ['other.md', 'effective'],
  ] as const) {
    const base = linked(file === 'src/b.ts' ? movement : unrelated, start);
    assert.equal(repo.run('diff', '--name-only', start, base), file);
    assert.equal(repo.run('diff', '--name-only', start, head), 'src/module');
    const [entry] = await qaResults(repo.git, { base, head }, config, plan.record.binding.request, [
      plan,
    ]);
    assert.equal(entry?.validity.status, want, file);
  }
});

test('a renamed QA profile invalidates even when every other field is identical', async (t) => {
  const repo = gateRepository(t, { config: options });
  const plan = received(roleResult({ base: repo.base, head: repo.base }));
  const project = projectText(options).replaceAll('"opus"', '"renamed"');
  const base = repo.commitOn(repo.base, { 'temrax.config.json': project });
  const next = resolveConfig({ project });
  assert.deepEqual(
    next.models.find((m) => m.id === 'renamed'),
    { ...config.models.find((m) => m.id === 'opus'), id: 'renamed' },
  );
  const [entry] = await qaResults(
    repo.git,
    { base, head: repo.mergeOf(base, repo.head) },
    next,
    plan.record.binding.request,
    [plan],
  );
  assert.equal(entry?.validity.status, 'stale');
});

test('recovering history restores the same plan after an unrelated edit', async (t) => {
  const repo = gateRepository(t, { config: options });
  const plan = received(roleResult({ base: repo.base, head: repo.base }));
  const base = repo.commitOn(repo.base, { 'src/b.ts': 'next' });
  const head = repo.mergeOf(base, repo.head);
  const boundary = join(repo.git.repository, '.git', 'shallow');
  writeFileSync(boundary, base + '\n');
  for (const expected of ['unknown', 'effective']) {
    if (expected === 'effective') unlinkSync(boundary);
    const [entry] = await qaResults(repo.git, { base, head }, config, plan.record.binding.request, [
      plan,
    ]);
    assert.equal(entry?.validity.status, expected);
    assert.equal(entry?.digest, plan.digest);
  }
});

test('only judged imports on either side count before and after merging', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    baseFiles: {
      'pkg/package.json': '{"name":"@app/lib"}',
      'src/use.py': 'from . import old',
      'pkg/price.ts': 'old',
      'src/old.py': 'old',
      'src/new.py': 'old',
      'src/other.py': 'old',
    },
    delivery: {},
  });
  for (const before of [true, false]) {
    const start = repo.commitOn(repo.base, { 'src/use.ts': before ? "import '@app/lib'" : '' });
    const head = repo.commitOn(start, {
      'src/use.ts': before ? '' : "import '@app/lib'",
      'src/use.py': 'from . import new',
      'unjudged.py': 'import other',
    });
    const plan = received(roleResult({ base: start, head: start }));
    for (const [path, want] of [
      ['pkg/price.ts', 'stale'],
      ['src/old.py', 'stale'],
      ['src/new.py', 'stale'],
      ['src/other.py', 'effective'],
      ['other/price.ts', 'effective'],
    ] as const) {
      const base = repo.commitOn(start, { [path]: 'new' });
      for (const candidate of [head, repo.mergeOf(base, head)]) {
        const [entry] = await qaResults(
          repo.git,
          { base, head: candidate },
          config,
          plan.record.binding.request,
          [plan],
        );
        assert.equal(entry?.validity.status, want, path);
      }
    }
  }
});

test('a tracked file link falls back where a regular file keeps the same plan', async (t) => {
  const repo = gateRepository(t, {
    config: options,
    baseFiles: { 'src/real.ts': 'old', 'src/price.ts': 'real.ts' },
    delivery: {},
  });
  const blob = repo.run('rev-parse', repo.base + ':src/price.ts');
  const use = repo.commitOn(repo.base, { 'src/use.ts': "import './price.ts'" });
  const neighbour = repo.commitOn(repo.base, { 'src/b.ts': 'new' });
  for (const mode of ['100644', '120000']) {
    function side(tree: string, parent: string) {
      repo.run('read-tree', tree);
      repo.run('update-index', '--add', '--cacheinfo', `${mode},${blob},src/price.ts`);
      return repo.run('commit-tree', repo.run('write-tree'), '-p', parent, '-m', 'Price mode');
    }
    const start = side(repo.base, repo.base);
    const head = side(use, start);
    const base = side(neighbour, start);
    assert.equal(repo.run('diff', '--name-only', start, head), 'src/use.ts');
    assert.equal(repo.run('diff', '--name-only', start, base), 'src/b.ts');
    assert.equal(repo.run('ls-tree', head, '--', 'src/price.ts').split(' ')[0], mode);
    const plan = received(roleResult({ base: start, head: start }));
    const [entry] = await qaResults(repo.git, { base, head }, config, plan.record.binding.request, [
      plan,
    ]);
    assert.equal(entry?.validity.status, mode === '120000' ? 'stale' : 'effective');
  }
});

test(
  'an empty draft writes no record and makes no call before the base is merged',
  compiledToyOptions(),
  async (t) => {
    const w = await qaWorld(t);
    w.local('switch', '-qC', 'feature', w.row.base);
    w.local('commit', '--allow-empty', '-qm', 'Draft');
    w.row.head = w.local('rev-parse', 'HEAD');
    w.local('switch', '-qc', 'upstream', w.row.base);
    w.row.base = w.commit('src/a.ts', 'change');
    w.local('switch', '-q', 'feature');
    const blocked = await w.invoke('qa');
    assert.equal(blocked.exit, 3);
    assert.equal(blocked.line.refusal, 'base_moved_in_view');
    assert.match(blocked.line.message, /merge it first/iu);
    assert.doesNotMatch(blocked.line.message, /\bmain\b/iu);
    assert.deepEqual(w.stub.calls(), []);
    assert.deepEqual(await w.records(), []);
    w.local('merge', '--no-edit', 'upstream');
    w.row.head = w.local('rev-parse', 'HEAD');
    await w.finish();
    assert.equal(w.calls().length, 1);
    assert.equal((await w.records()).length, 1);
  },
);

test('unscoped commands retain plan, step, decision and report bytes', () => {
  const adapter = commandStack([{ name: 'web', format: 'junit-xml' }], undefined);
  const response = adapter.answer<'steps'>({
    protocol: 'temrax-stack',
    version: 1,
    tree: 'a'.repeat(40),
    operation: 'steps',
    input: { groups: [{ group: 'web', members: ['.temrax/commands/web'] }] },
  });
  assert.equal(response.outcome, 'answered');
  const plan = basePlan({
    base: 'a'.repeat(40),
    configuration: { digest: digestOf('configuration'), unknownPolicy: 'broad' },
    adapter: { name: 'command', version: 1 },
    changed: ['web/a'],
    unknown: [],
    groups: [{ group: 'web', steps: [response.output.steps[0]!.step] }],
  });
  const delivery = deliveryOf();
  const judgement = judgeDelivery(
    delivery,
    configOf({
      version: 10,
      extra: {
        evidence: {
          stack: {
            adapter: 'command',
            commands: [{ name: 'web', tool: 'tool', format: 'junit-xml', reports: 'stdout' }],
          },
        },
      },
    }),
  );
  const decision = decisionRecord({
    judgement,
    effectLevel: 'required',
    subject: delivery.subject,
    inputs: {
      contract: contractDigest,
      configuration: plan.configuration,
      diff: diffDigest(delivery.changed),
    },
  });
  const report = renderGateReport(decision, governanceRecordDigest(decision));
  assert.equal(plan.schemaVersion, 1);
  assert.equal(decision.decision, 'merge');
  const bytes = [
    sha256(canonicalJson(plan)),
    plan.steps[0]!.id,
    sha256(canonicalGovernanceText(decision)),
    sha256(report),
  ];
  // Recorded from the same unscoped input on the parent before path selection.
  assert.deepEqual(bytes, [
    'b9455b0cc34b1688ebcf5468800e968d76f6711873d6fc3d7f40fad1221e7fb8',
    '290c848f7d2c4a9eff3b347992fb93a72af29bb4b5c2dce5126e8e8f542c9dae',
    'cbcb5bd98008df505c667a56ae0bbd6d6ce977ffe2bb38507207a04c6a5e57aa',
    '9db24714236e16b9605bdfb4b7f752eaf1577566ee5beef9aec90a2c4e129ac0',
  ]);
});

test('only the project sets command paths and even an owned configuration change runs all', () => {
  const stack = {
    adapter: 'command',
    commands: [
      command({ name: 'web', paths: ['TEMRAX.CONFIG.JSON', 'web/'] }),
      command({ name: 'docs', paths: ['docs/'] }),
    ],
  };
  const project = JSON.stringify({ schemaVersion: 10, evidence: { stack } });
  assert.equal(resolveConfig({ project }).schemaVersion, 10);
  const override = JSON.stringify({
    schemaVersion: 10,
    evidence: { stack: { adapter: 'command', commands: [command({ paths: ['other/'] })] } },
  });
  assert.equal(resolveConfig({ project: override }).schemaVersion, 10);
  assert.throws(() => resolveConfig({ project, override }), {
    code: 'protected_override',
    layer: 'override',
  });
  assert.deepEqual(
    selectCommands(stack, ['web/a']).run.map((c) => c.name),
    ['web'],
  );
  for (const [path, covers] of [
    ['web/a', true],
    ['web-old/a', false],
  ] as const) {
    assert.equal(enforcingCovers('web/', path), covers);
    assert.equal(selectCommands(stack, [path]).run.length, covers ? 1 : 2);
  }
  for (const changed of [null, [], ['TEMRAX.CONFIG.JSON']])
    assert.deepEqual(selectCommands(stack, changed), { run: stack.commands, skipped: [] });
});

for (const count of [1, 2, 3])
  test(`init leaves ${count} commands unscoped and ready`, async (t) => {
    const { root, host } = makeHost(t);
    const folder = makeRepository(root, { Makefile: 'test:\n' });
    const notes: string[] = [];
    const args = Array.from({ length: count }, (_, i) => [
      '--test-command',
      'node -e "process.exit(0)"',
      '--test-reports',
      `target/${i}.xml`,
    ]).flat();
    const exit = await run(['init', '--repository', folder, ...args], {
      ...host,
      terminal: () => ({
        show: (text) => {
          notes.push(text);
        },
        ask: async () => assert.fail('unexpected question'),
      }),
    });
    assert.equal(exit, EXIT.passed);
    const commands = JSON.parse(readFileSync(join(folder, 'temrax.config.json'), 'utf8')).evidence
      .stack.commands;
    assert.equal(commands.length, count);
    for (const item of commands) assert.equal(Object.hasOwn(item, 'paths'), false);
    const shown = notes.join('\n');
    assert.equal(shown.split('"paths"').length - 1, count === 1 ? 0 : 1);
    assert.doesNotMatch(shown, /The tests cannot run yet:/u);
  });
