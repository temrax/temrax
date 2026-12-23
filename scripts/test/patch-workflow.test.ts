// Independent job and step order oracle. No release tool reads or builds these expectations.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { planCandidate, verifyPlaces } from '../../packages/cli/src/verify-plan.ts';
import { readContract } from '../../packages/cli/src/verify.ts';
import { queueWorld } from '../../packages/cli/test/support/queue-world.ts';
import { gitPath } from '../../packages/cli/test/support/world.ts';
import teamProject from '../../packages/core/test/fixtures/team-project.json' with { type: 'json' };
import { projectText } from '../../packages/gate/test/support/world.ts';
import { lockfileOf } from '../../packages/stack-node/test/support/lockfile.ts';
import { environmentProfileDigest, repositoryHead } from '../../packages/verify/src/index.ts';

const workflow = (file: string) =>
  readFileSync(
    new URL('../../.github/workflows/' + file + '.yml', import.meta.url),
    'utf8',
  ).replaceAll('\r', '');
function jobs(file: string) {
  const parts = workflow(file)
    .split('\njobs:\n')[1]!
    .split(/^  ([a-z-]+):\n/m);
  const entries = new Map<string, string>();
  for (let i = 1; i < parts.length; i += 2) entries.set(parts[i]!, parts[i + 1]!);
  return entries;
}

test('the patch workflow packs once and the same manifest reaches all three consumers before use', () => {
  const all = workflow('release');
  assert.doesNotMatch(all, /workflow_dispatch|continue-on-error|^ +if:|secrets\./m);
  const plan = jobs('release');
  assert.deepEqual([...plan.keys()], ['build', 'suite', 'windows-install', 'publish', 'registry']);
  assert.equal(all.split('release.ts pack --out').length, 2);
  assert.equal(all.split('actions/upload-artifact@').length, 2);
  assert.match(plan.get('build')!, /manifest=\$\(sha256sum "\$RUNNER_TEMP\/release\/release.json"/);
  for (const [job, command] of [
    ['suite', 'release.ts suite'],
    ['windows-install', 'release-install.ts --from'],
    ['publish', 'release.ts publish'],
  ] as const) {
    const body = plan.get(job)!;
    assert.equal(
      body.match(/^    needs: (.+)$/m)?.[1],
      job === 'publish' ? '[build, suite, windows-install]' : 'build',
    );
    const load = body.indexOf('actions/download-artifact@');
    const expected = body.indexOf('MANIFEST: ${{ needs.build.outputs.manifest }}');
    const check = body.indexOf(
      job === 'windows-install' ? '$digest -ne $env:MANIFEST' : 'sha256sum --check --strict',
    );
    assert.ok(
      load >= 0 && load < expected && expected < check && check < body.indexOf(command),
      job,
    );
  }
  for (const [job, body] of plan) {
    assert.equal(body.includes('id-token: write'), job === 'publish');
    assert.equal(body.includes('environment: npm-release'), job === 'publish');
  }
  const result = plan.get('registry')!;
  assert.match(result, /needs: \[build, publish\]/);
  assert.match(result, /runs-on: windows-latest/);
  assert.doesNotMatch(
    result,
    /actions\/download-artifact|release\.ts (?:pack|suite|publish)|release-install\.ts|write|environment:/,
  );
});

test('only the checked PR scope can suppress a disposable candidate build', () => {
  const plan = jobs('release-candidate');
  assert.match(plan.get('scope')!, /version-only: \$\{\{ steps.scope.outputs.version-only \}\}/);
  assert.match(plan.get('scope')!, /run: node scripts\/ci\/version.ts/);
  const build = plan.get('build')!;
  assert.match(build, /needs: scope/);
  assert.match(
    build,
    /github.event_name == 'push' \|\| \(needs.scope.result == 'success' && needs.scope.outputs.version-only == 'false'\)/,
  );
  assert.match(build, /node scripts\/release.ts version "\$GITHUB_RUN_ID.0.0"/);
});

test('actual candidate scope requires a pure patch and the project queue in single-user mode', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ci-version-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH ?? '',
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? '' } : {}),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
    TEMP: root,
    TMP: root,
  };
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Scope',
        '-c',
        'user.email=scope@example.invalid',
        '-c',
        'core.autocrlf=false',
        ...args,
      ],
      { cwd: root, env, encoding: 'utf8' },
    ).trim();
  git('init', '--quiet', '-b', 'main');
  const commit = () => git('commit-tree', git('write-tree'), '-m', 'Example');
  const write = (name: string, body: string) => writeFileSync(join(root, name), body);
  function tree(version: string) {
    for (let i = 0; i < 25; i++) {
      const folder = 'packages/' + (i === 0 ? 'cli' : 'lib-' + i);
      mkdirSync(join(root, folder), { recursive: true });
      const m =
        i === 0
          ? { name: 'temrax', version, devDependencies: { 'lib-1': 'workspace:' + version } }
          : { name: 'lib-' + i, version };
      write(folder + '/package.json', JSON.stringify(m, null, 2) + '\n');
    }
    write('pnpm-lock.yaml', '        specifier: workspace:' + version + '\n');
    write('CHANGELOG.md', (version === '1.2.4' ? '## 1.2.4\n\nFix.\n\n' : '') + '## 1.2.3\n');
    git('add', '--', 'packages', 'pnpm-lock.yaml', 'CHANGELOG.md');
    return commit();
  }
  function pair(mode: string, queue: string, verify: string) {
    const stages = [
      { component: 'queue-gate', stage: queue },
      { component: 'verify', stage: verify },
    ];
    write(
      'temrax.config.json',
      JSON.stringify({ schemaVersion: 9, operation: { mode }, delivery: { stages } }),
    );
    git('add', '--', 'temrax.config.json');
    return { base: tree('1.2.3'), head: tree('1.2.4') };
  }
  function check(
    { base, head }: ReturnType<typeof pair>,
    expected: boolean,
    repo = 'temrax/temrax',
    event = 'pull_request',
  ) {
    write('output', '');
    write('event.json', JSON.stringify({ pull_request: { base: { sha: base } } }));
    execFileSync(process.execPath, [join(import.meta.dirname, '../ci/version.ts')], {
      cwd: root,
      env: {
        ...env,
        GITHUB_EVENT_NAME: event,
        GITHUB_REPOSITORY: repo,
        GITHUB_SHA: head,
        GITHUB_OUTPUT: join(root, 'output'),
        GITHUB_EVENT_PATH: join(root, 'event.json'),
      },
    });
    assert.equal(
      readFileSync(join(root, 'output'), 'utf8'),
      'version-only=' + expected + '\n',
      repo + ' ' + event,
    );
  }
  const pure = pair('single-user', 'required', 'required');
  check(pure, true);
  check(pure, false, 'other/repo');
  check(pure, false, 'temrax/temrax', 'push');
  write('product.ts', 'export const value=1;\n');
  git('add', '--', 'product.ts');
  check({ ...pure, head: commit() }, false);
  check(pair('team', 'required', 'required'), false);
  check(pair('single-user', 'observing', 'required'), false);
  check(pair('single-user', 'required', 'observing'), false);

  // The same pure change must retain the ordinary test outside queue planning and in a team.
  const world = queueWorld(t);
  const regular = 'test/regular.test.mjs';
  const release = 'scripts/test/release-version.test.ts';
  mkdirSync(join(root, 'test'));
  mkdirSync(join(root, 'scripts/test'), { recursive: true });
  write(
    'package.json',
    JSON.stringify({ scripts: { test: 'node --test "test/*.test.mjs" "scripts/test/*.test.ts"' } }),
  );
  write(regular, '');
  write(release, '');
  git('add', '--', 'package.json', regular, release);
  const places = {
    ...verifyPlaces(world.state),
    jobs: join(world.state, 'verify', 'jobs', 'own'),
    reports: join(world.home, 'reports'),
  };
  mkdirSync(places.jobs, { recursive: true });
  const profile = { environment: {}, tools: new Map() };
  async function checkSelection(team: boolean) {
    const lock = lockfileOf({
      'node_modules/typescript/package.json': JSON.stringify({ version: '7.0.2' }),
    });
    function revision(version: string) {
      const original = tree(version);
      if (team) return original;
      const importer =
        '  packages/cli:\n    devDependencies:\n      lib-1:\n' +
        '        specifier: workspace:' +
        version +
        '\n        version: link:../lib-1\n';
      write('pnpm-lock.yaml', lock.replace('\npackages:', importer + '\npackages:'));
      git('add', '--', 'pnpm-lock.yaml');
      return commit();
    }
    if (!team) {
      write('tsconfig.json', '{"compilerOptions":{"noEmit":true}}');
      git('add', '--', 'tsconfig.json');
    }
    write(
      'temrax.config.json',
      projectText({
        version: 9,
        extra: team
          ? teamProject
          : {
              operation: { mode: 'single-user' },
              evidence: { stack: { adapter: 'node', checks: ['typecheck'] } },
            },
      }),
    );
    git('add', '--', 'temrax.config.json');
    const base = revision('1.2.3');
    const head = revision('1.2.4');
    const plan = await planCandidate({
      host: world.host,
      candidate: { repository: root, git: gitPath() },
      base,
      head,
      places,
      profile,
      profileDigest: environmentProfileDigest(profile.environment, profile.tools),
      contract: team ? readContract(world.contract) : repositoryHead(),
      ...(team ? { queueRepository: 'temrax/temrax' } : {}),
    });
    if (!team) {
      assert.deepEqual(plan.checks, ['typecheck']);
      assert.ok(plan.basePlan.steps.some((step) => step.fixed && step.label === 'typecheck'));
    }
    assert.deepEqual(
      plan.basePlan.steps.flatMap((step) => step.members).sort(),
      [release, regular],
      team ? 'team queue' : 'outside the queue',
    );
  }
  return checkSelection(true).then(() => checkSelection(false));
});
