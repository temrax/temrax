// Independent decisions from docs/design/config-v7-work.md and REQ-OBS-019. The same permission
// is needed at each end, so give the collector a prior submission even when today's check says no.
import assert from 'node:assert/strict';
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

function check(world: ReturnType<typeof fixture>, tool: string, project: string, enabled: boolean) {
  const repository = mkdtempSync(join(world.folder, 'repo-'));
  write(join(repository, 'temrax.config.json'), project);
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
  const input = { repository, tool, pullRequest: 11, enqueued: true };
  let starts = 0;
  const trigger: TriggerSeams = {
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
  const calls: string[] = [];
  const exit = await collect(['--repository', repository, '--tool', tool], {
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
      assert.deepEqual(args.slice(1, 5), ['pr', 'comment', '12', '--body-file']);
      assert.equal(readFileSync(args[5]!, 'utf8').split('\n')[1], line);
      calls.push('post');
      return { status: 0, stdout: '' };
    },
  });
  assert.equal(exit, 0);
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
// The namespace reader still finds a root through a link. Neither line decision may follow it.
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
    await checkFile(world, pin, repository, 'off');
    unlinkSync(file);
    renameSync(target, file);
    await checkFile(world, pin, repository, 'on');
  });
}

for (const [name, expected] of [
  ['linked parent', 'off'],
  ['directory', 'no root'],
  ['missing file', 'no root'],
  ['unreadable file', 'no root'],
  ['invalid UTF-8', 'off'],
  ['foreign JSON document', 'off'],
  ['leading byte order mark', 'no root'],
] as const) {
  test(`line oracle: ${name} disables marking and posting, a regular configuration enables both`, async (t) => {
    const world = fixture(t);
    const pin = world.tool('current', decision);
    const repository = join(world.folder, 'repository');
    const file = join(repository, 'temrax.config.json');
    const target = join(world.folder, 'target');
    mkdirSync(repository);
    switch (name) {
      case 'linked parent':
        write(file, optedInProject);
        symlinkSync(repository, target, 'junction');
        await checkFile(world, pin, target, expected);
        await checkFile(world, pin, repository, 'on');
        return;
      case 'directory':
        mkdirSync(file);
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
    await checkFile(world, pin, repository, expected);
    await check(world, pin, optedInProject, true);
  });
}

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
