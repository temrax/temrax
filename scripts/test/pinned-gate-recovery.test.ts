// The launcher's recovery class against real Git repositories in a temporary folder: `origin` holds
// the pin-1 state P, the raise C to pin-2 that changed the pin record, the configuration and a
// launcher file together, and the base B after it; heads return all three, some, or none. The
// launcher derives the preceding pin from main's first parents itself and takes the clone that
// `--preceding-tool` names only when it stands at that pin with its tag. Nothing reaches the network
// or starts a gate. Commits, tags and configuration are invented.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { realGitBehind } from '../../packages/supervisor/test/support/real-git.ts';
import type { SubmitState } from '../checked-gh.ts';
import {
  gateArguments,
  LAUNCHER_FILES,
  LauncherRefusal,
  preliminaryArguments,
  preliminaryStop,
  prepare,
  PRELIMINARY_PATH,
  type LauncherInput,
} from '../pinned-gate.ts';
import { CONFIG_PATH, KEEPER_RUNTIME_PATH, PIN_PATH } from '../pinned-review.ts';
import { launcherGraph } from '../queue-gate/v5/imports.ts';
import { readModule } from '../queue-gate/v5/module.ts';
import { checkWorkflow, REQUIRED_PATH } from '../queue-gate/v5/workflow.ts';

const GIT =
  process.platform === 'win32'
    ? realGitBehind('C:\\Program Files\\Git\\cmd\\git.exe')
    : '/usr/bin/git';
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OWN = new Map(LAUNCHER_FILES.map((path) => [path, readFileSync(join(ROOT, path))]));
/** The queue gate's required file and the wrapper it starts, unchanged in every commit. */
const { launcher, reasons } = checkWorkflow(readFileSync(join(ROOT, REQUIRED_PATH)));
assert.deepEqual(reasons, []);
assert.ok(launcher);
const graph = launcherGraph(launcher, (path) => readFileSync(join(ROOT, path)), readModule, true);
assert.deepEqual(graph.reasons, []);
const WRAPPER = [REQUIRED_PATH, ...graph.files];

function git(directory: string, ...args: string[]): string {
  const environment: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!/^GIT_/iu.test(name)) environment[name] = value;
  const result = spawnSync(
    GIT,
    ['-c', 'init.defaultBranch=main', '-c', 'core.autocrlf=false', '-C', directory, ...args],
    {
      env: {
        ...environment,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
        GIT_AUTHOR_NAME: 'Fixture Author',
        GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
        GIT_COMMITTER_NAME: 'Fixture Author',
        GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
        GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
        GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
      },
      encoding: 'utf8',
    },
  );
  if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

function write(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const config = (marker: string, queueGate?: string) =>
  `${JSON.stringify(
    {
      schemaVersion: 5,
      marker,
      delivery: {
        stages: [
          {
            component: 'gate',
            stage: 'observing',
            date: '2026-01-01',
            evidence: 'x',
            decision: 'x',
          },
          ...(queueGate === undefined
            ? []
            : [
                {
                  component: 'queue-gate',
                  stage: queueGate,
                  date: '2026-01-01',
                  evidence: 'x',
                  decision: 'x',
                },
              ]),
        ],
      },
      mergeGovernance: { gate: { effectLevel: 'observing' } },
    },
    null,
    2,
  )}\n`;
const pinRecord = (tag: string, commit: string) =>
  `${JSON.stringify({ schemaVersion: 1, tag, commit })}\n`;
/** The launcher file the raise changed: the state before held other bytes. */
const OLDER = Buffer.concat([OWN.get('scripts/checked-gh.ts')!, Buffer.from('// older\n')]);

interface World {
  readonly root: string;
  readonly records: string;
  readonly precedingTool: string;
  readonly baseTool: string;
  readonly pinned1: string;
  readonly P: string;
  readonly C: string;
  readonly B: string;
  readonly heads: {
    readonly repair: string;
    readonly partial: string;
    readonly ordinary: string;
    readonly executable: string;
  };
  input(fields?: Partial<LauncherInput>): LauncherInput;
}

/**
 * origin: pin-1's commit, pin-2's commit, then P (pin record pin-1, configuration a, the older
 * launcher file), C (pin-2, configuration b, the launcher files of this checkout), B (a note), and
 * three heads on B. `precedingTag` and `baseTag` say whether origin holds pin-1 and pin-2.
 */
function world(
  t: TestContext,
  tags: { precedingTag: boolean; baseTag: boolean },
  options: {
    readonly olderMissing?: boolean;
    /** The base's and the state before's queue gate stage. */
    readonly queueGate?: string;
    /** The first pin whose commit holds the preliminary judgement. */
    readonly preliminaryFrom?: 'pin-1' | 'pin-2';
  } = {},
): World {
  const root = mkdtempSync(join(tmpdir(), 'pinned-gate-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remote = join(root, 'remote.git');
  const source = join(root, 'source');
  mkdirSync(source);
  git(root, 'init', '-q', '--bare', remote);
  git(source, 'init', '-q');
  write(source, '.gitignore', 'packages/keeper-win32-x64/runtime/\n');
  for (const path of WRAPPER) write(source, path, readFileSync(join(ROOT, path)));
  write(source, 'notes.txt', 'pin 1\n');
  if (options.preliminaryFrom === 'pin-1') write(source, PRELIMINARY_PATH, '// preliminary\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-m', 'pin 1');
  const pinned1 = git(source, 'rev-parse', 'HEAD');
  write(source, 'notes.txt', 'pin 2\n');
  if (options.preliminaryFrom === 'pin-2') write(source, PRELIMINARY_PATH, '// preliminary\n');
  git(source, 'add', '.');
  git(source, 'commit', '-q', '-am', 'pin 2');
  const pinned2 = git(source, 'rev-parse', 'HEAD');
  const state = (pin: string, commit: string, marker: string, older: boolean) => {
    for (const [path, bytes] of OWN) write(source, path, bytes);
    if (older && options.olderMissing === true)
      rmSync(join(source, 'scripts/checked-gh.ts'), { force: true });
    else if (older) write(source, 'scripts/checked-gh.ts', OLDER);
    write(source, PIN_PATH, pinRecord(pin, commit));
    write(source, CONFIG_PATH, config(marker, options.queueGate));
  };
  state('pin-1', pinned1, 'a', true);
  git(source, 'add', '-A');
  git(source, 'commit', '-q', '-m', 'P');
  const P = git(source, 'rev-parse', 'HEAD');
  state('pin-2', pinned2, 'b', false);
  git(source, 'add', '-A');
  git(source, 'commit', '-q', '-m', 'C: raise to pin 2');
  const C = git(source, 'rev-parse', 'HEAD');
  write(source, 'notes.txt', 'base\n');
  git(source, 'commit', '-q', '-am', 'B');
  const B = git(source, 'rev-parse', 'HEAD');
  const head = (name: string, change: () => void) => {
    git(source, 'checkout', '-q', '-b', name, B);
    change();
    git(source, 'add', '-A');
    // The executable bit in the index and, where the file system keeps it, on the file too: a
    // work tree that differs from the commit would stop the next checkout.
    if (name === 'executable') {
      chmodSync(join(source, 'scripts/checked-gh.ts'), 0o755);
      git(source, 'update-index', '--chmod=+x', 'scripts/checked-gh.ts');
    }
    git(source, 'commit', '-q', '-m', name);
    const commit = git(source, 'rev-parse', 'HEAD');
    git(source, 'checkout', '-q', 'main');
    return commit;
  };
  const heads = {
    repair: head('repair', () => state('pin-1', pinned1, 'a', true)),
    partial: head('partial', () => write(source, PIN_PATH, pinRecord('pin-1', pinned1))),
    ordinary: head('ordinary', () => write(source, 'notes.txt', 'ordinary\n')),
    executable: head('executable', () => {
      state('pin-1', pinned1, 'a', true);
      write(source, 'scripts/checked-gh.ts', '// arbitrary launcher bytes\n');
    }),
  };
  git(source, 'tag', '-a', 'pin-1', '-m', 'first pin', pinned1);
  git(source, 'tag', '-a', 'pin-2', '-m', 'second pin', pinned2);
  git(source, 'remote', 'add', 'origin', remote);
  git(
    source,
    'push',
    '-q',
    'origin',
    'main',
    'repair',
    'partial',
    'ordinary',
    'executable',
    'refs/tags/pin-1',
    'refs/tags/pin-2',
  );
  const records = join(root, 'records');
  git(root, 'clone', '-q', remote, records);
  const clone = (name: string, commit: string) => {
    const folder = join(root, name);
    git(root, 'clone', '-q', remote, folder);
    git(folder, '-c', 'advice.detachedHead=false', 'checkout', '-q', '--detach', commit);
    write(folder, KEEPER_RUNTIME_PATH, 'invented runtime\n');
    return folder;
  };
  const precedingTool = clone('tool-1', pinned1);
  const baseTool = clone('tool-2', pinned2);
  // A tag origin does not hold: the clones keep their local copy, as a host whose tag was deleted.
  if (!tags.precedingTag) git(remote, 'tag', '-d', 'pin-1');
  if (!tags.baseTag) git(remote, 'tag', '-d', 'pin-2');
  write(root, 'contract.json', '{}\n');
  return {
    root,
    records,
    precedingTool,
    baseTool,
    pinned1,
    P,
    C,
    B,
    heads,
    input: (fields = {}) => ({
      number: '7',
      expectedHead: heads.repair,
      repository: records,
      contract: join(root, 'contract.json'),
      tool: baseTool,
      precedingTool: null,
      git: GIT,
      gh: join(root, 'gh-stand-in'),
      ...fields,
    }),
  };
}

const stateOf = (w: World) => ({ baseTip: w.B }) as unknown as SubmitState;
const refusalOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    if (error instanceof LauncherRefusal)
      return `${error.code}${error.check ? `/${error.check}` : ''}`;
    throw error;
  }
  return 'prepared';
};

test('launcher: the multi-file repair is judged by the preceding pin from its clone, though the base pin is unknown', (t) => {
  const w = world(t, { precedingTag: true, baseTag: false });
  const prepared = prepare(w.input({ precedingTool: w.precedingTool }), stateOf(w), OWN);
  assert.deepEqual(prepared.pin, { tag: 'pin-1', commit: w.pinned1 });
  assert.equal(prepared.tool, realpathSync(w.precedingTool));
  assert.deepEqual(prepared.recovery, {
    tag: 'pin-1',
    commit: w.pinned1,
    changed: w.C,
    state: w.P,
  });
  const argv = gateArguments(w.input(), prepared, 'o/r');
  assert.equal(argv[0], join(realpathSync(w.precedingTool), 'packages', 'cli', 'src', 'main.ts'));
});

test('launcher: the same repair without a good preceding pin stays refused', (t) => {
  const w = world(t, { precedingTag: false, baseTag: false });
  assert.equal(
    refusalOf(() => prepare(w.input({ precedingTool: w.precedingTool }), stateOf(w), OWN)),
    'pin_unknown/tag_missing_remote',
  );
});

test('launcher: the class names the pin, the option only the place: no clone, or one at another pin, refuses', (t) => {
  const w = world(t, { precedingTag: true, baseTag: true });
  assert.equal(
    refusalOf(() => prepare(w.input(), stateOf(w), OWN)),
    'preceding_tool_missing',
  );
  assert.equal(
    refusalOf(() => prepare(w.input({ precedingTool: w.baseTool }), stateOf(w), OWN)),
    'pin_unknown/tool_head_not_pinned',
  );
});

test('launcher: a partial repair, an ordinary head and a head the records do not hold are judged by the base pin', (t) => {
  const w = world(t, { precedingTag: true, baseTag: true });
  for (const head of [w.heads.partial, w.heads.ordinary, 'c'.repeat(40)]) {
    const prepared = prepare(
      w.input({ expectedHead: head, precedingTool: w.precedingTool }),
      stateOf(w),
      OWN,
    );
    assert.equal(prepared.recovery, null, head);
    assert.equal(prepared.pin.tag, 'pin-2', head);
    assert.equal(prepared.tool, realpathSync(w.baseTool), head);
  }
  // The twin of the repair above: with the base pin unknown, these heads are refused.
  const broken = world(t, { precedingTag: true, baseTag: false });
  assert.equal(
    refusalOf(() =>
      prepare(broken.input({ expectedHead: broken.heads.partial }), stateOf(broken), OWN),
    ),
    'pin_unknown/tag_missing_remote',
  );
});

test('launcher: where the state before held no launcher file, an executable one with other bytes is no member', (t) => {
  const w = world(t, { precedingTag: true, baseTag: true }, { olderMissing: true });
  const executable = prepare(
    w.input({ expectedHead: w.heads.executable, precedingTool: w.precedingTool }),
    stateOf(w),
    OWN,
  );
  assert.equal(executable.recovery, null);
  assert.equal(executable.pin.tag, 'pin-2');
  // The twin: nothing at the path, as in the state before, is a member.
  const repair = prepare(w.input({ precedingTool: w.precedingTool }), stateOf(w), OWN);
  assert.equal(repair.recovery?.tag, 'pin-1');
});

test('launcher: with the required workflow the judging pin must hold the preliminary check for each head', (t) => {
  const both = world(
    t,
    { precedingTag: true, baseTag: true },
    { queueGate: 'required', preliminaryFrom: 'pin-1' },
  );
  const repairInput = both.input({ precedingTool: both.precedingTool });
  const prepared = prepare(repairInput, stateOf(both), OWN);
  assert.deepEqual(prepared.pin, { tag: 'pin-1', commit: both.pinned1 });
  assert.equal(prepared.queueGate, 'required');
  // Only the base's pin holds it: the repair's judge does not, so the launcher refuses.
  const later = world(
    t,
    { precedingTag: true, baseTag: true },
    { queueGate: 'required', preliminaryFrom: 'pin-2' },
  );
  assert.equal(
    refusalOf(() =>
      prepare(later.input({ precedingTool: later.precedingTool }), stateOf(later), OWN),
    ),
    'pin_unsupported',
  );
  // An ordinary head is judged by the base's pin, which holds it.
  const ordinaryInput = later.input({ expectedHead: later.heads.ordinary });
  const ordinary = prepare(ordinaryInput, stateOf(later), OWN);
  assert.equal(ordinary.pin.tag, 'pin-2');
  assert.equal(ordinary.queueGate, 'required');

  for (const [input, launch, tool] of [
    [repairInput, prepared, both.precedingTool],
    [ordinaryInput, ordinary, later.baseTool],
  ] as const) {
    assert.deepEqual(preliminaryArguments(input, launch, 'o/r').slice(0, 3), [
      join(realpathSync(tool), 'packages', 'cli', 'src', 'main.ts'),
      'gate',
      '--preliminary',
    ]);
    const line = {
      command: 'gate',
      mode: 'preliminary',
      exit: 0,
      pullRequest: 7,
      base: launch.base,
      head: input.expectedHead,
      queueGate: 'required',
      state: 'evidence_pending',
    };
    assert.equal(preliminaryStop({ exit: 0, line }, input, launch), null);
    const stale = { ...line, head: launch.base };
    assert.equal(
      preliminaryStop({ exit: 0, line: stale }, input, launch)?.code,
      'answer_unreadable',
    );
  }
});
