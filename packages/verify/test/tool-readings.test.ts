// How often the environment profile reads the tool files and what a run still notices. One digest of
// the profile reads the bytes of every distinct file once, however many tools share it. The next one
// reads all of them again, so a tool that changed in between stops the run whatever its size and
// times say. The digests are compared with a reference of their own, and the readings are counted
// where the product opens the files. Every tool is a small invented file.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs, {
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { isAbsolute, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { currentReceipts } from '../src/execution.ts';
import { environmentProfileDigest, executePlan, type ToolCommand } from '../src/index.ts';
import { indexJournals } from '../src/reuse.ts';
import { ends, executionWorld, toyEnvironment, type ExecutionWorld } from './support/execution.ts';
import { allGreen, bytes, executed, green } from './support/execution-cases.ts';
import { temporaryFolder } from './support/world.ts';

type Tools = ReadonlyMap<string, ToolCommand>;

const hash = (content: string | Uint8Array) => createHash('sha256').update(content).digest('hex');
const hashOf = (path: string) => hash(readFileSync(path));

/** The digest of a tool written out by hand: its object's keys stand in canonical order. */
function expectedTool(tool: ToolCommand, executable = hashOf(tool.executable)): string {
  const leading = tool.args.filter((arg) => isAbsolute(arg));
  const extra = [...new Set(tool.files ?? [])].sort().filter((path) => !leading.includes(path));
  const files = [...leading, ...extra].map((path) => [path, hashOf(path)]);
  return hash(JSON.stringify({ args: tool.args, executable, files }));
}

/** The digest of a linked executable: the link's text, where it leads and the bytes there. */
const expectedLink = (link: string, text: string) => {
  const real = realpathSync.native(link);
  return hash(JSON.stringify({ kind: 'symlink', link: text, real, target: hashOf(real) }));
};

const expectedProfile = (tools: readonly (readonly [string, string])[]) =>
  hash(
    JSON.stringify({
      environment: Object.entries(toyEnvironment).map(([name, value]) => [name, hash(value)]),
      tools,
    }),
  );

const profileOf = (tools: Tools) => environmentProfileDigest(toyEnvironment, tools);
const profileWith = (name: string, tool: ToolCommand) => profileOf(new Map([[name, tool]]));

/** The files below `folder` that the product opens from now on, in order. */
function watchOpenings(t: TestContext, folder: string): string[] {
  const opened: string[] = [];
  const open = fs.openSync;
  const watched = t.mock.method(fs, 'openSync', (...given: Parameters<typeof fs.openSync>) => {
    if (String(given[0]).startsWith(folder)) opened.push(String(given[0]));
    return open(...given);
  });
  syncBuiltinESMExports();
  t.after(() => {
    watched.mock.restore();
    syncBuiltinESMExports();
  });
  return opened;
}

const countsOf = (opened: readonly string[], ...paths: readonly string[]) =>
  paths.map((path) => opened.filter((entry) => entry === path).length);

/** Whether this host lets the user create a file link; Windows may refuse it. */
function linksAllowed(folder: string): boolean {
  const target = join(folder, 'link-probe-target');
  writeFileSync(target, 'probe');
  try {
    symlinkSync(target, join(folder, 'link-probe'), 'file');
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') return false;
    throw error;
  }
}

/** Two tools as test commands bind them: one shared runtime, a program each, a shared setting. */
function sharedTools(t: TestContext) {
  const folder = temporaryFolder(t, 'shared-tools');
  const [runtime, runner, compiler, settings] = ['runtime', 'runner', 'compiler', 'settings'].map(
    (name) => {
      const path = join(folder, name);
      writeFileSync(path, `toy ${name}`);
      return path;
    },
  ) as [string, string, string, string];
  const tools: Tools = new Map([
    ['node', { executable: runtime, args: [runner], files: [settings] }],
    ['toy-compiler', { executable: runtime, args: [compiler, '--toy-compile'], files: [settings] }],
  ]);
  return { folder, runtime, runner, compiler, settings, tools };
}

test('one profile digest reads every distinct tool file once and stays what it was', (t) => {
  const { folder, runtime, runner, compiler, settings, tools: shared } = sharedTools(t);
  // As a test command binds them: the runtime is also the program that the command starts. A file
  // named twice counts twice in the digest.
  const tools: Tools = new Map([
    ...shared,
    ['tests', { executable: runtime, args: [runner, runtime, runner], files: [settings, runtime] }],
  ]);
  const expected = expectedProfile(
    [...tools.keys()].sort().map((name) => [name, expectedTool(tools.get(name)!)] as const),
  );
  const opened = watchOpenings(t, folder);
  assert.equal(profileOf(tools), expected);
  assert.deepEqual([...opened].sort(), [compiler, runner, runtime, settings].sort());
  // The next one knows nothing of the first.
  assert.equal(profileOf(tools), expected);
  assert.deepEqual(countsOf(opened, runtime, runner, compiler, settings), [2, 2, 2, 2]);
});

test('a tool file keeps its digest whatever its size', (t) => {
  const folder = temporaryFolder(t, 'tool-sizes');
  // Around the size of the buffer that the bytes pass through; the larger file is read before the
  // smaller one, whose bytes must be all that counts then.
  const buffer = 256 * 1024;
  for (const size of [2 * buffer + 7, 2 * buffer, buffer + 1, buffer, buffer - 1, 1, 0]) {
    const executable = join(folder, `tool-${size}`);
    writeFileSync(executable, Buffer.alloc(size, 'pattern'));
    const tool = { executable, args: [] };
    const expected = expectedProfile([['node', expectedTool(tool)]]);
    assert.equal(profileWith('node', tool), expected, `${size} bytes`);
  }
});

test('a linked Python and the file it leads to are read once, each link with its own text', (t) => {
  const folder = temporaryFolder(t, 'linked-tools');
  if (!linksAllowed(folder)) return t.skip('host does not allow creating file symlinks');
  const real = join(realpathSync.native(folder), 'python-real');
  writeFileSync(real, 'toy python');
  const [first, second] = [join(folder, 'python-a'), join(folder, 'python-b')];
  symlinkSync(real, first, 'file');
  symlinkSync('python-real', second, 'file');
  const tools: Tools = new Map([
    ['node', { executable: real, args: [] }],
    ['python', { executable: first, args: [] }],
    ['python:unit', { executable: second, args: [] }],
  ]);
  const expected = expectedProfile([
    ['node', expectedTool(tools.get('node')!)],
    ['python', expectedTool(tools.get('python')!, expectedLink(first, real))],
    ['python:unit', expectedTool(tools.get('python:unit')!, expectedLink(second, 'python-real'))],
  ]);
  const opened = watchOpenings(t, realpathSync.native(folder));
  assert.equal(profileOf(tools), expected);
  assert.deepEqual(opened, [real]);
});

test('a tool that may not stand there is refused with the same words, whatever was read before it', (t) => {
  const folder = temporaryFolder(t, 'refused-tools');
  const program = join(folder, 'program');
  const inner = join(folder, 'inner');
  writeFileSync(program, 'toy program');
  mkdirSync(inner);
  const refuses = (name: string, tool: ToolCommand, message: string) => {
    // `a-first` is read before `name` and shares the program with it.
    const first = ['a-first', { executable: program, args: [program] }] as const;
    assert.throws(() => profileOf(new Map<string, ToolCommand>([first, [name, tool]])), {
      name: 'TypeError',
      message,
    });
    assert.throws(() => profileWith(name, tool), { name: 'TypeError', message });
  };
  const file = 'A tool file must be a regular file';
  const executable = 'A tool executable must be a regular file or a symlink to one';
  const linked = 'A linked tool executable must resolve to a regular file';
  refuses('node', { executable: 'program', args: [] }, 'A tool executable must be absolute');
  refuses(
    'node',
    { executable: program, args: [], files: ['program'] },
    'A tool file must be absolute',
  );
  refuses('node', { executable: program, args: [inner] }, file);
  refuses('node', { executable: program, args: [], files: [inner] }, file);
  refuses('node', { executable: inner, args: [] }, file);
  refuses('python', { executable: inner, args: [] }, executable);
  assert.throws(() => profileWith('node', { executable: join(folder, 'none'), args: [] }), {
    code: 'ENOENT',
  });
  // Their valid twin: the same places with the regular file.
  for (const name of ['node', 'python'])
    assert.equal(
      profileWith(name, { executable: program, args: [program], files: [program] }),
      expectedProfile([[name, expectedTool({ executable: program, args: [program] })]]),
    );

  if (!linksAllowed(folder)) return;
  const link = join(folder, 'link');
  const [toFolder, toNothing] = [join(folder, 'to-folder'), join(folder, 'to-nothing')];
  symlinkSync(program, link, 'file');
  symlinkSync(inner, toFolder, 'dir');
  symlinkSync(join(folder, 'none'), toNothing, 'file');
  refuses('node', { executable: link, args: [] }, file);
  refuses('node', { executable: program, args: [link] }, file);
  refuses('python', { executable: program, args: [], files: [link] }, file);
  refuses('python', { executable: toFolder, args: [] }, linked);
  refuses('python', { executable: toNothing, args: [] }, linked);
  // A link that Python may use stays refused for a tool that comes after it, also as an argument.
  const python: [string, ToolCommand] = ['python', { executable: link, args: [] }];
  for (const tool of [
    { executable: link, args: [] },
    { executable: program, args: [link] },
    { executable: program, args: [], files: [link] },
  ])
    assert.throws(() => profileOf(new Map([python, ['zeta', tool]])), { message: file });
  assert.equal(
    profileOf(new Map([python])),
    expectedProfile([['python', expectedTool(python[1], expectedLink(link, program))]]),
  );
});

/** Writes other bytes of the same length and puts the old times back, all within one moment. */
function swapBytes(path: string): void {
  const { atime, mtime, size } = statSync(path);
  writeFileSync(path, 'x'.repeat(size));
  utimesSync(path, atime, mtime);
}

/** Puts another file under the same name, with the size and times of the one before. */
function replaceFile(path: string, content: string): void {
  const { atime, mtime } = statSync(path);
  const other = path + '-other';
  writeFileSync(other, content);
  utimesSync(other, atime, mtime);
  renameSync(other, path);
}

type Shared = ReturnType<typeof sharedTools>;
type Act = (tools: Shared) => void;
const changes = {
  'the shared executable, same size and times': ({ runtime }) => swapBytes(runtime),
  'a program of one tool replaced, same size and times': ({ compiler }) =>
    replaceFile(compiler, 'TOY compiler'),
  'a setting of both tools, same size and times': ({ settings }) => swapBytes(settings),
} satisfies Record<string, Act>;
const twins = {
  'the same bytes written again': ({ runtime }) =>
    writeFileSync(runtime, readFileSync(runtime, 'utf8')),
  'another file with the same bytes': ({ compiler }) => replaceFile(compiler, 'toy compiler'),
  'only the times moved': ({ settings }) => utimesSync(settings, 1, 1),
} satisfies Record<string, Act>;

test('the next profile digest differs after every change of bytes and after nothing else', (t) => {
  for (const [change, act] of Object.entries(changes)) {
    const shared = sharedTools(t);
    const before = profileOf(shared.tools);
    act(shared);
    assert.notEqual(profileOf(shared.tools), before, change);
  }
  for (const [twin, act] of Object.entries(twins)) {
    const shared = sharedTools(t);
    const before = profileOf(shared.tools);
    act(shared);
    assert.equal(profileOf(shared.tools), before, twin);
  }
});

test('the next profile digest differs once a Python link leads to another file with the same bytes', (t) => {
  const folder = temporaryFolder(t, 'pointed-link');
  if (!linksAllowed(folder)) return t.skip('host does not allow creating file symlinks');
  const link = join(folder, 'python');
  const point = (name: string) => {
    rmSync(link, { force: true });
    symlinkSync(join(folder, name), link, 'file');
    return profileWith('python', { executable: link, args: [] });
  };
  for (const name of ['python-a', 'python-b']) writeFileSync(join(folder, name), 'toy python');
  const before = point('python-a');
  assert.notEqual(point('python-b'), before);
  assert.equal(point('python-a'), before);
});

/** The commands of the toy plan in the order they run: `alpha` is the last one. */
const commands = ['build', 'beta', 'alpha'] as const;
const scripted = (acts: Partial<Record<(typeof commands)[number], () => void>>) => ({
  build: ends(0, undefined, acts.build),
  beta: ends(0, green, acts.beta),
  alpha: ends(0, green, acts.alpha),
});

// A test of the project changes a tool while it runs. After the last command, only the check behind
// it can notice that.
for (const [member, change] of [
  ['beta', 'the shared executable, same size and times'],
  ['alpha', 'a program of one tool replaced, same size and times'],
] as const)
  test(`the check after the command ${member} notices that it changed ${change}`, async (t) => {
    const shared = sharedTools(t);
    const { tools } = shared;
    const world = await executionWorld(t, { profile: profileOf(tools) });
    const scripts = scripted({ [member]: () => changes[change](shared) });
    const run = executed(await executePlan(world.input(scripts, { tools })));
    assert.deepEqual(
      world.witnessed.map((call) => call.member),
      commands.slice(0, commands.indexOf(member) + 1),
    );
    assert.equal(run.verdict, 'blocked');
    assert.equal(run.reason, 'stale_plan');
    const blocked = run.obligations.find((entry) => entry.outcome === 'blocked');
    assert.ok(blocked?.outcome === 'blocked');
    assert.equal(blocked.reason, 'profile_changed');
    assert.equal(blocked.step, world.stepOf(member).id);
  });

test('commands that leave the bytes of every tool as they are pass', async (t) => {
  const shared = sharedTools(t);
  const { tools } = shared;
  const world = await executionWorld(t, { profile: profileOf(tools) });
  const [build, beta, alpha] = Object.values(twins).map((act) => () => act(shared));
  const run = executed(await executePlan(world.input(scripted({ build, beta, alpha }), { tools })));
  assert.deepEqual(
    world.witnessed.map((call) => call.member),
    commands,
  );
  assert.equal(run.verdict, 'passed');
});

/** The digest of the tool that the first dispatch of a step has recorded. */
async function recordedTool(world: ExecutionWorld, run: ReturnType<typeof executed>, id: string) {
  const entry = run.obligations.find((obligation) => obligation.step === id);
  assert.ok(entry?.outcome === 'passed' || entry?.outcome === 'blocked');
  return JSON.parse(await bytes(world, entry.attempts[0]!.dispatch)).effective.tool;
}

test('a tool that changes between the check and the dispatch is recorded as it is then', async (t) => {
  const { runtime, tools } = sharedTools(t);
  const world = await executionWorld(t, { profile: profileOf(tools) });
  const bound = expectedTool(tools.get('node')!);
  // A stale report is removed once the check has passed, so the check still saw the bound tool.
  const remove = fs.rmSync;
  const watched = t.mock.method(fs, 'rmSync', (...given: Parameters<typeof fs.rmSync>) => {
    if (String(given[0]).endsWith('beta.json')) swapBytes(runtime);
    return remove(...given);
  });
  syncBuiltinESMExports();
  t.after(() => {
    watched.mock.restore();
    syncBuiltinESMExports();
  });
  const run = executed(await executePlan(world.input(allGreen, { tools })));
  assert.equal(run.verdict, 'blocked');
  const recorded = await recordedTool(world, run, world.stepOf('beta').id);
  assert.equal(recorded, expectedTool(tools.get('node')!));
  assert.notEqual(recorded, bound);
});

test('a run reads its tools at the start and before, for and after every command', async (t) => {
  const { folder, runtime, runner, compiler, settings, tools } = sharedTools(t);
  const world = await executionWorld(t, { externalReports: true, profile: profileOf(tools) });
  const opened = watchOpenings(t, folder);
  // How often the runtime was read when each command starts.
  const before: number[] = [];
  const count = () => before.push(...countsOf(opened, runtime));
  const input = world.input(scripted({ build: count, beta: count, alpha: count }), { tools });
  const run = executed(await executePlan(input));
  assert.equal(run.verdict, 'passed');
  // One reading at the start. Then each command has one before it, one of its own for the record of
  // its dispatch, since Git has run in between, and one after it.
  assert.deepEqual(before, [3, 6, 9]);
  assert.deepEqual(countsOf(opened, runtime), [10]);
  // The seven checks read every file, and each dispatch those of its own tool.
  assert.deepEqual(countsOf(opened, runner, compiler, settings), [7 + 2, 7 + 1, 7 + 3]);
  for (const [member, tool] of [
    ['build', 'toy-compiler'],
    ['alpha', 'node'],
  ] as const)
    assert.equal(
      await recordedTool(world, run, world.stepOf(member).id),
      expectedTool(tools.get(tool)!),
    );

  const originals = run.obligations.map((entry) => ({
    step: entry.step,
    record: entry.outcome === 'passed' ? entry.attempts.at(-1)!.record! : '',
  }));
  const index = (await indexJournals(input.journal, '', input.store, world.world.store))!;
  const holds = () => currentReceipts(input, input.admission, originals, index);
  opened.length = 0;
  assert.equal(await holds(), true);
  // Once for the profile and, after Git has run, once more for each step with that tool.
  assert.deepEqual(countsOf(opened, runtime, runner, compiler, settings), [4, 3, 2, 4]);
  swapBytes(runtime);
  assert.equal(await holds(), false);
});
