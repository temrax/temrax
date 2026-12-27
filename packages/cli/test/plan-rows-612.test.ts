import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  statSync,
  existsSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { gunzipSync, gzipSync } from 'node:zlib';
import { recordValidity, reviewContent } from '@temrax/gate';
import { contentKey } from '@temrax/review';
import {
  buildPathIndex,
  buildView,
  directImportTargets,
  bindRequest,
  LISTING_FILE,
  listingText,
  openCheckout,
  readFunctions,
  viewUnits,
  type ReviewView,
} from '@temrax/router';
import type { Verdict } from '@temrax/schema/governance';
import { nativeExecution } from '@temrax/supervisor/execution';
import { configOf, contractHead, verdict } from '../../gate/test/support/world.ts';
import { memoryObjects } from '../../router/test/support/objects.ts';
import { checkoutRoot } from '../../router/test/support/view.ts';
import { executionWith } from '../../supervisor/src/execution.ts';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { GitReadFailure, readGitBlobs, readGitMetadata } from '../src/git-objects.ts';
import { setup as qaWorld } from './support/qa-world.ts';
import { gitPath } from './support/world.ts';

const security = { exclude: ['vendor'], secretPatterns: [] };
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

function history(format = 'sha1') {
  const root = mkdtempSync(join(checkoutRoot(), 'pair-'));
  const repository = join(root, 'repository');
  const run = (...args: string[]) =>
    execFileSync(gitPath(), ['--no-replace-objects', ...args], {
      cwd: root,
      windowsHide: true,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) => !name.toUpperCase().startsWith('GIT_')),
        ),
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_AUTHOR_NAME: 'Example',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'Example',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      },
    });
  run('init', '-q', '--object-format=' + format, repository);
  const git = (...args: string[]) =>
    run('-C', repository, ...args)
      .toString()
      .trim();
  const add = (path: string, text: string, mode = '100644') => {
    writeFileSync(join(root, 'data'), text);
    const blob = git('hash-object', '-w', join(root, 'data'));
    git('update-index', '--add', '--cacheinfo', mode + ',' + blob + ',' + path);
    return blob;
  };
  const save = (name: string) => git('commit-tree', git('write-tree'), '-m', name);
  const execution = nativeExecution(join(root, 'execution'));
  const input = (base: string, candidate: string): Parameters<typeof readGitMetadata>[0] => ({
    base,
    candidate,
    repository,
    git: gitPath(),
    execution,
    workingFolder: root,
    node: process.execPath,
    environment: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? '' } : {},
    deadline: Date.now() + 60000,
  });
  const read = async (base: string, candidate: string) => {
    const spec = input(base, candidate);
    const meta = await readGitMetadata(spec);
    const patch = run(
      '-C',
      repository,
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--binary',
      '--full-index',
      '--no-renames',
      '--end-of-options',
      base,
      candidate,
    );
    assert.equal(meta.diffSha256, hash(patch));
    const reads: string[] = [];
    const view = await buildView({
      base,
      candidate,
      security,
      streamed: {
        base: meta.base,
        candidate: meta.candidate,
        readBlobs: async (ids) => {
          reads.push(...ids);
          const batch = await readGitBlobs({ ...spec, ids });
          return {
            loaded: new Map([...batch.loaded].map(([id, blob]) => [id, blob.bytes] as const)),
            oversized: batch.oversized,
          };
        },
      },
    });
    return { view, reads, meta };
  };
  return { git, add, save, read, input, repository };
}

for (const format of ['sha1', 'sha256'])
  test(
    'supervised committed bytes and complete metadata in ' + format,
    compiledToyOptions(),
    async () => {
      const { git, add, save, read, input, repository } = history(format);
      add('lines', 'old\r\nlast');
      add('repeat', 'old\r\nlast');
      add('mode', 'body');
      add('binary', 'a\0');
      const base = save('old');
      add('lines', 'new\r\nlast');
      add('mode', 'body', '100755');
      add('binary', 'b\0');
      const head = save('new');
      writeFileSync(join(repository, 'lines'), 'working');
      git('replace', head, base);
      const { view } = await read(base, head);
      for (const side of ['base', 'candidate'] as const) {
        const files = view.files[side];
        assert.equal(
          files.find((f) => f.path === 'lines')?.text,
          side === 'base' ? 'old\r\nlast' : 'new\r\nlast',
        );
        assert.equal(files.find((f) => f.path === 'repeat')?.text, 'old\r\nlast');
        assert.equal(
          files.find((f) => f.path === 'mode')?.mode,
          side === 'base' ? '100644' : '100755',
        );
        assert.ok(!files.some((f) => f.path === 'binary'));
      }
      assert.equal((await read(base, base)).meta.diffSha256, hash(''));
      const spec = input(base, head);
      await assert.rejects(
        readGitMetadata({
          ...spec,
          execution: async (cmd) => {
            const response = await spec.execution(cmd);
            const data = JSON.parse(
              gunzipSync(Buffer.from(response.stdout, 'base64')).toString('utf8'),
            );
            assert.ok(data.base.pop());
            return { ...response, stdout: gzipSync(JSON.stringify(data)).toString('base64') };
          },
        }),
        GitReadFailure,
      );
      await assert.rejects(
        readGitMetadata({
          ...spec,
          execution: async (cmd) => ({
            ...(await spec.execution(cmd)),
            code: 2,
            stderr: 'git diff failed',
          }),
        }),
        GitReadFailure,
      );
    },
  );

test('a cold workspace body crosses only when selected', compiledToyOptions(), async () => {
  const { add, save, read } = history();
  add('pnpm-workspace.yaml', 'packages: [packages/*]\n');
  for (const name of ['a', 'b'])
    add('packages/' + name + '/package.json', JSON.stringify({ name: '@demo/' + name }));
  const cold = 'packages/b/src/cold.ts';
  const id = add(cold, 'cold original');
  const hidden = add('vendor/private.txt', 'excluded content');
  const oversized = add('huge.txt', 'x'.repeat(2 ** 20 + 1));
  add('packages/a/src/caller.ts', 'old');
  const base = save('start');
  add('packages/a/src/caller.ts', 'new');
  const small = await read(base, save('one'));
  assert.ok(!small.reads.includes(id));
  add(cold, 'promoted');
  const promoted = await read(base, save('both'));
  assert.equal(promoted.view.files.base.find((f) => f.path === cold)?.text, 'cold original');
  assert.equal(promoted.view.files.candidate.find((f) => f.path === cold)?.text, 'promoted');
  for (const { reads } of [small, promoted]) {
    assert.ok(!reads.includes(hidden));
    assert.ok(!reads.includes(oversized));
  }
});

test(
  'gitlinks are inventoried without a body even when Git ignores them',
  compiledToyOptions(),
  async () => {
    const { git, save, read } = history();
    git('config', 'diff.ignoreSubmodules', 'all');
    const empty = save('empty');
    git('update-index', '--add', '--cacheinfo', '160000,' + empty + ',dep');
    const added = save('added');
    git('update-index', '--cacheinfo', '160000,' + added + ',dep');
    const changed = save('changed'),
      same = save('same');
    git('update-index', '--force-remove', 'dep');
    git('update-index', '--add', '--cacheinfo', '160000,' + added + ',other');
    const moved = save('moved');
    for (const [base, head, list] of [
      [empty, added, [['dep', 'added']]],
      [added, changed, [['dep', 'modified']]],
      [changed, empty, [['dep', 'deleted']]],
      [
        changed,
        moved,
        [
          ['dep', 'deleted'],
          ['other', 'added'],
        ],
      ],
      [changed, same, []],
    ] as const) {
      const { view } = await read(base, head);
      assert.deepEqual(
        view.changes,
        list.map(([path, status]) => ({
          path,
          status,
          base: status === 'added' ? null : 'unreadable',
          candidate: status === 'deleted' ? null : 'unreadable',
          diff: null,
        })),
      );
      assert.equal(view.listing, undefined);
      assert.deepEqual(view.files, { base: [], candidate: [] });
    }
  },
);

test('each supervisor execution has its own combined capture boundary', async () => {
  const block = Buffer.alloc(2 ** 20, 65);
  const done = () =>
    ({
      state: 'confirmed-end',
      root: { pid: 11, created: 'fixture' },
      exitCode: 0,
      output: 'complete',
      lostBytes: 0,
    }) as const;
  const run = executionWith(
    {
      async start(slot, command) {
        const output = command.capture!;
        for (let i = 0; i < 31; i++) output.output('stdout', block);
        output.output('stderr', block);
        if (command.args.length) output.output('stderr', Buffer.from('x'));
        output.closed();
        return { slot, generation: 1, token: randomUUID() };
      },
      inspect: done,
      cancel: done,
    },
    join(checkoutRoot(), 'capture'),
  );
  const command = {
    executable: process.execPath,
    cwd: checkoutRoot(),
    input: '',
    env: {},
    args: [],
  };
  for (let i = 0; i < 2; i++) {
    const result = await run(command);
    assert.equal(result.stdout.length, 31 * 2 ** 20);
    assert.equal(result.stderr.length, 2 ** 20);
    assert.equal(result.confirmedEnd, true);
  }
  await assert.rejects(run({ ...command, args: ['extra'] }), /output-incomplete/u);
});

function approval(first: ReviewView, file: string, target?: string) {
  const role = 'review',
    contract = contractHead();
  const config = configOf({
    version: 8,
    required: [
      { role, paths: [file] },
      ...(target ? [{ role: 'second-review', paths: [target] }] : []),
    ],
  });
  const prior = verdict({ role, base: first.base, head: first.candidate });
  const key = contentKey(reviewContent(first, config, role, contract), prior.profile.used);
  const replay = async (view: ReviewView, legacy = false) => {
    const record: Verdict = {
      ...prior,
      schemaVersion: 4,
      team: null,
      toolRevision: '1.0.0',
      contentKey: legacy ? { ...key, imports: [] } : key,
    };
    return (
      await recordValidity(
        record,
        { base: view.base, head: view.candidate },
        {
          content: { config, contract, configAt: async () => config },
          viewOf: async () => ({ review: view, paths: [], sha256: view.sha256 }),
          changes: async () => assert.fail(),
        },
      )
    ).status;
  };
  return { key, replay };
}

for (const [file, source, hidden, child] of [
  ['src/lib.rs', 'mod secret;', 'src/secret', 'mod.rs'],
  ['src/main.rs', 'use crate::secret::nested::Tax;', 'src/secret', 'nested.rs'],
  ['lib.rs', 'use crate::secret::Tax;', 'secret', 'mod.rs'],
  ['src/app.ts', "import './secret';", 'src/secret', 'index.ts'],
  ['app.js', "require('./secret/nested/tax.js');", 'secret', 'nested/tax.js'],
  ['src/app.py', 'from secret.nested import tax', 'src/secret', 'nested/tax.py'],
  ['app.go', 'package app\nimport "example.org/store/secret/nested"', 'secret', 'nested/tax.go'],
  ['App.java', 'import shop.secret.Tax;', 'src/main/java/shop', 'secret/Tax.java'],
  ['Static.java', 'import static shop.secret.Tax.rate;', 'src/main/java/shop/secret', 'Tax.java'],
  ['App.kt', 'import shop.secret.*', 'src/main/kotlin/shop/secret', 'Tax.kt'],
  ['Client.kt', 'import shop.secret.Tax', 'src/main/kotlin/shop', 'secret/Tax.kt'],
  ['App.cs', 'using Shop.Secret;\nclass App {}', 'src/Shop/Secret', 'Tax.cs'],
  ['App.csproj', '<ProjectReference Include="Core/Core.csproj" />', 'Core', 'Core.csproj'],
] as const)
  test(`withheld import of ${file} tracks only the selected directory`, async () => {
    const objects = memoryObjects();
    const target = hidden + '/' + child;
    const other = hidden + '-old';
    const index = buildPathIndex([file, hidden + '/', other + '/']);
    const targets = directImportTargets(file, source, index, {
      goModules: [{ prefix: 'example.org/store', dir: '' }],
    });
    assert.deepEqual([...targets], [hidden + '/']);
    const read = (revision: string, unrelated: string) => {
      const files = {
        'go.mod': 'module example.org/store\n',
        [target]: revision,
        [other + '/' + child]: unrelated,
      };
      return buildView({
        objects,
        base: objects.commit(files),
        candidate: objects.commit({ ...files, [file]: source }),
        security: { exclude: [hidden, other], secretPatterns: [] },
      });
    };
    const { key, replay } = approval(await read('before', 'before'), file, target);
    assert.deepEqual(
      key.imports.map((entry) => entry.path),
      [hidden + '/'],
    );
    assert.equal(await replay(await read('after', 'before')), 'stale');
    assert.equal(await replay(await read('before', 'after')), 'effective');
  });

for (const [file, source, target] of [
  ['client.go', 'package client\nimport "example.org/store/tax"\n', 'tax/rule.go'],
  ['src/App.java', 'import shop.Tax;\n', 'src/main/java/shop/Tax.java'],
  ['src/App.kt', 'import shop.Tax\n', 'src/main/kotlin/shop/Tax.kt'],
  ['src/lib.rs', 'mod tax;', 'src/tax.rs'],
  ['src/App.cs', 'using Store.Tax;\nclass App {}', 'src/Other/Tax.cs'],
] as const)
  test(`review credit follows the protected import of ${file}`, async () => {
    const cs = file.endsWith('.cs'),
      objects = memoryObjects();
    const read = (n: number) => {
      const files = {
        'go.mod': 'module example.org/store\n',
        [target]: (cs ? 'namespace Elsewhere { class Tax {} }' : '') + '// revision ' + n,
      };
      return buildView({
        objects,
        base: objects.commit(files),
        candidate: objects.commit({ ...files, [file]: source }),
        security,
      });
    };
    const first = await read(1),
      changed = await read(2);
    const { key, replay } = approval(first, file, target);
    assert.deepEqual(
      key.imports.map((x) => x.path),
      cs ? [] : [target],
    );
    assert.equal(await replay(first, true), cs ? 'effective' : 'stale');
    assert.equal(await replay(first), 'effective');
    assert.equal(await replay(changed), cs ? 'effective' : 'stale');
  });

test(
  'a changed excluded tree binds only the directory at both real Git IDs',
  compiledToyOptions(),
  async () => {
    const { add, save, git, read } = history();
    const path = 'vendor/';
    const unit = (rev: string) =>
      hash(JSON.stringify([path, '40000', git('rev-parse', rev + ':vendor')]));
    const revision = (value: string) => {
      add('vendor/child.ts', value);
      return save(value);
    };
    const base = revision('one'),
      second = revision('two'),
      third = revision('three');
    const first = (await read(base, second)).view;
    const again = (await read(base, third)).view;
    assert.deepEqual(first.changes, [
      { path, status: 'modified', base: 'excluded', candidate: 'excluded', diff: null },
    ]);
    assert.notEqual(unit(base), unit(second));
    assert.deepEqual(viewUnits(first, [path], [path]).judged, [
      { path, base: unit(base), candidate: unit(second) },
    ]);
    const { replay } = approval(first, path);
    assert.equal(await replay(first), 'effective');
    assert.equal(await replay(again), 'stale');
    const same = (await read(third, save('unchanged'))).view;
    assert.deepEqual(same.changes, []);
    assert.deepEqual(viewUnits(same, [path], [path]).judged, [
      { path, base: unit(third), candidate: unit(third) },
    ]);
  },
);

test('all change forms precede optional context on either side', async () => {
  const paths = [
    'z/old.ts',
    'z/new.ts',
    'package.json',
    'docs/guide.md',
    'src/sibling.ts',
    'a.txt',
    'a/indirect.ts',
  ];
  const block = ('x'.repeat(63) + '\n').repeat(16384);
  for (const count of [0, 2, 4, 5, 6]) {
    const objects = memoryObjects();
    const side = (old: boolean) => {
      const files: Record<string, string> = {};
      for (const p of paths)
        files[p] = (
          p === 'z/new.ts'
            ? "import '../a/indirect.ts'"
            : p === 'a/indirect.ts'
              ? 'residual-marker'
              : ''
        ).padEnd(32);
      files['src/app.ts'] = `import '../z/${old ? 'old' : 'new'}.ts';\n// docs/guide.md`.padEnd(64);
      files[old ? 'src/deleted.ts' : 'src/added.ts'] = old ? 'd' : 'a';
      files[old ? 'src/from.ts' : 'src/to.ts'] = 'r';
      // 64 bytes for the edit and one each for the add/delete and the move.
      for (let i = 0; i < 32; i++)
        files['pad/' + i] = (old ? 'b' : 'c') + block.slice(i === 0 ? 67 + 32 * count : 1);
      return files;
    };
    const base = side(true),
      head = side(false);
    const hidden = {
      'provider.ts': 'unchanged',
      'marker-private.ts': 'x',
      'bad:name': 'x',
      'Pair.ts': 'A',
      'pair.ts': 'b',
    };
    const view = await buildView({
      objects,
      base: objects.commit({ ...base, ...hidden, 'vendor/child.ts': "import '../a/indirect.ts'" }),
      candidate: objects.commit({
        ...head,
        ...hidden,
        'vendor/child.ts': "import '../nothing.ts'",
      }),
      security: {
        ...security,
        providerExclude: ['provider.ts', 'Pair.ts'],
        secretPatterns: ['marker-private'],
      },
    });
    for (const [name, files] of [
      ['base', base],
      ['candidate', head],
    ] as const) {
      const expected = Object.keys(files)
        .filter((p) => paths.indexOf(p) < count)
        .sort();
      assert.deepEqual(
        view.files[name].map((f) => f.path),
        expected,
      );
      assert.deepEqual(view.listing?.[name], paths.slice(count).sort());
    }
    assert.equal(
      readFunctions(view).call('search_code', '{"query":"residual-marker"}'),
      '(no hits)',
    );
    const text = bindRequest(view, { operation: 'review', prompt: 'Review.' }).text;
    assert.match(text, /without contents/u);
    assert.match(text, /read_diff/u);
    if (count === 0) await checkListing(view);
  }
});

async function checkListing(view: ReviewView) {
  for (const replace of [false, true]) {
    const copy = await openCheckout(view, checkoutRoot());
    try {
      const path = join(copy.path, LISTING_FILE);
      assert.equal(readFileSync(path, 'utf8'), listingText(view));
      assert.equal(await copy.intact(), true);
      const before = statSync(path, { bigint: true });
      chmodSync(copy.path, 0o755);
      if (process.platform === 'win32') chmodSync(path, 0o644);
      if (replace) {
        const temp = path + '.new';
        writeFileSync(temp, readFileSync(path), { mode: 0o444 });
        renameSync(temp, path);
        assert.notEqual(statSync(path, { bigint: true }).ino, before.ino);
        assert.equal(readFileSync(path, 'utf8'), listingText(view));
      } else {
        unlinkSync(path);
        assert.equal(existsSync(path), false);
      }
      chmodSync(copy.path, 0o555);
      assert.equal(await copy.intact(), false);
    } finally {
      await copy.remove();
    }
  }
}

test('a withheld base concept cannot become a default', compiledToyOptions(), async (t) => {
  const w = await qaWorld(t, true);
  w.local('switch', '-qC', 'feature', w.row.base);
  w.row.base = w.commit('.temrax/test-concept.md', 'bad\0concept');
  w.row.head = w.commit('src/a.ts', 'CANDIDATE-ONLY');
  const result = await w.invoke('qa');
  assert.notEqual(result.exit, 0);
  assert.match(JSON.stringify(result.line), /view_incomplete/u);
  assert.deepEqual(w.stub.calls(), []);
});

test(
  'QA under byte pressure receives only base material and its residual paths',
  compiledToyOptions(),
  async (t) => {
    const w = await qaWorld(t, true);
    w.local('switch', '-qC', 'feature', w.row.base);
    const block = ('x'.repeat(63) + '\n').repeat(16384);
    for (let i = 0; i < 66; i++) writeFileSync(join(w.work, 'padding-' + i + '.txt'), block);
    w.local('add', '--', 'padding-*.txt');
    w.local('commit', '-qm', 'Fill base');
    w.row.base = w.local('rev-parse', 'HEAD');
    w.commit('src/candidate-only.ts', 'CANDIDATE-ONLY');
    w.row.head = w.commit('src/a.ts', 'CANDIDATE-ONLY');
    await w.finish();
    const calls = w.stub.calls().filter((call) => call.args.includes('--system-prompt'));
    assert.equal(calls.length, 1);
    const text = calls[0]!.input;
    assert.ok(text.includes('CONCEPT-BASE'));
    assert.match(text, /[1-9]\d* base and 0 candidate/u);
    const captured = readFileSync(w.capture, 'utf8');
    assert.ok(captured.includes('BASE-A'));
    const listing = (JSON.parse(captured) as [string, string][]).find(
      ([path]) => path === 'listing.txt',
    );
    assert.ok(listing);
    assert.match(listing[1], /padding-\d+\.txt/u);
    assert.doesNotMatch(listing[1], /candidate\//u);
    assert.doesNotMatch(captured + text, /CANDIDATE-ONLY|candidate-only\.ts|diff --git/u);
  },
);
