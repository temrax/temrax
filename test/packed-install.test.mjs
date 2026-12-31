import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const folders = [
  'suite-format',
  'vcs-local',
  'bench',
  'schema',
  'core',
  'pricing',
  'telemetry',
  'observer',
  'supervisor',
  'resources',
  'stack-node',
  'runner-node',
  'runner-vitest',
  'runner-playwright',
  'stack-python',
  'runner-pytest',
  'ci-github-actions',
  'vcs-github',
  'slots',
  'verify',
  'router',
  'review',
  'gate',
  'cli',
];
// Files beside `src` that a package ships.
const extraFiles = {
  'suite-format': ['task-v1.schema.json'],
  // Every schema file the schema package exports, as the packed package ships it.
  schema: Object.keys(
    JSON.parse(readFileSync(join(root, 'packages/schema/package.json'), 'utf8')).exports,
  )
    .filter((entry) => entry.endsWith('.schema.json'))
    .map((entry) => entry.slice(2)),
  pricing: ['price-catalog.json', 'price-catalog-v1.schema.json', 'price-catalog-v2.schema.json'],
  supervisor: ['check-storage.js', 'check-storage.py'],
};
const compiler = fileURLToPath(
  new URL('./bin/tsc', import.meta.resolve('typescript/package.json')),
);
function manifest(directory) {
  return JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
}

const env = {
  ...process.env,
  NODE_PATH: '',
  NODE_OPTIONS: '',
  npm_config_registry: 'https://registry.invalid',
};
const windows = process.platform === 'win32';
function stagePackages(stage) {
  for (const file of [
    'package.json',
    'tsconfig.json',
    'pnpm-workspace.yaml',
    'scripts/build-package.ts',
    'LICENSE',
    'NOTICE',
  ]) {
    cpSync(join(root, file), join(stage, file));
  }
  // This offline fixture exercises JavaScript, declarations and replay. No native job runs.
  // The release suite builds both pinned executables and tests the installed supervisor.
  writeFileSync(join(stage, 'scripts/linux-keeper.ts'), 'export function buildLinuxKeepers() {}\n');
  // Only the pinned development tools are shared. Package sources and links belong to staging.
  symlinkSync(join(root, 'node_modules'), join(stage, 'node_modules'), 'junction');
  for (const folder of folders) {
    const original = join(root, 'packages', folder);
    const copy = join(stage, 'packages', folder);
    for (const file of ['package.json', 'src'])
      cpSync(join(original, file), join(copy, file), { recursive: true });
    for (const file of extraFiles[folder] ?? []) cpSync(join(original, file), join(copy, file));
  }
  // Each staged package sees its workspace dependencies as siblings, as in development.
  for (const folder of folders) {
    const copy = join(stage, 'packages', folder);
    const dependencies = Object.keys(manifest(copy).dependencies ?? {});
    if (dependencies.length > 0) mkdirSync(join(copy, 'node_modules/@temrax'), { recursive: true });
    for (const name of dependencies)
      symlinkSync(
        join(stage, 'packages', name.replace('@temrax/', '')),
        join(copy, 'node_modules', name),
        'junction',
      );
  }
}
function stopProcessTree(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    if (windows) {
      spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    // Process already exited.
  }
}
async function packWorkspace(stage) {
  const pending = [...folders];
  const running = new Set();
  let firstError = null;
  const packOne = (folder) =>
    new Promise((resolve, reject) => {
      const args = ['pack', '--pack-destination', '../../../consumer'];
      const child = spawn(
        windows ? 'cmd.exe' : 'pnpm',
        windows ? ['/d', '/c', 'pnpm.cmd', ...args] : args,
        { cwd: join(stage, 'packages', folder), stdio: 'inherit', detached: !windows },
      );
      running.add(child);
      let settled = false;
      const finish = (err) => {
        if (settled) return;
        settled = true;
        running.delete(child);
        if (err) reject(err);
        else resolve();
      };
      child.once('error', (err) =>
        finish(new Error(`Packing package ${folder} failed: ${err.message}`)),
      );
      child.once('close', (code, signal) => {
        if (code === 0 && !signal) finish(null);
        else
          finish(
            new Error(
              `Packing package ${folder} failed (${signal ? `signal ${signal}` : `exit ${code}`})`,
            ),
          );
      });
    });
  const abortRunning = () => {
    for (const child of running) stopProcessTree(child);
  };
  const worker = async () => {
    while (!firstError && pending.length > 0) {
      const folder = pending.shift();
      try {
        await packOne(folder);
      } catch (err) {
        if (!firstError) {
          firstError = err;
          abortRunning();
        }
      }
    }
  };
  const workers = Array.from({ length: Math.min(4, folders.length) }, () => worker());
  await Promise.allSettled(workers);
  if (firstError) throw firstError;
}
function installTarballs(consumer) {
  writeFileSync(join(consumer, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  const tarballs = readdirSync(consumer).filter((file) => file.endsWith('.tgz'));
  const expected = folders.map((folder) => {
    const { name, version } = manifest(join(root, 'packages', folder));
    const filename = name.replace(/^@/, '').replace('/', '-') + '-' + version + '.tgz';
    assert.match(filename, /^[a-z0-9.-]+$/);
    return filename;
  });
  assert.deepEqual(tarballs.sort(), expected.sort());
  const npmArgs = [
    'install',
    '--offline',
    '--ignore-scripts',
    '--no-audit',
    '--no-fund',
    '--cache',
    './empty-cache',
    ...tarballs.map((file) => './' + file),
  ];

  execFileSync(
    windows ? 'cmd.exe' : 'npm',
    windows ? ['/d', '/c', 'npm.cmd', ...npmArgs] : npmArgs,
    { cwd: consumer, env },
  );
}
function verifyInstalledEntries(stage, consumer) {
  const imports = [];
  for (const folder of folders) {
    const source = manifest(join(stage, 'packages', folder));
    const installed = join(consumer, 'node_modules', source.name);
    assert.equal(
      realpathSync(installed),
      join(realpathSync(consumer), 'node_modules', source.name),
    );
    const packed = manifest(installed);
    assert.equal(packed.version, source.version);
    assert.deepEqual(
      readdirSync(installed, { recursive: true }).filter(
        (file) => typeof file === 'string' && /(?<!\.d)\.ts$/.test(file),
      ),
      [],
    );
    for (const name of Object.keys(source.dependencies ?? {}))
      assert.equal(
        packed.dependencies[name],
        manifest(join(stage, 'packages', name.replace('@temrax/', ''))).version,
      );
    assert.deepEqual(Object.keys(packed.exports ?? {}), Object.keys(source.exports ?? {}));
    for (const [key, target] of Object.entries(packed.exports ?? {})) {
      if (typeof target === 'string') {
        assert.ok(existsSync(join(installed, target)), `${source.name} missing ${target}`);
        continue;
      }
      assert.match(target.types, /\.d\.ts$/);
      assert.match(target.default, /\.js$/);
      for (const file of [target.types, target.default])
        assert.ok(existsSync(join(installed, file)), file);
      imports.push(
        'import type * as Entry' + imports.length + " from '" + source.name + key.slice(1) + "';",
      );
    }
    if (folder === 'cli') {
      assert.match(packed.bin.temrax, /\.js$/);
      // A user of its own, so that nothing of this computer is read.
      const home = join(consumer, 'home');
      const project = join(consumer, 'project');
      const own = Object.entries(env).filter(([name]) => !/^TEMRAX_/iu.test(name));
      const user = { ...Object.fromEntries(own), HOME: home, USERPROFILE: home };
      const invoke = (...args) =>
        execFileSync(
          windows ? 'cmd.exe' : join(consumer, 'node_modules/.bin/temrax'),
          windows ? ['/d', '/c', 'node_modules\\.bin\\temrax.cmd', ...args] : args,
          { cwd: consumer, env: user, encoding: 'utf8' },
        );
      invoke();
      assert.equal(invoke('--version'), source.version + '\n');
      // The page needs its styles, scripts, fonts and logos from the package.
      mkdirSync(home);
      mkdirSync(project);
      execFileSync('git', ['init', '--quiet', project], { env: user });
      const { page } = JSON.parse(invoke('ui', '--no-open', '--repository', project));
      assert.match(readFileSync(page, 'utf8'), /^<!doctype html>/u);
    }
  }
  return imports;
}
function checkConsumerTypes(consumer, imports) {
  writeFileSync(join(consumer, 'types.ts'), imports.join('\n'));
  writeFileSync(
    join(consumer, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        strict: true,
        noEmit: true,
        module: 'nodenext',
        types: ['node'],
        typeRoots: [join(root, 'node_modules/@types')],
      },
      files: ['types.ts'],
    }),
  );
  execFileSync(process.execPath, [compiler, '-p', '.'], { cwd: consumer, env });
}
function runReplay(consumer) {
  for (const file of ['task.json', 'assessment.json'])
    cpSync(join(root, 'packages/bench/cases/toy-lantern', file), join(consumer, file));
  const program = `import { replay } from '@temrax/bench';
    import { readFileSync } from 'node:fs';
    process.stdout.write(await replay(process.cwd(), readFileSync('task.json','utf8'),readFileSync('assessment.json','utf8')));`;
  const protocol = execFileSync(process.execPath, ['--input-type=module', '--eval', program], {
    cwd: consumer,
    env,
    encoding: 'utf8',
  });
  assert.equal(JSON.parse(protocol).observed.outcome, 'merged');
}
test('an offline consumer runs the packed CLI and replays through both packed bench dependencies', async (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-consumer-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const stage = join(scratch, 'workspace');
  const consumer = join(scratch, 'consumer');
  mkdirSync(consumer);
  stagePackages(stage);
  await packWorkspace(stage);
  installTarballs(consumer);
  checkConsumerTypes(consumer, verifyInstalledEntries(stage, consumer));
  runReplay(consumer);
});
