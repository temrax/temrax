import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { processHost } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';

const config = 'temrax.config.json';

// The local commit and the last fetched main branch can hold different setups.
function project(t: TestContext, branch = 'trunk') {
  const root = mkdtempSync(join(tmpdir(), 'temrax-guidance-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.git'));
  const path = join(root, config);
  const initial = JSON.stringify({
    schemaVersion: 7,
    operation: { mode: 'single-user' },
    evidence: { verify: { effectLevel: 'required' } },
    mergeGovernance: { gate: { effectLevel: 'required' } },
  });
  writeFileSync(path, initial);
  const head = '1'.repeat(40);
  const base = '2'.repeat(40);
  const remote = 'refs/remotes/origin/' + branch;
  const git = { main: initial, known: true, committed: true };
  const answer = (args: string[]) => {
    const last = args.at(-1)!;
    if (args.includes('rev-parse')) {
      const ref = last.replace(/\^\{commit\}$/u, '');
      if (ref === remote || ref === base) return base;
      if (ref === 'HEAD' || ref === head) return head;
      return null;
    }
    if (args.includes('cat-file')) {
      if (args.includes('-t')) return 'commit';
      return last === 'a'.repeat(40) ? git.main : initial;
    }
    if (args.includes('ls-tree')) {
      if (args.includes('--name-only')) return config + '\0';
      if (args.includes(base) ? !git.main : !git.committed) return '';
      const blob = (args.includes(base) ? 'a' : 'b').repeat(40);
      return `100644 blob ${blob}\t${config}\0`;
    }
    throw new Error(args.join(' '));
  };
  t.mock.method(
    childProcess,
    'execFile',
    (
      _file: string,
      args: string[],
      _options: unknown,
      done: (error: unknown, out: Buffer) => void,
    ) => {
      const output = answer(args);
      done(output === null ? { code: 1 } : null, Buffer.from(output ?? ''));
      return {};
    },
  );
  t.mock.method(childProcess, 'spawnSync', (_file: string, args: string[]) => {
    if (git.known && args.slice(-3).join(' ') === 'symbolic-ref --quiet refs/remotes/origin/HEAD')
      return { status: 0, stdout: Buffer.from(remote + '\n') };
    if (git.known && args.slice(-4).join(' ') === 'show-ref --verify --hash ' + remote)
      return { status: 0, stdout: Buffer.from(base + '\n') };
    if (args.join(' ') === 'check-ignore -z --stdin') return { status: 1, stdout: '' };
    return { status: 1, stdout: Buffer.alloc(0) };
  });
  const realExecFileSync = childProcess.execFileSync;
  const systemRoot = process.env.SystemRoot ?? process.env.SYSTEMROOT;
  const system32 = systemRoot ? join(systemRoot, 'System32').toLowerCase() : null;
  t.mock.method(
    childProcess,
    'execFileSync',
    (file: string, args?: readonly string[], options?: Parameters<typeof realExecFileSync>[2]) => {
      if (process.platform === 'win32' && system32 && file.toLowerCase().startsWith(system32))
        return realExecFileSync(file, args, options);
      return '';
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const read = () => readFileSync(path, 'utf8');
  async function agents(...args: string[]) {
    const lines: string[] = [];
    const exit = await run(['agents', ...args, '--repository', root], {
      ...processHost(),
      home: root,
      environment: {
        LOCALAPPDATA: root,
        ...(systemRoot ? { SystemRoot: systemRoot } : {}),
      },
      write: (line) => lines.push(line),
    });
    const text = lines.at(-1)!;
    assert.equal(exit, EXIT.passed, text);
    return text;
  }
  const apply = (setup: string, ...args: string[]) => agents('apply', '--setup', setup, ...args);
  return { root, git, read, agents, apply };
}

test('activation names the paths for both review and QA', async (t) => {
  const p = project(t);
  mkdirSync(join(p.root, 'src'));
  const text = await p.apply('review-and-qa', '--writers', 'codex', '--scope', 'src');
  for (const part of ['Review turns on', 'The QA plan turns on']) {
    const line = text.split('\n').find((line) => line.includes(part));
    assert.match(line ?? '', /src\/, temrax\.config\.json/u);
    assert.doesNotMatch(line ?? '', /each pull request/u);
  }
  await p.apply('verify');
  assert.match(
    await p.apply('review-and-qa', '--writers', 'codex'),
    /temrax qa on each pull request/u,
  );
});

test('delivery follows QA on main even when turning it off', async (t) => {
  const p = project(t);
  const first = await p.apply('review-and-qa', '--writers', 'claude');
  assert.deepEqual(first.split('\n').slice(-6), [
    '  git switch -c temrax-agents',
    '  git add temrax.config.json',
    '  git commit -m "Set who reviews changes" temrax.config.json',
    '  git push -u origin temrax-agents',
    '  gh pr create --fill',
    '  temrax deliver',
  ]);
  p.git.main = p.read();
  const unchanged = await p.apply('review-and-qa');
  assert.match(unchanged, /It is in effect on origin\/trunk, as last fetched\./u);
  assert.doesNotMatch(unchanged, /  temrax qa\n|  temrax deliver/u);
  const off = await p.apply('verify');
  assert.match(off, /  gh pr create --fill\n  temrax qa\n  temrax deliver\n/u);
  assert.match(off, /ask for a review of this change/u);

  const base = JSON.parse(p.git.main);
  base.qa.required[0].paths = ['src/'];
  p.git.main = JSON.stringify(base);
  assert.match(await p.apply('verify'), /  gh pr create --fill\n  temrax deliver\n/u);
  base.qa.required[0].paths = [config];
  base.review.required[0].paths = ['src/'];
  p.git.main = JSON.stringify(base);
  const plan = await p.apply('verify');
  assert.match(plan, /  gh pr create --fill\n  temrax qa\n  temrax deliver$/u);
  assert.doesNotMatch(plan, /ask for a review of this change/u);
});

test('local setup waits for a readable base before a configuration PR', async (t) => {
  const p = project(t);
  const enable = () => p.apply('review', '--writers', 'claude');
  const initial = p.read();
  p.git.main = '';
  const missing = await enable();
  assert.doesNotMatch(missing, /git switch|gh pr create|temrax deliver|temrax init/u);
  assert.match(missing, /setup commit.*origin\/trunk/u);

  p.git.main = '{';
  assert.match(await enable(), /Correct .*temrax\.config\.json on origin\/trunk/u);
  p.git.known = false;
  const unknown = await enable();
  assert.doesNotMatch(unknown, /gh pr create|temrax deliver/u);
  assert.match(unknown, /main branch/u);
  p.git.known = true;
  p.git.main = initial;
  assert.match(await enable(), /  gh pr create --fill\n  temrax deliver$/u);

  p.git.main = '';
  p.git.committed = false;
  assert.match(
    await enable(),
    /  git commit -m "Set up Temrax" temrax\.config\.json\n  git push$/u,
  );
});

test('risk tags need a contract for a second review', async (t) => {
  const p = project(t);
  await p.apply('review', '--writers', 'codex');
  const options = ['review', '--written-by', 'openai', '--by', 'anthropic', '--second', 'google'];
  const first = await p.agents(...options);
  assert.match(first, /Nothing asks for a second review yet\./u);
  assert.match(first, /standard single-user delivery.*no risk tags/iu);
  assert.match(first, /contract.*review\.second\.tags/u);

  const file = JSON.parse(p.read());
  file.review.second = { role: 'second-review', tags: ['security'] };
  writeFileSync(join(p.root, config), JSON.stringify(file));
  for (const text of [await p.agents(...options), await p.agents()]) {
    assert.doesNotMatch(text, /Nothing asks for a second review/u);
    assert.match(text, /reviews changes tagged security/u);
    assert.match(text, /standard single-user delivery.*no risk tags/iu);
    assert.match(text, /contract.*review\.second\.tags/u);
  }
});

test('subscription advice skips the author unless another job needs that vendor', async (t) => {
  const p = project(t);
  const subscriptions = (text: string) =>
    [...text.matchAll(/mark-personal --subscription (\S+)/gu)].map((match) => match[1]);
  const reviewers = ['--reviewers', 'gpt-6.1-sol:xhigh,claude-opus-5-5:high'];
  const one = await p.apply('review', '--writers', 'codex', ...reviewers);
  assert.deepEqual(subscriptions(one), ['anthropic']);
  const own = ['review', '--written-by', 'openai', '--by', 'openai,anthropic'];
  assert.deepEqual(subscriptions(await p.agents(...own)), ['anthropic']);
  assert.deepEqual(subscriptions(await p.agents()), ['anthropic']);
  const second = await p.agents(...own, '--second', 'openai');
  assert.match(second, /mark-personal --subscription "anthropic,openai" once/u);
  await p.apply('verify');
  const both = await p.apply('review', '--writers', 'claude,codex', ...reviewers);
  assert.deepEqual(subscriptions(both), ['"openai,anthropic"', '"openai,anthropic"']);

  await p.apply('verify');
  const qa = await p.apply('review-and-qa', '--writers', 'claude', ...reviewers);
  assert.deepEqual(subscriptions(qa), ['"openai,anthropic"', '"openai,anthropic"']);
});

test('a fetched main with review and QA governs even a locally uncommitted setup', async (t) => {
  const p = project(t, 'main');
  await p.apply('review-and-qa', '--writers', 'claude');
  p.git.main = p.read();
  p.git.committed = false;
  const text = await p.apply('verify');
  assert.match(text, /gh pr create --fill\n  temrax qa\n  temrax deliver/u);
  assert.match(text, /ask for a review of this change/u);
  assert.doesNotMatch(text, /Set up Temrax/u);
});
