import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { createAuditScopeGit, decideAuditScope } from '../../scripts/ci/main-audit-range.ts';
import { CURRENT_AUDIT_STEPS } from '../../scripts/queue-gate/v5/base-audit.ts';
import { scanCommitsWithGitleaks, scanStagedWithGitleaks } from '../lib/gitleaks.ts';
import { hookEnvironment, hostTools } from '../lib/process.ts';
import { createSandbox, fakeGithubToken, HOOKS_FOLDER } from './sandbox.ts';

const windows = process.platform === 'win32';
const names = ['node', 'gitleaks', 'git'] as const;
const fileName = (name: string) => (windows ? name + '.exe' : name);

function sandbox(t: TestContext) {
  const s = createSandbox();
  t.after(() => s.dispose());
  return s;
}

test('Windows uses installed .exe files and never the current folder, including on Linux CI', () => {
  const root = 'C:\\project';
  const host = 'D:\\host';
  const rejected = ['', '.', 'tools', 'C:bin', '\\bin', root, 'c:\\PROJECT\\tools'];
  for (const name of names) {
    const installed = host + '\\' + name + '.exe';
    const probes: string[] = [];
    const system = {
      platform: 'win32' as const,
      canonical: (file: string) => file,
      runnable: (file: string) => {
        probes.push(file);
        return file === installed || file === root + '\\' + name + '.exe';
      },
    };
    const none = hostTools(root, rejected.join(';'), system);
    assert.throws(() => none.executable(name));
    assert.deepEqual(probes, []);
    const found = hostTools(root, [...rejected, host].join(';'), system);
    assert.equal(found.search, host);
    assert.equal(found.executable(name), installed);
    assert.deepEqual(probes, [installed]);
  }
});

test('a child receives exactly one search path regardless of inherited casing', () => {
  const env = hookEnvironment(
    { Path: 'old', path: 'old', pAtH: 'old', PATH: 'old', OTHER: 'keep' },
    'host',
  );
  assert.deepEqual(
    Object.keys(env).filter((k) => k.toUpperCase() === 'PATH'),
    ['PATH'],
  );
  assert.equal(env.PATH, 'host');
  assert.equal(env.OTHER, 'keep');
  assert.equal(env.NoDefaultCurrentDirectoryInExePath, '1');
});

test('only absolute host folders can supply hook programs', (t) => {
  const s = sandbox(t);
  const host = path.join(s.root, 'host');
  const local = path.join(s.repository, 'tools');
  mkdirSync(host);
  mkdirSync(local);
  for (const name of names) {
    for (const dir of [s.repository, local, host])
      writeFileSync(path.join(dir, fileName(name)), '', { mode: 0o755 });
    const untrusted = ['', 'tools', s.repository, local];
    assert.throws(() => hostTools(s.repository, untrusted.join(path.delimiter)).executable(name));
    const trusted = hostTools(s.repository, [...untrusted, host].join(path.delimiter));
    assert.equal(trusted.executable(name), path.join(realpathSync.native(host), fileName(name)));
  }
});

for (const name of names)
  test('real hooks ignore checkout copies of ' + name, (t) => {
    const s = sandbox(t);
    const binary = hostTools(s.repository).executable('git');
    const recorder = path.join(s.root, 'started.cjs');
    const log = path.join(s.root, 'started.log');
    writeFileSync(
      recorder,
      "require('node:fs').appendFileSync(" + JSON.stringify(log) + ",process.execPath+'\\n')",
    );
    const git = (args: string[], first: string) =>
      spawnSync(binary, args, {
        cwd: s.repository,
        encoding: 'utf8',
        windowsHide: true,
        env: {
          ...s.env,
          NODE_OPTIONS: '--require="' + recorder.split(path.sep).join('/') + '"',
          PATH: [first, process.env.PATH].join(path.delimiter),
        },
      });
    const local = path.join(s.repository, 'tools');
    mkdirSync(local);
    for (const dir of [s.repository, local]) {
      const file = path.join(dir, fileName(name));
      if (windows) copyFileSync(process.execPath, file);
      else writeFileSync(file, '#!/bin/sh\n: > unexpected\nexit 0\n', { mode: 0o755 });
    }
    assert.equal(git(['config', 'core.hooksPath', HOOKS_FOLDER], local).status, 0);
    const submit = (text: string, entry: string) => {
      s.write('sample.txt', text + '\n');
      assert.equal(git(['add', '--', 'sample.txt'], entry).status, 0);
      const result = git(['commit', '-m', 'Sample'], entry);
      assert.equal(existsSync(path.join(s.repository, 'unexpected')), false);
      return result;
    };
    const clean = submit('ordinary text', local);
    assert.equal(clean.status, 0, clean.stderr);
    for (const entry of ['tools', local]) {
      const blocked = submit('token = ' + fakeGithubToken(), entry);
      assert.notEqual(blocked.status, 0);
      assert.match(blocked.stderr, /gitleaks rule github-pat \[Z0\]/);
      assert.equal(git(['rev-list', '--count', 'HEAD'], local).stdout.trim(), '1');
    }
    const remote = path.join(s.root, 'remote.git');
    assert.equal(git(['init', '--bare', remote], local).status, 0);
    const pushed = git(['push', remote, 'main'], local);
    assert.equal(pushed.status, 0, pushed.stderr);
    const started = readFileSync(log, 'utf8').trim().split('\n');
    assert.ok(started.length >= 5);
    for (const file of started)
      assert.equal(realpathSync.native(file), realpathSync.native(process.execPath));
  });

test('a direct history scan filters every spelling of the Git search path', (t) => {
  const s = sandbox(t);
  const local = path.join(s.repository, 'tools');
  mkdirSync(local);
  const git = path.join(local, fileName('git'));
  if (windows) copyFileSync(process.execPath, git);
  else writeFileSync(git, '#!/bin/sh\n: > "$MARKER"\nexit 0\n', { mode: 0o755 });
  const marker = path.join(s.root, 'unexpected');
  const commit = (text: string) => {
    s.write('sample.txt', text + '\n');
    assert.equal(s.git(['add', '--', 'sample.txt']).status, 0);
    assert.equal(s.git(['commit', '-qm', 'Sample']).status, 0);
  };
  commit('ordinary text');
  const scan = (first: string) => {
    const result = spawnSync(
      process.execPath,
      [path.join(HOOKS_FOLDER, 'temrax-hook.ts'), 'scan-history', 'HEAD'],
      {
        cwd: s.repository,
        windowsHide: true,
        encoding: 'utf8',
        env: {
          ...s.env,
          MARKER: marker,
          Path: local,
          pAtH: local,
          PATH: [first, process.env.PATH].join(path.delimiter),
        },
      },
    );
    assert.equal(existsSync(marker), false);
    return result;
  };
  const clean = scan(local);
  assert.equal(clean.status, 0, clean.stderr);
  commit('token = ' + fakeGithubToken());
  commit('removed');
  for (const first of ['tools', local]) {
    const result = scan(first);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /gitleaks rule github-pat \[Z0\]/);
  }
});

for (const secret of [false, true])
  test('the hook and workflow scans use host defaults, fixture present: ' + secret, (t) => {
    const s = sandbox(t);
    const tracked = 'sample.txt';
    const rules = '[extend]\nuseDefault = true\n[allowlist]\npaths = ["sample[.]txt"]\n';
    const stage = () => assert.equal(s.git(['add', '.']).status, 0);
    const commit = () => assert.equal(s.git(['commit', '-qm', 'Sample']).status, 0);
    s.write(tracked, secret ? 'token = ' + fakeGithubToken() + '\n' : 'ordinary text\n');
    s.write('.gitleaks.toml', rules);
    s.write('.gitleaksignore', tracked + ':github-pat:1\n');
    stage();
    const expected = secret ? ['rule github-pat'] : [];
    assert.deepEqual(
      scanStagedWithGitleaks(s.repository).map((f) => f.rule),
      expected,
    );
    commit();
    const sha = s.git(['rev-parse', 'HEAD']).stdout.trim();
    const ignore = sha + ':' + tracked + ':github-pat:1\n';
    s.write('.gitleaksignore', ignore);
    stage();
    commit();
    assert.deepEqual(
      scanCommitsWithGitleaks(['HEAD'], s.repository).map((f) => f.rule),
      expected,
    );
    if (windows) return;
    const plain = () =>
      spawnSync('gitleaks', ['git', '--redact', '--no-banner', '.'], {
        cwd: s.repository,
        env: s.env,
      }).status;
    unlinkSync(path.join(s.repository, '.gitleaksignore'));
    assert.equal(plain(), 0, 'candidate rules alone');
    unlinkSync(path.join(s.repository, '.gitleaks.toml'));
    assert.equal(plain(), secret ? 1 : 0, 'scanner without either candidate file');
    s.write('.gitleaksignore', ignore);
    assert.equal(plain(), 0, 'candidate ignore alone');
    s.write('.gitleaks.toml', rules);
    for (const name of ['ci', 'main-audit']) {
      const temp = path.join(s.root, name);
      mkdirSync(temp);
      symlinkSync(hostTools(s.repository).executable('gitleaks'), path.join(temp, 'gitleaks'));
      const workflow = readFileSync(
        path.join(HOOKS_FOLDER, '../.github/workflows/' + name + '.yml'),
        'utf8',
      );
      const stepName =
        name === 'ci' ? 'Scan the whole history for secrets' : 'Scan history for secrets';
      const scan = new RegExp(
        ` - name: ${stepName}\\n(?: +env:\\n(?: +\\w+: .*\\n)+)? +shell: bash\\n +run: \\|\\n((?: {10}.*\\n)+)`,
        'u',
      ).exec(workflow);
      assert.ok(scan);
      const result = spawnSync('bash', ['-e', '-c', scan[1]!], {
        encoding: 'utf8',
        cwd: s.repository,
        env: { ...s.env, RUNNER_TEMP: temp },
      });
      assert.equal(result.status, secret ? 1 : 0, name);
      if (secret) assert.match(result.stdout + result.stderr, /github-pat/);
      assert.equal(s.git(['status', '--porcelain']).stdout, '');
    }
  });

test(
  'every scan uses absolute host files with the default rules and no ignores',
  { skip: windows },
  (t) => {
    const s = sandbox(t);
    const log = path.join(s.root, 'scans');
    const bin = path.join(s.root, 'gitleaks');
    writeFileSync(
      bin,
      `#!/bin/sh
set -eu
[ "$1" != version ] || exit 0
mode=$1
config=''
ignore=''
while [ "$#" -gt 0 ]; do
 case "$1" in
   --config) config=$2 ;;
   --gitleaks-ignore-path) ignore=$2 ;;
 esac
 shift
done
echo "$mode" >> "$LOG"
for file in "$config" "$ignore"; do
 case "$file" in "$TREE/"*) exit 3 ;; /*) test -f "$file" ;; *) exit 3 ;; esac
done
printf '[extend]\\nuseDefault = true\\n' | cmp - "$config"
test ! -s "$ignore"
`,
      { mode: 0o755 },
    );
    const env = { ...s.env, TREE: s.repository, LOG: log, PATH: s.root + ':' + process.env.PATH };
    const hook = (args: string[], input = '') => {
      const result = spawnSync(
        process.execPath,
        [path.join(HOOKS_FOLDER, 'temrax-hook.ts'), ...args],
        {
          cwd: s.repository,
          env,
          input,
          encoding: 'utf8',
        },
      );
      assert.equal(result.status, 0, result.stderr);
    };
    s.write('note', 'plain text\n');
    s.git(['add', 'note']);
    hook(['pre-commit']);
    hook(['commit-msg', 'note']);
    hook(['check-text', 'note']);
    assert.equal(s.git(['commit', '-qm', 'Test']).status, 0);
    const sha = s.git(['rev-parse', 'HEAD']).stdout.trim();
    const remote = path.join(s.root, 'remote.git');
    assert.equal(s.git(['init', '--bare', remote]).status, 0);
    hook(
      ['pre-push', 'origin', remote],
      'refs/heads/main ' + sha + ' refs/heads/main ' + '0'.repeat(40) + '\n',
    );
    hook(['scan-history', 'HEAD']);
    const checkName = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        'import {scanWithGitleaks} from ' +
          JSON.stringify(new URL('../lib/gitleaks.ts', import.meta.url).href) +
          "; scanWithGitleaks('note','name');",
      ],
      { cwd: s.repository, env, encoding: 'utf8' },
    );
    assert.equal(checkName.status, 0, checkName.stderr);
    const modes = readFileSync(log, 'utf8').trim().split('\n');
    assert.deepEqual([...new Set(modes)].sort(), ['dir', 'git', 'stdin']);
    assert.ok(modes.filter((mode) => mode === 'git').length >= 2);
  },
);

test('main-audit incremental range switches to full on new search rule and catches an old commit', async (t) => {
  const s = sandbox(t);
  cpSync(HOOKS_FOLDER, path.join(s.repository, '.githooks'), {
    recursive: true,
    filter: (src) => path.basename(src) !== 'test',
  });
  const commit = (message: string) => {
    assert.equal(s.git(['add', '-A']).status, 0);
    assert.equal(s.git(['commit', '-qm', message]).status, 0);
    return s.git(['rev-parse', 'HEAD']).stdout.trim();
  };
  const canary = 'temrax-v1285-retroactive-marker';
  s.write('docs/old.txt', `historical line: ${canary}\n`);
  const c1 = commit('old commit');
  s.write('packages/ok.ts', 'export const ok = true;\n');
  const c2 = commit('clean landed commit');
  const generalPath = path.join(s.repository, '.githooks', 'lists', 'general.txt');
  writeFileSync(
    generalPath,
    `${readFileSync(generalPath, 'utf8')}\nZ9 - temrax-v1285-[r]etroactive-marker\n`,
    'utf8',
  );
  const c3 = commit('add search rule matching old commit');

  const greenApi = async (question: string) => {
    if (question.includes(`head_sha=${c2}`)) {
      return {
        status: 200,
        text: JSON.stringify({
          total_count: 1,
          workflow_runs: [
            {
              id: 88,
              path: '.github/workflows/main-audit.yml',
              event: 'push',
              head_branch: 'main',
              head_sha: c2,
              run_attempt: 1,
              status: 'completed',
              conclusion: 'success',
              repository: { id: 4242 },
              head_repository: { id: 4242 },
            },
          ],
        }),
      };
    }
    if (question.includes('/actions/runs/88/attempts/1/jobs?')) {
      return {
        status: 200,
        text: JSON.stringify({
          total_count: 1,
          jobs: [
            {
              name: 'main-audit',
              run_id: 88,
              run_attempt: 1,
              head_sha: c2,
              status: 'completed',
              conclusion: 'success',
              steps: CURRENT_AUDIT_STEPS.map((name) => ({
                name,
                status: 'completed',
                conclusion: 'success',
              })),
            },
          ],
        }),
      };
    }
    return { status: 200, text: JSON.stringify({ total_count: 0, workflow_runs: [] }) };
  };

  const scope = await decideAuditScope({
    expectedHead: c3,
    repositoryId: '4242',
    git: createAuditScopeGit(s.repository),
    api: greenApi,
  });
  assert.equal(scope.mode, 'full');
  assert.equal(scope.range, '');
  assert.equal(scope.reason, 'rule_scanner_or_tool_changed');
  assert.equal(scope.trigger, '.githooks/lists/general.txt');

  const hook = path.join(s.repository, '.githooks', 'temrax-hook.ts');
  const narrowed = spawnSync(process.execPath, [hook, 'scan-history', `${c2}..${c3}`], {
    cwd: s.repository,
    encoding: 'utf8',
    env: s.env,
  });
  assert.equal(narrowed.status, 0, narrowed.stdout + narrowed.stderr);
  const fullRun = spawnSync(process.execPath, [hook, 'scan-history', scope.range || 'HEAD'], {
    cwd: s.repository,
    encoding: 'utf8',
    env: s.env,
  });
  assert.equal(fullRun.status, 1, fullRun.stdout + fullRun.stderr);
  assert.match(fullRun.stdout + fullRun.stderr, /old\.txt/u);

  if (windows) return;
  const workflow = readFileSync(
    path.join(HOOKS_FOLDER, '../.github/workflows/main-audit.yml'),
    'utf8',
  );
  const secretStep =
    / - name: Scan history for secrets\n(?: +env:\n(?: +\w+: .*\n)+)? +shell: bash\n +run: \|\n((?: {10}.*\n)+)/u.exec(
      workflow,
    );
  const hookStep =
    / - name: Scan history with the general search list\n(?: +#.*\n)* +if: .*\n(?: +env:\n(?: +\w+: .*\n)+)? +shell: bash\n +run: \|\n((?: {10}.*\n)+)/u.exec(
      workflow,
    );
  assert.ok(secretStep && hookStep);
  const temp = path.join(s.root, 'main-audit-bash');
  mkdirSync(temp);
  symlinkSync(hostTools(s.repository).executable('gitleaks'), path.join(temp, 'gitleaks'));
  for (const [label, script] of [
    ['secrets', secretStep[1]!],
    ['hook', hookStep[1]!],
  ] as const) {
    const badRange = spawnSync('bash', ['-e', '-c', script], {
      cwd: s.repository,
      encoding: 'utf8',
      env: { ...s.env, RUNNER_TEMP: temp, AUDIT_RANGE: '--all' },
    });
    assert.notEqual(badRange.status, 0, `${label} must refuse malformed AUDIT_RANGE`);
    const wrongTail = spawnSync('bash', ['-e', '-c', script], {
      cwd: s.repository,
      encoding: 'utf8',
      env: { ...s.env, RUNNER_TEMP: temp, AUDIT_RANGE: `${c1}..${c2}` },
    });
    assert.notEqual(wrongTail.status, 0, `${label} must refuse AUDIT_RANGE not ending at HEAD`);
  }
  const incSecret = spawnSync('bash', ['-e', '-c', secretStep[1]!], {
    cwd: s.repository,
    encoding: 'utf8',
    env: { ...s.env, RUNNER_TEMP: temp, AUDIT_RANGE: `${c2}..${c3}` },
  });
  assert.equal(incSecret.status, 0, incSecret.stdout + incSecret.stderr);
  const incHook = spawnSync('bash', ['-e', '-c', hookStep[1]!], {
    cwd: s.repository,
    encoding: 'utf8',
    env: { ...s.env, RUNNER_TEMP: temp, AUDIT_RANGE: `${c2}..${c3}` },
  });
  assert.equal(incHook.status, 0, incHook.stdout + incHook.stderr);
  const fullHook = spawnSync('bash', ['-e', '-c', hookStep[1]!], {
    cwd: s.repository,
    encoding: 'utf8',
    env: { ...s.env, RUNNER_TEMP: temp, AUDIT_RANGE: '' },
  });
  assert.equal(fullHook.status, 1, fullHook.stdout + fullHook.stderr);
  assert.match(fullHook.stdout + fullHook.stderr, /old\.txt/u);

  s.write('docs/new-secret.txt', `token = ${fakeGithubToken()}\n`);
  const c4 = commit('new commit with secret');
  const caughtSecret = spawnSync('bash', ['-e', '-c', secretStep[1]!], {
    cwd: s.repository,
    encoding: 'utf8',
    env: { ...s.env, RUNNER_TEMP: temp, AUDIT_RANGE: `${c3}..${c4}` },
  });
  assert.equal(caughtSecret.status, 1, caughtSecret.stdout + caughtSecret.stderr);
  assert.match(caughtSecret.stdout + caughtSecret.stderr, /github-pat/u);
});
