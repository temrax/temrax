import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseConfig } from '@temrax/schema/config';
import { ConfigRefusal, loadConfig, resolveConfig, type ConfigSource } from '@temrax/core/config';
import oracle from './fixtures/config-oracle.json' with { type: 'json' };

const example = await readFile(
  new URL('../../schema/test/fixtures/config-v1/router.json', import.meta.url),
  'utf8',
);
const json = JSON.stringify;
const gitExecutable = execFileSync(
  process.platform === 'win32' ? 'where.exe' : 'which',
  [process.platform === 'win32' ? 'git.exe' : 'git'],
  { encoding: 'utf8', cwd: tmpdir() },
)
  .trim()
  .split(/\r?\n/)[0]!;
function isRefusal(code: string, layer?: string): (error: unknown) => boolean {
  return (error) =>
    error instanceof ConfigRefusal &&
    error.code === code &&
    (layer === undefined || error.layer === layer);
}

for (const [index, row] of oracle.precedence.entries()) {
  test('independent precedence oracle row ' + index, () => {
    const effective = resolveConfig({
      project: row.project === null ? undefined : json(row.project),
      override: row.override === null ? undefined : json(row.override),
    });
    assert.equal(effective.router.route, row.route);
    assert.equal(effective.router.maxBudgetUsd, row.budget);
    assert.equal(effective.router.timeoutMs, 60000);
    assert.equal(effective.router.effectLevel, 'observing');
  });
}
for (const [index, row] of oracle.boundary.entries()) {
  test('independent boundary oracle row ' + index, () => {
    if (row.expect === 'accept') assert.doesNotThrow(() => parseConfig(row.text));
    else assert.throws(() => parseConfig(row.text), isRefusal(row.expect));
  });
}

test('arrays replace completely while omitted object fields inherit', () => {
  const override = json({ schemaVersion: 1, router: { assignments: [], timeoutMs: 500 } });
  const result = resolveConfig({ project: example, override });
  assert.deepEqual(result.router.assignments, []);
  assert.equal(result.router.timeoutMs, 500);
  assert.equal(result.router.maxBudgetUsd, 2.5);
  assert.deepEqual(result.security.readProfile.allowedTools, ['read', 'search']);
  assert.throws(
    () => resolveConfig({ project: example, override: json({ schemaVersion: 1, router: null }) }),
    isRefusal('invalid_document', 'override'),
  );
});

test('an invalid lower layer cannot be hidden by a valid run override', () => {
  assert.throws(
    () =>
      resolveConfig({
        project: '{"schemaVersion":1,"router":{"timeoutMs":0}}',
        override: '{"schemaVersion":1,"router":{"timeoutMs":10}}',
      }),
    isRefusal('invalid_document', 'project'),
  );
  assert.throws(
    () => resolveConfig({ project: '{"schemaVersion":2}', override: '{"schemaVersion":1}' }),
    isRefusal('unsupported_version', 'project'),
  );
});

test('run overrides cannot change protected settings or introduce unsupported layers', () => {
  for (const layer of [
    { schemaVersion: 1, security: { exclude: [] } },
    { schemaVersion: 1, credentials: { names: [] } },
    { schemaVersion: 1, models: [] },
    { schemaVersion: 1, delivery: { stages: [] } },
    { schemaVersion: 1, router: { effectLevel: 'required' } },
  ])
    assert.throws(
      () => resolveConfig({ override: json(layer) }),
      isRefusal('protected_override', 'override'),
    );
  assert.throws(
    () => resolveConfig({ projectOverlay: '{}' } as never),
    isRefusal('invalid_document'),
  );
  assert.throws(
    () => resolveConfig({ procedurePackage: '{}' } as never),
    isRefusal('invalid_document'),
  );
});

test('merged assignments and credentials must resolve to matching profiles and providers', () => {
  assert.equal(resolveConfig({ project: example }).router.assignments[0]?.role, 'reviewer');
  assert.throws(
    () =>
      resolveConfig({
        override: json({
          schemaVersion: 1,
          router: { assignments: [{ role: 'reviewer', profiles: ['missing'] }] },
        }),
      }),
    isRefusal('invalid_reference', 'effective'),
  );
  const layer = JSON.parse(example);
  layer.credentials.names[0].provider = 'other';
  assert.throws(
    () => resolveConfig({ project: json(layer) }),
    isRefusal('invalid_reference', 'effective'),
  );
});

test('effective secret patterns also inspect per-run values', () => {
  const layer = JSON.parse(example);
  layer.security.secretPatterns = ['toy-secret-role'];
  assert.throws(
    () =>
      resolveConfig({
        project: json(layer),
        override: json({
          schemaVersion: 1,
          router: { assignments: [{ role: 'toy-secret-role', profiles: ['toy-review'] }] },
        }),
      }),
    isRefusal('secret_value'),
  );
});

test('a candidate source is refused before the reader seam can observe it', async () => {
  let reads = 0;
  const reader = {
    read: async () => {
      reads++;
      return example;
    },
  };
  await assert.rejects(
    loadConfig({ source: { kind: 'candidate', directory: '/toy' } as never }, reader),
    isRefusal('unsupported_source'),
  );
  await assert.rejects(
    loadConfig({ source: { kind: 'installation', directory: 'relative' } }, reader),
    isRefusal('unsupported_source'),
  );
  assert.equal(reads, 0);
});

test('the installation read has no cwd fallback and reports missing and malformed sources without content', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'temrax-config-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const source: ConfigSource = { kind: 'installation', directory: root };
  await assert.rejects(loadConfig({ source }), isRefusal('source_unavailable', 'project'));
  await writeFile(join(root, 'temrax.config.json'), example);
  assert.equal((await loadConfig({ source })).router.maxBudgetUsd, 2.5);
  await writeFile(join(root, 'temrax.config.json'), Buffer.from([0xff, 0xfe, 0x00]));
  await assert.rejects(loadConfig({ source }), isRefusal('invalid_document', 'project'));
  await writeFile(join(root, 'temrax.config.json'), '\ufeff' + example);
  await assert.rejects(loadConfig({ source }), isRefusal('invalid_json', 'project'));
});

test('claim 8 trusted-base counter-test: candidate contents, cwd and replacement refs cannot alter the selected blob', async (context) => {
  const root = await mkdtemp(join(tmpdir(), 'temrax-config-git-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const repository = join(root, 'repository');
  await mkdir(repository);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repository, ...args], {
      encoding: 'utf8',
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'Toy Author',
        GIT_AUTHOR_EMAIL: 'toy@example.invalid',
        GIT_COMMITTER_NAME: 'Toy Author',
        GIT_COMMITTER_EMAIL: 'toy@example.invalid',
      },
    }).trim();
  git('init', '--quiet');
  await writeFile(
    join(repository, 'temrax.config.json'),
    '{"schemaVersion":1,"router":{"maxBudgetUsd":7,"effectLevel":"required"}}',
  );
  git('add', 'temrax.config.json');
  git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy trusted configuration');
  const base = git('rev-parse', 'HEAD');
  await writeFile(
    join(repository, 'temrax.config.json'),
    '{"schemaVersion":1,"router":{"maxBudgetUsd":999,"effectLevel":"observing"}}',
  );
  git('add', 'temrax.config.json');
  git('-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Toy candidate configuration');
  const candidate = git('rev-parse', 'HEAD');
  git('replace', base, candidate);
  await writeFile(join(repository, 'temrax.config.json'), 'untrusted working tree content');
  const config = await loadConfig({
    source: { kind: 'base', repository, gitExecutable, commit: base },
  });
  assert.equal(config.router.maxBudgetUsd, 7);
  assert.equal(config.router.effectLevel, 'required');
  await assert.rejects(
    loadConfig({ source: { kind: 'base', repository, gitExecutable, commit: 'HEAD' } }),
    isRefusal('unsupported_source'),
  );
  const blob = git('--no-replace-objects', 'rev-parse', base + ':temrax.config.json');
  await assert.rejects(
    loadConfig({ source: { kind: 'base', repository, gitExecutable, commit: blob } }),
    isRefusal('unsupported_source'),
  );
});
