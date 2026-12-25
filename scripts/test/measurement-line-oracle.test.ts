// Independent decisions from docs/design/config-v7-work.md and REQ-OBS-019. The same permission
// is needed at each end, so give the collector a prior submission even when today's check says no.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { protectProject } from './support/observation-main.ts';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { SOURCE_OPTIONS } from '../../packages/cli/src/observe.ts';
import { parseOptions } from '../../packages/cli/src/options.ts';
import { subjectDelivery } from '../../packages/observer/src/deliveries.ts';
import { loadConfig } from '../../packages/core/src/config.ts';
import {
  afterResult,
  afterSubmit,
  collect,
  marksFolder,
  type TriggerSeams,
} from '../pinned-review.ts';

// Columns in each triple are host absent, exactly on, and another value. Version 6 rejects
// both values of the new field. A refusal by the reader always disables both actions.
const hosts = [undefined, 'on', 'ON'] as const;
const permissions = [
  // Version, project field, tool with the decision, tool without it.
  [6, undefined, [false, true, false], [false, true, false]],
  [6, false, [false, false, false], [false, false, false]],
  [6, true, [false, false, false], [false, false, false]],
  [7, undefined, [false, false, false], [false, false, false]],
  [7, false, [false, false, false], [false, false, false]],
  [7, true, [true, true, true], [false, false, false]],
] as const;

const configModule = new URL('../../packages/core/src/config.ts', import.meta.url).href;
const observationModule = new URL('../../packages/core/src/observation.ts', import.meta.url).href;
const reader = `export { resolveConfig } from '${configModule}';`;
const decision = `export * from '${observationModule}';`;
const line =
  'Observer: TOY.1 checked · cost unknown (unknown, none, valued 0, gaps none)' +
  ' · review unknown · time unknown, open 0 · coverage complete · report 2030-01-02T03:04:05Z';

function write(file: string, text: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, text);
}

function fixture(t: TestContext, teamSwitch?: string) {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'measurement-line-')));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const root = join(folder, 'store');
  const environment = {
    ['LOCALAPPDATA']: join(folder, 'state'),
    XDG_STATE_HOME: join(folder, 'state'),
    TEMRAX_OBS_OBSERVATION_ROOT: root,
    TEMRAX_OBS_OBSERVATION_MEASUREMENT_LINE: 'on',
    TEMRAX_OBS_TEAM_A_ROOT: root,
    TEMRAX_OBS_TEAM_A_MEASUREMENT_LINE: teamSwitch,
  };
  function tool(name: string, observation: string, config = reader) {
    const path = join(folder, name);
    write(join(path, 'package.json'), '{"type":"module"}');
    write(join(path, 'packages/core/src/config.ts'), config);
    write(join(path, 'packages/core/src/observation.ts'), observation);
    write(
      join(path, 'packages/observer/src/index.ts'),
      `export const measurementLine = () => '${line}';`,
    );
    return path;
  }
  return { folder, root, environment, tool };
}

test('collection passes the package pattern to the current observer and preserves legacy calls', async (t) => {
  const world = fixture(t);
  const repository = mkdtempSync(join(world.folder, 'repo-'));
  write(join(repository, 'temrax.config.json'), '{"schemaVersion":1}');
  protectProject(repository);
  const tool = join(import.meta.dirname, '../..');
  const legacy = world.tool('legacy', 'export {};');
  const log = join(world.folder, 'legacy.log');
  const previous = ['observe', '--repository', repository, '--root', world.root];
  const main = (folder: string) => join(folder, 'packages/cli/src/main.ts');
  write(
    main(legacy),
    `
    import { appendFileSync } from 'node:fs';
    const args = process.argv.slice(2);
    appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + '\\n');
    if (JSON.stringify(args) !== ${JSON.stringify(JSON.stringify(previous))}) process.exit(1);
    console.log('{}');
  `,
  );
  for (const folder of [legacy, tool]) {
    const calls: string[][] = [];
    const result = await collect(['--repository', repository, '--tool', folder], {
      verifiedTool: () => true,
      environment: world.environment,
      run(command, args, options) {
        calls.push([...args]);
        if (folder === tool && args[1] === 'observe') return { status: 0, stdout: '{}' };
        const child = spawnSync(command, args, options);
        assert.equal(child.status, 0, child.stderr);
        return child;
      },
    });
    assert.equal(result, 0);
    if (folder === legacy) {
      assert.deepEqual(calls, [[main(legacy), ...previous]]);
      assert.equal(readFileSync(log, 'utf8'), JSON.stringify(previous) + '\n');
      continue;
    }
    const pattern = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
    assert.deepEqual(calls, [[main(tool), ...previous, '--delivery-pattern', pattern]]);
    const parsed = parseOptions(calls[0]!.slice(2), SOURCE_OPTIONS);
    assert.equal(
      subjectDelivery(
        'V1.82 Keep the delivery tools compatible with configuration version 10 (#1)',
        parsed.value('--delivery-pattern')!,
      ),
      'V1.82',
    );
    assert.equal(
      subjectDelivery(
        'CI-29 Exercise the missing cache target on the minimum Node version (#622)',
        parsed.value('--delivery-pattern')!,
      ),
      'CI-29',
    );
  }
});

test('collection uses package names only when the verified tool accepts a pattern', async (t) => {
  const world = fixture(t);
  const repository = mkdtempSync(join(world.folder, 'repo-'));
  write(join(repository, 'temrax.config.json'), '{"schemaVersion":1}');
  protectProject(repository);
  const { '--delivery-pattern': patternOption, ...withoutPattern } = SOURCE_OPTIONS;
  assert.equal(patternOption, 'value');
  for (const [name, exported, options, accepts] of [
    ['old', 'OBSERVE_OPTIONS', {}, false],
    ['flag', 'OBSERVE_OPTIONS', { '--delivery-pattern': 'flag' }, false],
    ['current', 'OBSERVE_OPTIONS', { '--delivery-pattern': 'value' }, true],
    ['source', 'SOURCE_OPTIONS', SOURCE_OPTIONS, true],
    ['source-without-pattern', 'SOURCE_OPTIONS', withoutPattern, false],
    ['source-inherited', 'SOURCE_OPTIONS', withoutPattern, false],
    ['source-flag', 'SOURCE_OPTIONS', { ...withoutPattern, '--delivery-pattern': 'flag' }, false],
  ] as const) {
    const tool = world.tool(name, 'export {};');
    // The parser reads only own entries. An inherited option cannot be passed either.
    const table =
      name === 'source-inherited'
        ? `Object.assign(Object.create({ '--delivery-pattern': 'value' }), ${JSON.stringify(options)})`
        : JSON.stringify(options);
    write(join(tool, 'packages/cli/src/observe.ts'), `export const ${exported} = ${table};`);
    const calls: string[][] = [];
    const exit = await collect(['--repository', repository, '--tool', tool], {
      verifiedTool: () => true,
      environment: world.environment,
      run(command, args) {
        assert.equal(command, process.execPath);
        calls.push([...args]);
        return { status: 0, stdout: '{}' };
      },
    });
    assert.equal(exit, 0);
    const pattern = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
    assert.deepEqual(calls, [
      [
        join(tool, 'packages/cli/src/main.ts'),
        'observe',
        '--repository',
        repository,
        '--root',
        world.root,
        ...(accepts ? ['--delivery-pattern', pattern] : []),
      ],
    ]);
  }
});

test('a refused pin stops collection before the observer module is loaded', async (t) => {
  const world = fixture(t);
  const repository = mkdtempSync(join(world.folder, 'repo-'));
  write(join(repository, 'temrax.config.json'), '{"schemaVersion":1}');
  protectProject(repository);
  const tool = world.tool('refused', decision);
  const marker = join(world.folder, 'loaded');
  write(
    join(tool, 'packages/cli/src/observe.ts'),
    `import { writeFileSync } from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, 'loaded');`,
  );
  let checked = false;
  const exit = await collect(['--repository', repository, '--tool', tool], {
    environment: world.environment,
    verifiedTool() {
      checked = true;
      return false;
    },
    run: () => assert.fail('no command may run after a refused pin'),
  });
  assert.equal(exit, 0);
  assert.ok(checked);
  assert.ok(!existsSync(marker));
});

for (const accepts of [true, false]) {
  test(`collection posts each package line to its own pull request (pattern option: ${accepts})`, async (t) => {
    const world = fixture(t);
    const repository = mkdtempSync(join(world.folder, 'repo-'));
    write(join(repository, 'temrax.config.json'), '{"schemaVersion":1}');
    protectProject(repository);
    const tool = world.tool('observer', decision);
    if (accepts)
      write(
        join(tool, 'packages/cli/src/observe.ts'),
        "export const SOURCE_OPTIONS = { '--delivery-pattern': 'value' };",
      );
    write(
      join(tool, 'packages/observer/src/index.ts'),
      'export const measurementLine = (report, id) => report[id] ?? null;',
    );
    const reportJson = '.temrax/observation/operational/reports/20300102T030405123Z.json';
    const first = line.replace('TOY.1', 'V1.82');
    const second = line.replace('TOY.1', 'CI-29');
    write(join(world.root, reportJson), JSON.stringify({ 'CI-29': second, 'V1.82': first }));
    const marks = marksFolder(repository, world.root, world.environment)!;
    for (const number of [12, 31]) write(join(marks, number + '.submitted'), 'submitted\n');
    const posts: string[][] = [];
    const exit = await collect(['--repository', repository, '--tool', tool], {
      environment: world.environment,
      verifiedTool: () => true,
      run(command, args) {
        if (args[1] === 'observe') {
          assert.equal(args.includes('--delivery-pattern'), accepts);
          return { status: 0, stdout: JSON.stringify({ reportJson }) };
        }
        if (command === 'git')
          return {
            status: 0,
            stdout:
              '2030-01-02T00:00:00Z\tV1.82 First (#12)\n2030-01-01T00:00:00Z\tCI-29 Second (#31)\n',
          };
        if (command === 'gh') return { status: 0, stdout: '{"comments":[]}' };
        assert.equal(args[0], join(tool, 'scripts', 'checked-gh.ts'));
        posts.push([args[3]!, readFileSync(args[5]!, 'utf8').split('\n')[1]!]);
        return { status: 0, stdout: '' };
      },
    });
    assert.equal(exit, 0);
    assert.deepEqual(posts, [
      ['12', first],
      ['31', second],
    ]);
  });
}

function check(world: ReturnType<typeof fixture>, tool: string, project: string, enabled: boolean) {
  const repository = mkdtempSync(join(world.folder, 'repo-'));
  write(join(repository, 'temrax.config.json'), project);
  protectProject(repository);
  const namespace = JSON.parse(project).observation?.namespace ?? 'observation';
  return checkFile(world, tool, repository, enabled ? 'on' : 'off', namespace);
}

async function checkFile(
  { root, environment }: ReturnType<typeof fixture>,
  tool: string,
  repository: string,
  expected: 'on' | 'off' | 'no root',
  namespace = 'observation',
) {
  const enabled = expected === 'on';
  const reportJson = `.temrax/${namespace}/operational/reports/20300102T030405123Z.json`;
  write(join(root, reportJson), '{}');
  const marks = marksFolder(repository, root, environment)!;
  for (const name of ['11.submitted', '12.mark'])
    if (existsSync(join(marks, name))) unlinkSync(join(marks, name));
  const input = { repository, tool, pullRequest: 11, enqueued: true };
  let starts = 0;
  const trigger: TriggerSeams = {
    verifiedTool: () => true,
    environment,
    start() {
      starts++;
    },
    warn() {},
  };
  assert.equal(afterResult(3, input, trigger), 3);
  assert.equal(afterSubmit(2, input, trigger), 2);
  assert.ok(!existsSync(join(marks, '11.submitted')));
  assert.equal(afterSubmit(0, input, trigger), 0);
  assert.equal(starts, expected === 'no root' ? 0 : 3, 'the root still decides collection');
  assert.equal(existsSync(join(marks, '11.submitted')), enabled, 'submission mark');

  // A different pull request landed. Its submission is independent of the mark just tested.
  write(join(marks, '12.submitted'), 'submitted\n');
  const canary = join(repository, 'unexpected');
  const recorded = join(tool, 'posted');
  if (existsSync(recorded)) unlinkSync(recorded);
  write(
    join(repository, 'scripts/checked-gh.ts'),
    "import {writeFileSync} from 'node:fs'; writeFileSync(" + JSON.stringify(canary) + ",'wrong')",
  );
  write(
    join(tool, 'scripts/checked-gh.ts'),
    "import {writeFileSync} from 'node:fs'; writeFileSync(" +
      JSON.stringify(recorded) +
      ',JSON.stringify(process.argv.slice(2)))',
  );
  const calls: string[] = [];
  const exit = await collect(['--repository', repository, '--tool', tool], {
    verifiedTool: () => true,
    environment,
    run(command, args) {
      if (args[1] === 'observe') {
        calls.push('observe');
        return { status: 0, stdout: JSON.stringify({ reportJson }) };
      }
      if (command === 'git') {
        calls.push('log');
        return { status: 0, stdout: '2030-01-02T00:00:00Z\tTOY.1 Example (#' + '12)\n' };
      }
      if (command === 'gh') {
        calls.push('comments');
        return { status: 0, stdout: '{"comments":[]}' };
      }
      assert.equal(args[0], join(tool, 'scripts', 'checked-gh.ts'));
      assert.deepEqual(args.slice(1, 5), ['pr', 'comment', '12', '--body-file']);
      assert.equal(readFileSync(args[5]!, 'utf8').split('\n')[1], line);
      const post = spawnSync(command, args, {
        cwd: repository,
        windowsHide: true,
        encoding: 'utf8',
      });
      assert.equal(post.status, 0, post.stderr);
      assert.deepEqual(JSON.parse(readFileSync(recorded, 'utf8')), args.slice(1));
      calls.push('post');
      return { status: 0, stdout: '' };
    },
  });
  assert.equal(exit, 0);
  assert.ok(!existsSync(canary));
  assert.equal(existsSync(recorded), enabled);
  const collection = expected === 'no root' ? [] : ['observe'];
  assert.deepEqual(calls, enabled ? [...collection, 'log', 'comments', 'post'] : collection);
  assert.equal(existsSync(join(marks, '12.mark')), enabled, 'landing mark');
}

for (const [schemaVersion, measurementLine, current, legacy] of permissions) {
  for (const [name, expected] of [
    ['current', current],
    ['legacy', legacy],
  ] as const) {
    for (const [column, host] of hosts.entries()) {
      const row = `v${schemaVersion}, field ${measurementLine ?? 'absent'}, host ${host ?? 'absent'}, ${name}`;
      test(`line oracle: ${row}, with and without an extra field`, async (t) => {
        const world = fixture(t, host);
        // Both tools can read v7 here, isolating the missing decision from a reader refusal.
        const pin = world.tool(name, name === 'current' ? decision : 'export {};');
        const project = { schemaVersion, observation: { namespace: 'team-a', measurementLine } };
        await check(world, pin, JSON.stringify(project), expected[column]!);
        // The namespace is still readable, but the closed schema refuses the extra field.
        await check(world, pin, JSON.stringify({ ...project, extra: true }), false);
        // Two independent reasons for off occur in these rows:
        // - v6, field false or true, host absent or ON, either tool
        // - v7, field absent or false, any host, legacy tool
        // - any already disabled row with the extra field that the reader rejects.
        // Keep the tool and environment fixed and change only the project document.
        // Version 1 uses the default namespace already enabled on this host.
        if (!expected[column]) await check(world, pin, '{"schemaVersion":1}', true);
      });
    }
  }
}

// Each file case has the same tool, environment and permitted document as its regular-file twin.
// A linked entry in the protected tree never supplies a configuration.
const optedInProject = JSON.stringify({
  schemaVersion: 7,
  observation: { measurementLine: true },
  security: { exclude: ['example'] },
});

for (const [name, project, observation] of [
  ['v6 host opt-in', '{"schemaVersion":6}', 'export {};'],
  ['v7 project opt-in', optedInProject, decision],
] as const) {
  test(`line oracle: a linked file cannot grant the ${name}`, async (t) => {
    const world = fixture(t);
    const pin = world.tool('tool', observation);
    const repository = mkdtempSync(join(world.folder, 'repo-'));
    const file = join(repository, 'temrax.config.json');
    const target = join(world.folder, 'target');
    write(target, project);
    try {
      symlinkSync(target, file, 'file');
    } catch (error) {
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM')
        return t.skip('file symlink privilege unavailable');
      throw error;
    }
    protectProject(repository);
    await checkFile(world, pin, repository, 'no root');
    unlinkSync(file);
    renameSync(target, file);
    protectProject(repository);
    await checkFile(world, pin, repository, 'on');
  });
}

for (const [name, expected] of [
  ['linked parent', 'on'],
  ['directory', 'no root'],
  ['missing file', 'no root'],
  ['unreadable file', 'no root'],
  ['invalid UTF-8', 'no root'],
  ['foreign JSON document', 'off'],
  ['leading byte order mark', 'no root'],
] as const) {
  test(`line oracle: ${name} follows the protected entry and a valid blob enables both`, async (t) => {
    const world = fixture(t);
    const pin = world.tool('current', decision);
    const repository = join(world.folder, 'repository');
    const file = join(repository, 'temrax.config.json');
    const target = join(world.folder, 'target');
    mkdirSync(repository);
    switch (name) {
      case 'linked parent':
        write(file, optedInProject);
        protectProject(repository);
        symlinkSync(repository, target, 'junction');
        await checkFile(world, pin, target, expected);
        await checkFile(world, pin, repository, 'on');
        return;
      case 'directory':
        write(join(file, 'entry'), 'child');
        break;
      case 'missing file':
        break;
      case 'unreadable file':
        if (process.platform === 'win32' || process.getuid?.() === 0)
          return t.skip('mode bits cannot deny this process a read');
        write(file, optedInProject);
        chmodSync(file, 0);
        assert.throws(() => readFileSync(file), { code: 'EACCES' });
        break;
      case 'invalid UTF-8': {
        // A permissive decoder would substitute a character in an otherwise valid string.
        const bytes = Buffer.from(optedInProject);
        bytes[bytes.indexOf('example')] = 0xff;
        writeFileSync(file, bytes);
        break;
      }
      case 'foreign JSON document':
        write(file, '{"kind":"report","observation":{"measurementLine":true}}');
        break;
      case 'leading byte order mark':
        write(file, '\ufeff' + optedInProject);
        await assert.rejects(
          loadConfig({ source: { kind: 'installation', directory: repository } }),
          { code: 'invalid_json' },
        );
        break;
    }
    if (name !== 'unreadable file') protectProject(repository, name !== 'missing file');
    await checkFile(world, pin, repository, expected);
    await check(world, pin, optedInProject, true);
  });
}

test('working changes to the namespace and permission cannot redirect measurement posts', async (t) => {
  const world = fixture(t, 'off');
  const tool = world.tool('current', decision);
  const repo = mkdtempSync(join(world.folder, 'project-'));
  const file = join(repo, 'temrax.config.json');
  write(file, optedInProject);
  await checkFile(world, tool, repo, 'no root');
  for (const [enabled, local] of [
    [false, true],
    [true, false],
  ] as const) {
    write(file, JSON.stringify({ schemaVersion: 7, observation: { measurementLine: enabled } }));
    protectProject(repo);
    write(file, JSON.stringify({ schemaVersion: 7, observation: { measurementLine: local } }));
    await checkFile(world, tool, repo, enabled ? 'on' : 'off');
  }
  const team = JSON.stringify({ schemaVersion: 6, observation: { namespace: 'team-a' } });
  const other = JSON.stringify({ schemaVersion: 6 });
  write(file, team);
  protectProject(repo);
  write(file, other);
  await checkFile(world, tool, repo, 'off', 'team-a');
  protectProject(repo);
  write(file, team);
  await checkFile(world, tool, repo, 'on');
});

test('a throwing tool reader or decision disables marking and posting even with both switches on', async (t) => {
  const world = fixture(t, 'on');
  const project = JSON.stringify({
    schemaVersion: 7,
    observation: { namespace: 'team-a', measurementLine: true },
  });
  const brokenReader = 'export function resolveConfig() { throw new Error("read"); }';
  const brokenDecision =
    'export function measurementLineEnabled() { throw new Error("decision"); }';
  await check(world, world.tool('working', decision), project, true);
  await check(world, world.tool('refused', decision, brokenReader), project, false);
  await check(world, world.tool('broken', brokenDecision), project, false);
});

test('this repository uses the host opt-in at version 6 and the project choice after migration', async (t) => {
  const world = fixture(t);
  const project = readFileSync(new URL('../../temrax.config.json', import.meta.url), 'utf8');
  const { schemaVersion, observation } = JSON.parse(project);
  assert.ok(schemaVersion >= 6);
  const current = world.tool('current', decision);
  const legacy = world.tool('legacy', 'export {};');
  const optedIn = observation.measurementLine === true;
  await check(world, current, project, schemaVersion < 7 || optedIn);
  await check(world, legacy, project, schemaVersion < 7);
  world.environment.TEMRAX_OBS_OBSERVATION_MEASUREMENT_LINE = 'off';
  await check(world, current, project, schemaVersion >= 7 && optedIn);
  await check(world, legacy, project, false);
});
