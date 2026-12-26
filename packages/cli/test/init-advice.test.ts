import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { processHost } from '../src/host.ts';
import { baseBranchMessage, diagnoseCheckoutRefusal } from '../src/init-advice.ts';
import { init } from '../src/init.ts';

function gitReplies(t: TestContext, reply: (args: readonly string[]) => string) {
  const git = t.mock.method(childProcess, 'execFileSync', (_file: string, args: string[]) =>
    reply(args),
  );
  syncBuiltinESMExports();
  t.after(() => {
    git.mock.restore();
    syncBuiltinESMExports();
  });
}

test('init excludes untouched personal files from force-add advice', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'temrax-advice-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ignored = ['CLAUDE.md', 'GEMINI.md', 'temrax.config.json'];
  gitReplies(t, (args) =>
    args.includes('check-ignore')
      ? ignored
          .filter((name) => args.includes(name))
          .map((name) => '.gitignore:1:*\t' + name + '\n')
          .join('')
      : '',
  );
  writeFileSync(join(root, 'package.json'), '{}');
  for (const name of ['CLAUDE.md', 'GEMINI.md'])
    writeFileSync(join(root, name), 'Personal notes\n@AGENTS.md\n');
  const lines: string[] = [];
  const shown: string[] = [];
  const host = {
    ...processHost(),
    environment: {},
    write: (line: string) => lines.push(line),
    terminal: () => ({ show: (line: string) => shown.push(line), ask: async () => '' }),
  };
  await init(['--repository', root], host);
  const answer = JSON.parse(lines[0]!);
  assert.ok(!answer.changed.includes('CLAUDE.md') && !answer.changed.includes('GEMINI.md'));
  assert.deepEqual(answer.ignored, ['temrax.config.json']);
  assert.match(shown.join('\n'), /git add --force temrax\.config\.json$/mu);
  assert.doesNotMatch(shown.join('\n'), /git add --force .*?(CLAUDE|GEMINI)\.md/u);
});

test('an unborn branch needs a first commit before publication', (t) => {
  const root = process.cwd();
  gitReplies(t, (args) => {
    if (args.includes('--show-toplevel')) return root;
    if (args.includes('symbolic-ref')) return 'main\n';
    if (args.includes('status')) return '# branch.oid (initial)\n# branch.head main\n';
    if (args.includes('remote')) return 'https://github.com/example/app.git';
    throw new Error('no commit');
  });
  assert.match(
    diagnoseCheckoutRefusal(processHost(), root, 'unknown'),
    /first commit.*main.*GitHub/iu,
  );
});

test('main advice separates ahead, behind and diverged histories', () => {
  const hint = baseBranchMessage('main');
  assert.match(hint, /git fetch origin.*behind.*git pull --ff-only/u);
  assert.match(hint, /ahead.*publish/iu);
  assert.match(hint, /diverged.*reconcile/iu);
  assert.match(baseBranchMessage('feature'), /git switch main/u);
});
