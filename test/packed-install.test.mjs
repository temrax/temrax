import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
  'slots',
  'verify',
  'router',
  'cli',
];
// Files beside `src` that a package ships.
const extraFiles = {
  'suite-format': ['task-v1.schema.json'],
  schema: [
    'result-v1.schema.json',
    'config-v1.schema.json',
    'config-v2.schema.json',
    'config-v3.schema.json',
    'config-v4.schema.json',
    'observer-event-v1.schema.json',
    'slot-state-v1.schema.json',
    'verify-contract-head-v1.schema.json',
    'verify-step-v1.schema.json',
    'verify-base-plan-v1.schema.json',
    'verify-plan-scaffold-v1.schema.json',
    'verify-plan-approval-v1.schema.json',
    'verify-dispatch-v1.schema.json',
    'verify-step-record-v1.schema.json',
    'verify-green-record-v1.schema.json',
    'verify-marker-v1.schema.json',
    'stack-request-v1.schema.json',
    'stack-response-v1.schema.json',
    'verify-result-v1.schema.json',
    'ci-dispatch-v1.schema.json',
    'ci-shard-result-v1.schema.json',
  ],
  pricing: ['price-catalog.json', 'price-catalog-v1.schema.json'],
  supervisor: ['check-storage.js'],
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
function packWorkspace(stage) {
  for (const folder of folders) {
    const args = ['pack', '--pack-destination', '../../../consumer'];
    execFileSync(windows ? 'cmd.exe' : 'pnpm', windows ? ['/d', '/c', 'pnpm.cmd', ...args] : args, {
      cwd: join(stage, 'packages', folder),
      stdio: 'inherit',
    });
  }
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
      assert.equal(packed.dependencies[name], source.version);
    assert.deepEqual(Object.keys(packed.exports ?? {}), Object.keys(source.exports ?? {}));
    for (const [key, target] of Object.entries(packed.exports ?? {})) {
      if (typeof target === 'string') {
        assert.ok(existsSync(join(installed, target)));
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
      execFileSync(
        windows ? 'cmd.exe' : join(consumer, 'node_modules/.bin/temrax'),
        windows ? ['/d', '/c', 'node_modules\\.bin\\temrax.cmd'] : [],
        { cwd: consumer, env },
      );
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
test('an offline consumer runs the packed CLI and replays through both packed bench dependencies', (t) => {
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-consumer-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const stage = join(scratch, 'workspace');
  const consumer = join(scratch, 'consumer');
  mkdirSync(consumer);
  stagePackages(stage);
  packWorkspace(stage);
  installTarballs(consumer);
  checkConsumerTypes(consumer, verifyInstalledEntries(stage, consumer));
  runReplay(consumer);
});
