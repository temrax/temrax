// Real clones for checkout-eol.test.ts, checkout-eol-settings.test.ts and
// checkout-eol-modes.test.ts. Git status in them is the oracle. Neither the expected bytes nor the
// commit identity come from the verifier. Both Git config files, hook and filter belong to these
// tests.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { admitPlan } from '../../src/index.ts';
import { toyWorld } from './approved.ts';
import { gitExecutable, temporaryFolder } from './world.ts';

export const lf = 'first\nsecond\n';
export const crlf = 'first\r\nsecond\r\n';
const attributes = [
  '*.win text eol=crlf',
  '*.unix text eol=lf',
  '*.plain text',
  '*.bin binary',
  '*.raw -text',
  '*.auto text=auto',
  '*.trip text eol=crlf filter=trip',
  'exact text eol=lf filter=trip',
  '',
].join('\n');
export const files = {
  '.gitattributes': attributes,
  'folder/.gitattributes': '*.win text eol=lf\n',
  'folder/nested.win': lf,
  'two n\u00e4mes.win': lf,
  mixed: 'one\r\ntwo\n',
  short: 'a\n',
  longer: 'three\nlines\nhere\n',
  'same.unix': lf,
  'file.plain': lf,
  'bytes.bin': lf,
  'bytes.raw': lf,
  'zero.auto': 'x\0\n',
  'alpha.auto': lf,
  unmarked: lf,
  'filtered.trip': lf,
  exact: lf,
};

export async function fixture(t: TestContext, baseFiles: Record<string, string> = files) {
  const root = temporaryFolder(t, 'eol');
  const system = join(root, 'system');
  const global = join(root, 'global');
  const previous = new Map(
    ['GIT_CONFIG_SYSTEM', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'XDG_CONFIG_HOME'].map(
      (key) => [key, process.env[key]] as const,
    ),
  );
  t.after(() => {
    for (const [key, value] of previous)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  delete process.env.GIT_CONFIG_NOSYSTEM;
  process.env.GIT_CONFIG_SYSTEM = system;
  process.env.GIT_CONFIG_GLOBAL = global;
  writeFileSync(system, '');
  writeFileSync(global, '');
  process.env.XDG_CONFIG_HOME = root;
  const world = await toyWorld(t, { baseFiles });
  const repository = join(root, 'checkout');
  const git = (args: string[], index?: string) =>
    execFileSync(gitExecutable, args, {
      cwd: root,
      encoding: 'utf8',
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
        ),
        GIT_CONFIG_SYSTEM: system,
        GIT_CONFIG_GLOBAL: global,
        ...(index ? { GIT_INDEX_FILE: index } : {}),
      },
    });
  const run = (...args: string[]) => git(['-C', repository, '-c', 'core.fsmonitor=false', ...args]);
  const path = (name: string) => join(repository, name);
  const read = (name: string) => readFileSync(path(name), 'utf8');
  const write = (name: string, data: string) => writeFileSync(path(name), data);
  function clone(...config: string[]) {
    git([
      'clone',
      '--quiet',
      '--no-local',
      ...config.flatMap((value) => ['--config', value]),
      world.toy.repository,
      repository,
    ]);
    assert.equal(run('status', '--porcelain'), '');
    assert.equal(run('rev-parse', 'HEAD').trim(), world.head);
  }
  const candidate = { repository, git: gitExecutable };
  // Rebuild the oracle's own index so a cached size never decides status.
  // Leave the candidate's real index (including any staged change) alone.
  function statusFromHead() {
    const index = join(root, 'oracle-index');
    git(['-C', repository, 'read-tree', 'HEAD'], index);
    return git(['-C', repository, 'status', '--porcelain'], index);
  }
  // Staged/untracked changes, outside attributes, drivers and non-EOL transforms
  // have fixed expectations. In particular never ask status to run test drivers.
  type Oracle = 'status' | 'fixed';
  async function check(expected = 'admitted', oracle: Oracle = 'status') {
    const status = oracle === 'status' ? statusFromHead() : null;
    const before = snapshot();
    const result = await admitPlan(world.admission({ candidate }));
    assert.deepEqual(snapshot(), before);
    if (status !== null)
      assert.equal(
        result.outcome === 'admitted',
        status === '',
        'Git status: ' + JSON.stringify(status),
      );
    assert.equal(
      result.outcome === 'refused' ? result.reason : result.outcome,
      expected,
      JSON.stringify(result),
    );
    if (result.outcome === 'admitted') {
      assert.equal(result.binding.head, world.head);
      assert.equal(result.binding.tree, world.toy.run('rev-parse', 'HEAD^{tree}'));
    }
    assert.equal(run('rev-parse', 'HEAD').trim(), world.head);
  }
  async function twin(
    name: string,
    bytes: string,
    reason = 'dirty_tree_line_endings',
    oracle: Oracle = 'status',
  ) {
    const original = read(name);
    assert.notEqual(original, bytes);
    write(name, bytes);
    await check(reason, oracle);
    write(name, original);
    await check('admitted', oracle);
  }
  function snapshot() {
    const contents = new Map<string, Buffer>();
    function collect(folder: string) {
      for (const item of readdirSync(path(folder), { withFileTypes: true })) {
        if (item.name === '.git') continue;
        const name = join(folder, item.name);
        if (item.isDirectory()) collect(name);
        else contents.set(name, readFileSync(path(name)));
      }
    }
    collect('');
    collect('.git/info');
    for (const file of ['.git/config', '.git/index', '.git/HEAD'])
      contents.set(file, readFileSync(path(file)));
    const metadata = ['.git/config', '.git/index'].map((name) =>
      createHash('sha256')
        .update(readFileSync(path(name)))
        .digest('hex'),
    );
    return { contents, metadata, listing: readdirSync(path('.git'), { recursive: true }).sort() };
  }
  return {
    root,
    system,
    global,
    clone,
    check,
    run,
    read,
    write,
    twin,
    path,
    candidate,
    head: world.head,
  };
}
