import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { cures } from '../src/cures.ts';
import { deliverProject, githubProgram, pythonProgram } from '../src/deliver.ts';
import type { Host } from '../src/host.ts';
import { type CliRefusal, EXIT } from '../src/outcome.ts';
import { accountHome } from './support/account-home.ts';
import { setup } from './support/delivery.ts';
import { git } from './support/gate-world.ts';
import { landingAnswer } from '../../vcs-github/test/support/world.ts';
import { gitPath } from './support/world.ts';

test('a base without a setup is sent to init and not to another fetch', async (t) => {
  const { world, target, row, hostFor } = await setup(t);
  git(world.work, ['switch', '--quiet', '--create', 'bare', world.base]);
  git(world.work, ['rm', '--quiet', 'temrax.config.json']);
  git(world.work, ['commit', '--quiet', '--message', 'Before the setup']);
  const base = git(world.work, ['rev-parse', 'HEAD']).trim();
  git(world.work, ['switch', '--quiet', '-']);
  const stop = (at: string, message: RegExp | string) =>
    assert.rejects(deliverProject(hostFor([{ ...row, base: at }]), target), {
      code: 'base_changed',
      message,
    });
  /** The sentence of a verification against the same base. */
  const told = async (at: string, message: RegExp): Promise<string> => {
    const place = ['--repository', world.work, '--base', at, '--git', gitPath()];
    assert.equal(await run(['verify', 'run', ...place], world.host), EXIT.refused);
    assert.match(world.last().message, message);
    return world.last().message;
  };
  await stop(base, await told(base, /has no temrax\.config\.json\. Run temrax init, /u));
  // One that cannot be used is corrected there. One that is not here yet is fetched.
  git(world.work, ['switch', '--quiet', 'bare']);
  writeFileSync(join(world.work, 'temrax.config.json'), '{"schemaVersion":7,"unknown":1}');
  git(world.work, ['add', 'temrax.config.json']);
  git(world.work, ['commit', '--quiet', '--message', 'Not a setup']);
  const unusable = git(world.work, ['rev-parse', 'HEAD']).trim();
  git(world.work, ['switch', '--quiet', '-']);
  const cannot = /cannot use the temrax\.config\.json of the base commit \([a-z_]+\)/u;
  await stop(unusable, await told(unusable, cannot));
  await stop('a'.repeat(40), /^Fetch the current base/u);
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

test('a protected main without a merge queue is named before the tests, with what to do', async (t) => {
  const [{ world, service, target, row, hostFor }, twin] = [await setup(t), await setup(t)];
  const snake = await setup(t, 'python');
  const open = '"branchProtectionRule":null';
  const closed = '"branchProtectionRule":{"id":"rule"}';
  /** GitHub with a main that is protected at the first look or right before the landing. */
  const github = (first: string, landing: string, at = { hostFor, row }): Host => {
    const host = at.hostFor([at.row]);
    const runner = host.github!(target.gh);
    const main = landingAnswer(at.row.base, at.row.head).data.repository.defaultBranchRef;
    const repository = { viewerPermission: 'ADMIN', mergeQueue: null, defaultBranchRef: main };
    const look = JSON.stringify({ data: { repository } });
    return {
      ...host,
      github: () => ({
        async run(...call) {
          if (call[0].some((word) => word.includes('viewerPermission')))
            return { exit: 0, stdout: Buffer.from(look.replace(open, first)) };
          const { exit, stdout } = await runner.run(...call);
          return {
            exit,
            stdout: Buffer.from(Buffer.from(stdout).toString().replace(open, landing)),
          };
        },
      }),
    };
  };
  // Main has moved since the branch began.
  row.base = world.commitOn(row.base, { 'docs/other.md': 'Independent note.\n' }, 'Independent');
  git(world.work, ['checkout', '--quiet', row.branch]);
  const early = { ...github(closed, open), execution: () => assert.fail('started a test') };
  let message = '';
  await assert.rejects(deliverProject(early, target), (error: CliRefusal) => {
    message = error.message;
    return error.code === 'queue_required';
  });
  assert.ok(message.startsWith(cures.queueRequired), message);
  // The command it gives does what it says.
  const [, repository, base] =
    /temrax verify run --repository "(.+)" --base ([0-9a-f]{40})$/u.exec(message) ?? [];
  assert.equal(base, world.base);
  const verify = ['verify', 'run', '--repository', repository!, '--base', base!];
  assert.equal(await run(verify, world.host), EXIT.passed);
  assert.equal(world.last().outcome, 'passed');
  row.base = world.base;

  // A Python project is verified with the interpreter that the delivery would take.
  const environment = { ...world.host.environment, TEMRAX_PYTHON: process.execPath };
  await assert.rejects(
    deliverProject({ ...github(closed, open, snake), environment }, snake.target),
    ({ code, message }: CliRefusal) =>
      code === 'queue_required' && message.endsWith(` --python "${process.execPath}"`),
  );

  // Protected only while the tests ran: the landing asks again and says the same.
  assert.equal(await deliverProject(github(open, closed), target), EXIT.jobBlocked);
  const late = world.last();
  assert.deepEqual([late.merge.refused, late.hint], ['queue_required', cures.queueRequired]);
  assert.deepEqual(service.advances(), []);
  // An open main is delivered as before.
  assert.equal(await deliverProject(github(open, open, twin), twin.target), EXIT.passed);
  assert.equal(twin.service.advances().length, 1);
});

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
  for (const [platform, places] of [
    ['linux', '/usr/bin/gh, /opt/homebrew/bin/gh, /usr/local/bin/gh, /snap/bin/gh'],
    ['win32', 'C:\\Program Files\\GitHub CLI\\gh.exe'],
  ] as const) {
    asked.length = 0;
    assert.throws(() => githubProgram({ platform }, at({})), {
      code: 'missing_gh',
      message: `Install GitHub CLI and sign in with "gh auth login". Temrax looks for it only at ${places}.`,
    });
    assert.equal(asked.join(', '), places);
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

  // An in-checkout .venv symlink pointing to the same external base interpreter is refused.
  const localVenv = join(world.work, '.venv');
  const localBin = join(localVenv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(localBin, { recursive: true });
  const localLink = join(localBin, process.platform === 'win32' ? 'python.exe' : 'python');
  symlinkSync(baseBin, localLink, 'file');
  writeFileSync(join(localVenv, 'pyvenv.cfg'), `home = ${baseDir}\n`);
  assert.throws(
    () => pythonProgram({ ...host, environment: { VIRTUAL_ENV: localVenv } }, world.work),
    { code: 'missing_python' },
  );

  // An external venv whose pyvenv.cfg home points into the checkout is refused before execution with zero path disclosure.
  const poisonedVenv = join(world.world.root, 'SECRET-POISONED-VENV-SENTINEL');
  const poisonedBin = join(poisonedVenv, process.platform === 'win32' ? 'Scripts' : 'bin');
  mkdirSync(poisonedBin, { recursive: true });
  const poisonedLink = join(poisonedBin, process.platform === 'win32' ? 'python.exe' : 'python');
  symlinkSync(baseBin, poisonedLink, 'file');
  writeFileSync(join(poisonedVenv, 'pyvenv.cfg'), `home = ${world.work}\n`);
  for (const envOverride of [
    { VIRTUAL_ENV: poisonedVenv, TEMRAX_PYTHON: undefined },
    { VIRTUAL_ENV: undefined, TEMRAX_PYTHON: poisonedLink },
  ]) {
    await assert.rejects(
      deliverProject(
        {
          ...hostFor([row]),
          environment: { ...world.host.environment, ...envOverride },
          execution: () =>
            assert.fail('deliverProject must not start execution on refused linked venv'),
        },
        target,
      ),
      (error: unknown) =>
        error instanceof Error &&
        'code' in error &&
        error.code === 'missing_python' &&
        /python3 -m venv/u.test(error.message) &&
        !/venv --copies|regular interpreter file/iu.test(error.message) &&
        !error.message.includes('SECRET-POISONED-VENV-SENTINEL') &&
        !error.message.includes(poisonedVenv) &&
        !error.message.includes(world.work),
    );
  }
  assert.deepEqual(service.advances(), []);
});
