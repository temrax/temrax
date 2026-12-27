import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { deliverProject, project } from '../src/deliver.ts';
import { EXIT } from '../src/outcome.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { PASSED, command, commandWorld, commitAll, configuration } from './support/test-command.ts';
import { gitPath } from './support/world.ts';

const owners = ['backend', 'docs', 'web'];
const one = (name: string) => command({ name, args: ['tool.mjs', name + '.json', '{reports}'] });
const scoped = [
  { ...one('backend'), paths: ['backend/', 'shared/'] },
  { ...one('docs'), paths: ['docs/'] },
  { ...one('web'), paths: ['.mvn/wrapper/', 'shared/', 'temrax.config.json', 'web/'] },
];
const witness = JSON.stringify({ write: { 'target/result.xml': PASSED }, witness: '../starts' });
const startFiles = {
  'src/value.txt': 'changed\n',
  'backend/a': 'old',
  ...Object.fromEntries([...owners, 'lint'].map((name) => [name + '.json', witness])),
};
const startsIn = (root: string) =>
  readFileSync(join(root, 'starts'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l)[0])
    .sort();

for (const [kind, expected] of [
  ['backend', ['backend']],
  ['rename', ['backend']],
  ['lint', ['lint', 'web']],
  ['mixed', [...owners, 'lint']],
  ['plain', owners],
  ['config', owners],
  ['shared-config', owners],
] as const)
  test('protected command scope ' + kind, async (t) => {
    const commands =
      kind === 'plain'
        ? owners.map(one)
        : kind === 'lint' || kind === 'mixed'
          ? [...scoped, one('lint')]
          : scoped;
    const narrowed = configuration([{ ...scoped[0]!, paths: ['backend/'] }, ...scoped.slice(1)]);
    const change: Record<string, string> =
      kind === 'rename'
        ? {}
        : kind === 'backend'
          ? { 'backend/a': 'new' }
          : kind.endsWith('config')
            ? {
                'temrax.config.json': JSON.stringify(narrowed),
                ...(kind === 'shared-config' ? { 'shared/a': 'new' } : {}),
              }
            : { 'web/a': 'new', ...(kind === 'mixed' ? { README: 'new' } : {}) };
    const w = commandWorld(t, startFiles, configuration(commands), change);
    if (kind === 'rename') {
      git(w.repository, ['mv', 'backend/a', 'backend/moved']);
      git(w.repository, ['commit', '-qm', 'Move within owner']);
    }
    const { exit, line } = await w.verify();
    assert.equal(exit, EXIT.passed, JSON.stringify(line));
    assert.deepEqual(startsIn(w.root), expected.map((n) => n + '.json').sort());
  });

test('owned wrapper alone broadens and a mixed edit starts nothing', async (t) => {
  const win = process.platform === 'win32';
  const script = win
    ? `@"${process.execPath}" tool.mjs web.json %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" tool.mjs web.json "$@"\n`;
  const files = {
    ...startFiles,
    [win ? 'mvnw.cmd' : 'mvnw']: script,
    '.mvn/wrapper/maven-wrapper.properties': 'v=1\n',
  };
  const cfg = configuration([
    ...scoped.slice(0, 2),
    {
      ...scoped[2]!,
      tool: './mvnw',
      wrapper: ['mvnw', 'mvnw.cmd', '.mvn/wrapper/'],
      args: ['{reports}'],
    },
  ]);
  for (const mixed of [false, true]) {
    const w = commandWorld(t, files, cfg, {
      '.mvn/wrapper/maven-wrapper.properties': 'v=2\n',
      ...(mixed ? { 'web/a': 'new' } : {}),
    });
    const { exit, line } = await w.verify();
    if (mixed) {
      assert.equal(exit, EXIT.domainBlocked);
      assert.equal(line.reason, 'wrapper_changed');
      assert.equal(existsSync(join(w.root, 'starts')), false);
    } else {
      assert.equal(exit, EXIT.passed, JSON.stringify(line));
      assert.deepEqual(
        startsIn(w.root),
        owners.map((n) => n + '.json'),
      );
    }
  }
});

test('delivery explains both omissions on web and only docs on shared', async (t) => {
  const { world, row, hostFor } = await setup(t, 'scoped');
  const original = JSON.parse(readFileSync(join(world.work, 'temrax.config.json'), 'utf8'));
  original.evidence.stack.commands = scoped;
  row.base = commitAll(world.work, {
    ...startFiles,
    '.gitignore': '.temrax/\ntarget/\n',
    'temrax.config.json': JSON.stringify(original),
  });
  row.head = commitAll(world.work, { 'web/a': 'new' });
  for (const names of [['backend', 'docs'], ['docs']]) {
    const host = hostFor([row]);
    const exit = await deliverProject(host, await project(host, world.work, gitPath()));
    const answer = JSON.parse(world.world.lines.at(-1)!);
    assert.equal(exit, EXIT.passed, JSON.stringify(answer));
    const reason = 'No changed path matched this command.';
    assert.deepEqual(
      answer.skippedCommands,
      names.map((name) => ({ name, reason })),
    );
    const report = git(world.work, [
      'cat-file',
      'blob',
      'refs/temrax/reports/' + row.number + ':' + answer.decision.digest + '.md',
    ]);
    for (const name of names) assert.ok(report.includes('Skipped `' + name + '`. ' + reason));
    if (names.length === 2) row.head = commitAll(world.work, { 'shared/a': 'new' });
  }
});
