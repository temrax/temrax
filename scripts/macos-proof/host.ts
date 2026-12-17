// Test the source adapter in a temporary workspace, independent of the contributor's
// installed packages or helper store. No release package or user setting is changed.
import assert from 'node:assert/strict';
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkJobs } from './jobs.ts';
import { info, probe, system } from './facts.ts';

export async function checkHost(parent: string, keeper: string, helper: string) {
  const dir = join(parent, 'workspace');
  const modules = join(dir, 'node_modules', '@temrax');
  mkdirSync(modules, { recursive: true });
  const packages = fileURLToPath(new URL('../../packages/', import.meta.url));
  for (const name of ['core', 'schema', 'supervisor']) {
    const folder = join(dir, name);
    cpSync(join(packages, name, 'src'), join(folder, 'src'), { recursive: true });
    copyFileSync(join(packages, name, 'package.json'), join(folder, 'package.json'));
    symlinkSync(folder, join(modules, name), 'dir');
  }
  for (const schema of readdirSync(join(packages, 'schema'))) {
    if (schema.endsWith('.schema.json'))
      copyFileSync(join(packages, 'schema', schema), join(dir, 'schema', schema));
  }
  copyFileSync(
    join(packages, 'supervisor/check-storage.js'),
    join(dir, 'supervisor/check-storage.js'),
  );
  const platform = 'keeper-darwin-' + process.arch;
  const pkg = join(modules, platform);
  mkdirSync(join(pkg, 'dist'), { recursive: true });
  copyFileSync(join(packages, platform, 'package.json'), join(pkg, 'package.json'));
  const file = join(pkg, 'dist', 'keeper');
  copyFileSync(keeper, file);
  const previous = process.env.TEMRAX_HELPER_STORE;
  process.env.TEMRAX_HELPER_STORE = join(dir, 'store');
  try {
    const host: typeof import('../../packages/supervisor/src/host.ts') = await import(
      pathToFileURL(join(dir, 'supervisor/src/host.ts')).href
    );
    const result = host.exerciseHelper();
    assert.equal(result.failure, null);
    assert.deepEqual(result.steps, ['provision', 'desktop', 'coalition']);
    const identities = host.identityProbe();
    const boot = String(probe(helper, ['boot'])[0]!.bootSession).toLowerCase();
    const current = { pid: process.pid, created: boot + ':' + info(helper, process.pid).uniqueid };
    assert.deepEqual(identities.current(), current);
    assert.equal(identities.state(current), 'living');
    assert.equal(
      identities.state({
        ...current,
        created: '00000000-0000-0000-0000-000000000001:' + current.created.split(':')[1],
      }),
      'ended',
    );
    assert.equal(
      identities.state({ ...current, created: boot + ':18446744073709551615' }),
      'ended',
    );
    assert.equal(identities.state({ ...current, created: 'bad' }), 'unknown');

    await checkJobs(dir, helper, host);

    // Every refusal is tested against a store with a valid copy already present.
    writeFileSync(file, 'changed');
    assert.equal(host.exerciseHelper().failure?.cause.detail, 'macos-keeper-changed');
    const slot = join(dir, 'refused');
    await assert.rejects(
      host.hostSupervisor.start(slot, {
        executable: process.execPath,
        cwd: dir,
        args: ['--version'],
      }),
      host.HelperFailure,
    );
    assert.equal(host.hostSupervisor.recover(slot), undefined);
    rmSync(file);
    assert.equal(host.exerciseHelper().failure?.cause.detail, 'macos-keeper-missing');
    copyFileSync(keeper, file);
    assert.equal(
      system('/usr/bin/xattr', ['-w', 'com.apple.quarantine', '0081;00000000;proof;', file]).status,
      0,
    );
    assert.equal(host.exerciseHelper().failure?.cause.detail, 'macos-keeper-quarantined');
    assert.match(system('/usr/bin/xattr', [file]).stdout, /com.apple.quarantine/);
    writeFileSync(result.executable!, 'changed');
    assert.equal(identities.state(current), 'unknown');
  } finally {
    if (previous === undefined) delete process.env.TEMRAX_HELPER_STORE;
    else process.env.TEMRAX_HELPER_STORE = previous;
  }
}
