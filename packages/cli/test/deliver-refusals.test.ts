import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { githubProgram, pythonProgram } from '../src/deliver.ts';
import { deliverProject } from './support/deliver-command.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { accountHome } from './support/account-home.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('a base without a setup is sent to init and not to another fetch', async (t) => {
  const { world, target, row, remote, hostFor } = await setup(t);
  git(world.work, ['switch', '--quiet', '--create', 'bare', world.base]);
  git(world.work, ['rm', '--quiet', 'temrax.config.json']);
  git(world.work, ['commit', '--quiet', '--message', 'Before the setup']);
  const base = git(world.work, ['rev-parse', 'HEAD']).trim();
  git(world.work, ['switch', '--quiet', '-']);
  const stop = (at: string, message: RegExp | string) => {
    remote.tip = at;
    return assert.rejects(deliverProject(hostFor([{ ...row, base: at }]), target), {
      code: 'base_changed',
      message,
    });
  };
  /** The sentence of a verification against the same base. */
  const told = async (at: string, message: RegExp | string): Promise<string> => {
    const place = ['--repository', world.work, '--base', at, '--git', gitPath()];
    assert.equal(await run(['verify', 'run', ...place], world.host), EXIT.refused);
    if (typeof message === 'string') assert.equal(world.last().message, message);
    else assert.match(world.last().message, message);
    return world.last().message;
  };
  const missingSetup =
    'The base commit has no temrax.config.json. If the file is missing, run temrax init. If it exists, run "git check-ignore -v -- temrax.config.json" in the project root to see the rule. If Git ignores it, review the file and run "git add -f temrax.config.json" or add "!temrax.config.json" at the end of .gitignore and stage both files. Commit the setup on the default branch and retry with the new base.';
  await stop(base, await told(base, missingSetup));
  // One that cannot be used is corrected there. One that is not here yet is fetched.
  git(world.work, ['switch', '--quiet', 'bare']);
  writeFileSync(join(world.work, 'temrax.config.json'), '{"schemaVersion":7,"ruter":{}}');
  git(world.work, ['add', 'temrax.config.json']);
  git(world.work, ['commit', '--quiet', '--message', 'Not a setup']);
  const unusable = git(world.work, ['rev-parse', 'HEAD']).trim();
  git(world.work, ['switch', '--quiet', '-']);
  const cannot = /cannot use the temrax\.config\.json of the base commit \([a-z_]+\)/u;
  await stop(unusable, await told(unusable, cannot));
  assert.equal(world.last().place, 'ruter');
  assert.match(world.last().message, /ruter is an unknown key .*router/u);
  await stop(
    'a'.repeat(40),
    'The branch is behind main on changes that affect verification. Run "git fetch origin", then "git merge origin/main", push the branch, and run "temrax deliver" again.',
  );
  remote.tip = undefined;
});

for (const mode of ['red', 'observing', 'moved'] as const) {
  test('delivery refuses ' + mode + ' without a platform update', async (t) => {
    const { world, service, target, row, hostFor } = await setup(t, mode);
    accountHome(t, world.host.home);
    let collections = 0;
    const background = () => collections++;
    const attempt = deliverProject({ ...hostFor([row]), background }, target);
    if (mode === 'red') assert.equal(await attempt, EXIT.domainBlocked);
    else
      await assert.rejects(attempt, {
        code: mode === 'observing' ? 'delivery_mode' : 'pull_changed',
      });
    assert.deepEqual(service.advances(), []);
    // The work for a change that is not green yet is kept as well. A refusal keeps nothing.
    assert.equal(collections, mode === 'red' ? 1 : 0);
  });
}

test('GitHub CLI is found at its usual places, and a missing one or a missing sign-in says what to do', async (t) => {
  /** A computer on which the links at `links` lead to the files beside them. */
  const asked: string[] = [];
  const at = (links: Readonly<Record<string, string>>) => (paths: readonly string[]) => {
    asked.push(...paths);
    return paths.map((path) => links[path]).find((file) => file !== undefined);
  };
  const linux = { platform: 'linux' } as const;
  const snap = { '/snap/bin/gh': '/usr/bin/snap' };
  const brew = { '/usr/local/bin/gh': '/usr/local/Cellar/gh/2.80.0/bin/gh' };
  assert.equal(githubProgram(linux, at(brew)), '/usr/local/Cellar/gh/2.80.0/bin/gh');
  // Called by its real name snap would start itself and not GitHub CLI.
  assert.equal(githubProgram(linux, at(snap)), '/snap/bin/gh');
  assert.equal(githubProgram(linux, at({ ...snap, ...brew })), brew['/usr/local/bin/gh']);
  const linuxbrew = posix.join('/home', 'linuxbrew', '.linuxbrew', 'bin', 'gh');
  for (const [platform, root, home, places, expectedProbes] of [
    [
      'linux',
      '/project',
      () => '/account',
      `/usr/bin/gh, /opt/homebrew/bin/gh, /usr/local/bin/gh, /snap/bin/gh, ${linuxbrew}, /run/current-system/sw/bin/gh, /nix/var/nix/profiles/default/bin/gh`,
      `/usr/bin/gh, /opt/homebrew/bin/gh, /usr/local/bin/gh, /snap/bin/gh, ${linuxbrew}, /run/current-system/sw/bin/gh, /nix/var/nix/profiles/default/bin/gh`,
    ],
    [
      'darwin',
      '/project',
      () => '/account',
      '/usr/bin/gh, /opt/homebrew/bin/gh, /usr/local/bin/gh, /snap/bin/gh',
      '/usr/bin/gh, /opt/homebrew/bin/gh, /usr/local/bin/gh, /snap/bin/gh',
    ],
    [
      'win32',
      'C:\\project',
      () => 'C:\\account',
      'C:\\Program Files\\GitHub CLI\\gh.exe, Scoop in your account',
      'C:\\Program Files\\GitHub CLI\\gh.exe, C:\\account\\scoop\\apps\\gh\\current\\bin\\gh.exe',
    ],
  ] as const) {
    asked.length = 0;
    assert.throws(() => githubProgram({ platform }, at({}), root, home, (file) => file), {
      code: 'missing_gh',
      message: `Install GitHub CLI and sign in with "gh auth login". Temrax looks for it only at ${places}.`,
    });
    assert.equal(asked.join(', '), expectedProbes);
  }

  const { target, row, hostFor } = await setup(t);
  const signedOut: Host = {
    ...hostFor([row]),
    github: () => ({ run: async () => ({ exit: 4, stdout: new Uint8Array() }) }),
  };
  await assert.rejects(deliverProject(signedOut, target), {
    code: 'github_unavailable',
    message: /Run "gh auth login"\.$/u,
  });
});

test('delivery refuses missing and checkout Python before testing or updating', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'python');
  const file = join(world.work, 'python');
  writeFileSync(file, 'untrusted', { mode: 0o700 });
  for (const environment of [
    {},
    { TEMRAX_PYTHON: 'python' },
    { TEMRAX_PYTHON: file },
    { VIRTUAL_ENV: world.work },
  ]) {
    await assert.rejects(
      deliverProject(
        {
          ...hostFor([row]),
          environment: {
            ...world.host.environment,
            TEMRAX_PYTHON: undefined,
            VIRTUAL_ENV: undefined,
            ...environment,
          },
          execution: () => assert.fail('untrusted execution'),
        },
        target,
      ),
      { code: 'missing_python' },
    );
  }
  assert.deepEqual(service.advances(), []);
});

test('an activated Python environment keeps its own interpreter path', async (t) => {
  const { world } = await setup(t, 'python');
  const venv = join(world.world.root, 'external');
  const bin = join(venv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(bin, { recursive: true });
  const program = join(bin, process.platform === 'win32' ? 'python.exe' : 'python');
  writeFileSync(program, 'fixture', { mode: 0o700 });
  const host = { ...world.host, environment: { VIRTUAL_ENV: venv } };
  assert.equal(pythonProgram(host, world.work), program);
  if (process.platform !== 'win32') {
    const link = join(bin, 'linked');
    symlinkSync(program, link);
    assert.throws(
      () => pythonProgram({ ...host, environment: { TEMRAX_PYTHON: link } }, world.work),
      { code: 'missing_python' },
    );
  }
  assert.equal(
    pythonProgram(
      { ...host, environment: { VIRTUAL_ENV: venv, TEMRAX_PYTHON: process.execPath } },
      world.work,
    ),
    process.execPath,
  );
});

test('a linked external PEP 405 Python environment is accepted while checkout-linked ones are refused', async (t) => {
  const { world, service, target, row, hostFor } = await setup(t, 'python');
  const baseDir = join(world.world.root, 'base-python');
  mkdirSync(baseDir, { recursive: true });
  const baseBin = join(baseDir, process.platform === 'win32' ? 'python.exe' : 'python3');
  writeFileSync(baseBin, 'base-interpreter', { mode: 0o700 });
  const venv = join(world.world.root, 'linked-venv');
  const bin = join(venv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(bin, { recursive: true });
  const link = join(bin, process.platform === 'win32' ? 'python.exe' : 'python');
  try {
    symlinkSync(baseBin, link, 'file');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      t.skip('host does not allow creating file symlinks');
      return;
    }
    throw error;
  }
  writeFileSync(join(venv, 'pyvenv.cfg'), `home = ${baseDir}\n`);
  const host = { ...world.host, environment: { VIRTUAL_ENV: venv } };
  assert.equal(pythonProgram(host, world.work), link);

  // An unignored in-checkout .venv symlink pointing to the external base interpreter is refused specifically.
  const localVenv = join(world.work, '.venv');
  const localBin = join(localVenv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(localBin, { recursive: true });
  const localLink = join(localBin, process.platform === 'win32' ? 'python.exe' : 'python');
  symlinkSync(baseBin, localLink, 'file');
  writeFileSync(join(localVenv, 'pyvenv.cfg'), `home = ${baseDir}\n`);
  assert.throws(
    () => pythonProgram({ ...host, environment: { VIRTUAL_ENV: localVenv } }, world.work),
    { code: 'python_env_unignored' },
  );

  // An external venv whose pyvenv.cfg home points into the checkout is refused before execution with zero path disclosure.
  const poisonedVenv = join(world.world.root, 'SECRET-POISONED-VENV-SENTINEL');
  const poisonedBin = join(poisonedVenv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(poisonedBin, { recursive: true });
  const poisonedLink = join(poisonedBin, process.platform === 'win32' ? 'python.exe' : 'python');
  symlinkSync(baseBin, poisonedLink, 'file');
  writeFileSync(join(poisonedVenv, 'pyvenv.cfg'), `home = ${world.work}\n`);
  // P4 command boundaries at deliver: "home inside", "target inside", and "no home" all refuse with
  // missing_python, zero path disclosure, and never start execution.
  const targetInsideVenv = join(world.world.root, 'SECRET-TARGET-INSIDE-VENV');
  const targetInsideBin = join(targetInsideVenv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(targetInsideBin, { recursive: true });
  const inCheckoutTarget = join(world.work, 'planted-python');
  writeFileSync(inCheckoutTarget, 'planted', { mode: 0o700 });
  const targetInsideLink = join(
    targetInsideBin,
    process.platform === 'win32' ? 'python.exe' : 'python',
  );
  symlinkSync(inCheckoutTarget, targetInsideLink, 'file');
  writeFileSync(join(targetInsideVenv, 'pyvenv.cfg'), `home = ${baseDir}\n`);

  const noHomeVenv = join(world.world.root, 'SECRET-NO-HOME-VENV');
  const noHomeBin = join(noHomeVenv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(noHomeBin, { recursive: true });
  const noHomeLink = join(noHomeBin, process.platform === 'win32' ? 'python.exe' : 'python');
  symlinkSync(baseBin, noHomeLink, 'file');
  writeFileSync(join(noHomeVenv, 'pyvenv.cfg'), 'include-system-site-packages = false\n');

  for (const [label, envOverride, sentinel] of [
    [
      'home inside (VIRTUAL_ENV)',
      { VIRTUAL_ENV: poisonedVenv, TEMRAX_PYTHON: undefined },
      'SECRET-POISONED-VENV-SENTINEL',
    ],
    [
      'home inside (TEMRAX_PYTHON)',
      { VIRTUAL_ENV: undefined, TEMRAX_PYTHON: poisonedLink },
      'SECRET-POISONED-VENV-SENTINEL',
    ],
    [
      'target inside (VIRTUAL_ENV)',
      { VIRTUAL_ENV: targetInsideVenv, TEMRAX_PYTHON: undefined },
      'SECRET-TARGET-INSIDE-VENV',
    ],
    [
      'no home (VIRTUAL_ENV)',
      { VIRTUAL_ENV: noHomeVenv, TEMRAX_PYTHON: undefined },
      'SECRET-NO-HOME-VENV',
    ],
  ] as const) {
    await assert.rejects(
      deliverProject(
        {
          ...hostFor([row]),
          environment: { ...world.host.environment, ...envOverride },
          execution: () =>
            assert.fail(
              `deliverProject must not start execution on refused linked venv (${label})`,
            ),
        },
        target,
      ),
      (error: unknown) =>
        error instanceof Error &&
        'code' in error &&
        error.code === 'missing_python' &&
        (process.platform === 'win32' ? /python -m venv/u : /python3 -m venv/u).test(
          error.message,
        ) &&
        !/--python/u.test(error.message) &&
        !/venv --copies|regular interpreter file/iu.test(error.message) &&
        !error.message.includes(sentinel) &&
        !error.message.includes(world.work),
      label,
    );
  }
  assert.deepEqual(service.advances(), []);
});

test('deliver keeps a gate refusal with decision: null intact without throwing in gateCure', async (t) => {
  const { world, service, target, row, remote, hostFor, onRead } = await setup(t, 'pass');
  // Create a conflicting commit on main and advance the remote only when gateVerified reads
  // the pull after verification passes, producing outcome "merge_refused" with decision: null.
  git(world.work, ['switch', '--quiet', '--create', 'conflict-main', world.base]);
  writeFileSync(join(world.work, 'src/a.ts'), 'export const a = 99;\n');
  git(world.work, ['add', 'src/a.ts']);
  git(world.work, ['commit', '--quiet', '--message', 'Conflicting change on main']);
  const conflictBase = git(world.work, ['rev-parse', 'HEAD']).trim();
  git(world.work, ['switch', '--quiet', '-']);
  onRead(() => {
    remote.tip = conflictBase;
    row.base = conflictBase;
  });
  const exit = await deliverProject(hostFor([row]), target);
  assert.equal(exit, EXIT.domainBlocked, world.world.lines.at(-1));
  const answer = world.last();
  assert.equal(answer.outcome, 'merge_refused', JSON.stringify(answer));
  assert.equal(answer.decision, null, JSON.stringify(answer));
  assert.equal(answer.merge?.refused, 'merge_conflict', JSON.stringify(answer));
  assert.equal(answer.hint, undefined, JSON.stringify(answer));
  assert.deepEqual(service.advances(), []);
});
