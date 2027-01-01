import assert from 'node:assert/strict';
import childProcess, { type ChildProcess } from 'node:child_process';
import { channel } from 'node:diagnostics_channel';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import test from 'node:test';
import { processHost } from '../src/host.ts';
import { checkRepositoryRoot, ignoredFiles } from '../src/init-advice.ts';

test('one root query distinguishes a subfolder from a missing checkout', (t) => {
  const host = processHost();
  const root = process.cwd();
  const answers = [root + '\n\n', root + '\nsub/\n', null];
  const git = t.mock.method(childProcess, 'execFileSync', () => {
    const answer = answers.shift();
    if (answer == null) throw new Error('outside Git');
    return answer;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(checkRepositoryRoot(host, root), root);
    assert.throws(() => checkRepositoryRoot(host, root), /subfolder/u);
    assert.throws(() => checkRepositoryRoot(host, root), /not a Git repository/u);
    assert.equal(git.mock.callCount(), 3);
  } finally {
    git.mock.restore();
    syncBuiltinESMExports();
  }
});

test('a rejected batch still reports the ignored entry beside a bad path', (t) => {
  const git = t.mock.method(childProcess, 'execFileSync', (_file: string, args: string[]) => {
    if (args.includes('--stdin') || args.includes('link/b.js')) throw new Error('beyond a link');
    return '.gitignore:1:dist/\tdist/a.js\n';
  });
  syncBuiltinESMExports();
  try {
    const paths = ['dist/a.js', 'link/b.js'];
    const files = ignoredFiles(processHost(), process.cwd(), paths, new Set(['.gitignore']));
    assert.deepEqual(files, [{ name: 'dist/a.js', rule: '"dist/" in .gitignore, line 1' }]);
    assert.equal(git.mock.callCount(), 3);
  } finally {
    git.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const [count, expected] of [
  [0, 18],
  [4, 19],
] as const) {
  test(`init starts Git ${expected} times with ${count} workspace packages`, async (t) => {
    const members = Array.from({ length: count }, (_, index) => 'unit' + index);
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        private: true,
        ...(count && { workspaces: ['packages/*'] }),
        scripts: { test: 'vitest run' },
        devDependencies: { vitest: '3.0.0' },
      }),
      'package-lock.json': '{"lockfileVersion":3,"packages":{}}',
      'cart.test.ts':
        members.map((name) => `import '${name}';`).join('\n') + '\ntest("sum",()=>{});',
    };
    for (const name of members) {
      files[`packages/${name}/package.json`] = JSON.stringify({
        name,
        main: 'dist/index.js',
        types: 'dist/index.d.ts',
        scripts: { build: 'tsc' },
      });
      files[`packages/${name}/.gitignore`] = '/dist/\n';
    }
    const { project } = await import('./support/init-project.ts');
    const p = project(t, files);
    const children: ChildProcess[] = [];
    const capture = (message: unknown) => {
      children.push((message as { process: ChildProcess }).process);
    };
    // The channel sees asynchronous children only. Advice also uses execFileSync.
    const starts = channel('child_process');
    const sync = t.mock.method(childProcess, 'execFileSync');
    syncBuiltinESMExports();
    starts.subscribe(capture);
    try {
      const { exit, answer } = await p.init('--json');
      assert.equal(exit, 0);
      for (const name of members)
        assert.ok(answer.notes.join('\n').includes(`packages/${name}/dist/index.js`));
      const programs = [
        ...children.map((child) => child.spawnfile),
        ...sync.mock.calls.map(({ arguments: [file] }) => file),
      ];
      assert.equal(
        programs.filter((file) => /^git(?:\.exe)?$/iu.test(basename(file))).length,
        expected,
      );
    } finally {
      starts.unsubscribe(capture);
      sync.mock.restore();
      syncBuiltinESMExports();
    }
  });
}
