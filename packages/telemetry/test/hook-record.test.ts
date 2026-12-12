import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  claudeHookSource,
  hookWorktree,
  projectClaudeHookRecord,
  readTelemetryRecord,
} from '../src/index.ts';
import { eventsOf, recordOf, telemetry } from './support.ts';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const at = '2030-02-02T12:00:03.125Z';
const session = hash('claude-session\nexample');
const turn = hash('claude-turn\nexample\nexample');
const worktree = hash('worktree\n/example');
const marker = {
  schemaVersion: 2,
  client: 'claude-code',
  event: 'UserPromptSubmit',
  at,
  session,
  turn,
  agent: null,
  worktree,
  clientVersion: null,
};
const input = {
  hook_event_name: 'UserPromptSubmit',
  session_id: 'example',
  turn_id: 'example',
  cwd: '/example/./',
};
const unchanged = (folder: string) => folder;
const project = (values: object) =>
  projectClaudeHookRecord(recordOf({ ...input, ...values }), at, 'linux', unchanged);
const read = (record: object | string) => {
  const events = eventsOf(
    readTelemetryRecord(claudeHookSource, recordOf(record), { ...telemetry, context: {} }),
  );
  assert.equal(events.length, 1);
  return events[0]!;
};

test('record and event identities are independent of client and envelope versions', () => {
  // Independently calculated, in wire order, without any version or collection time.
  const digest = hash(
    JSON.stringify(['claude-code', 'UserPromptSubmit', at, session, turn, null, worktree]),
  );
  const expected = hash(['claude-hook', digest, 'time_span', 'edge'].join('\n'));
  const gaps = new Set<string>();
  for (const version of ['7.5.2', '8.3.1', undefined]) {
    const text = project({ version })!;
    assert.deepEqual(JSON.parse(text), { ...marker, clientVersion: version ?? null });
    const event = read(text);
    assert.equal(event.schemaVersion, 3);
    assert.equal(event.eventId, expected);
    assert.equal(event.source.clientVersion, version ?? null);
    assert.deepEqual(event.context, { session, client: 'claude-code', worktree });
    assert.deepEqual(event.payload, {
      span: turn,
      phase: 'turn',
      edge: 'start',
      activity: 'work',
      waitReason: null,
    });
    const invalid = read({ ...marker, extra: 'unread', clientVersion: version ?? null });
    assert.equal(invalid.kind, 'gap');
    gaps.add(invalid.eventId);
  }
  assert.equal(gaps.size, 1);
  assert.deepEqual(JSON.parse(project({ version: '/outside', turn_id: 23, cwd: 'relative' })!), {
    ...marker,
    worktree: null,
    turn: null,
  });
});

test('all six markers use the right span and require the child only at child edges', () => {
  for (const [start, end, phase, span] of [
    ['SessionStart', 'SessionEnd', 'session', session],
    ['UserPromptSubmit', 'Stop', 'turn', turn],
    ['SubagentStart', 'SubagentStop', 'subagent', hash('claude-agent\nexample\nexample')],
  ]) {
    for (const [hook_event_name, edge] of [
      [start, 'start'],
      [end, 'end'],
    ]) {
      const text = project({ hook_event_name, agent_id: 'example' })!;
      assert.equal(JSON.parse(text).agent, phase === 'subagent' ? span : null);
      const event = read(text);
      assert.equal(event.kind, 'time_span');
      assert.deepEqual(event.payload, { span, edge, phase, activity: 'work', waitReason: null });
    }
  }
  assert.equal(project({ hook_event_name: 'SubagentStart' }), null);
  assert.equal(project({ session_id: '' }), null);
  assert.equal(project({ hook_event_name: 'PostToolUse' }), null);
  assert.equal(
    hookWorktree('win32', 'D:/EXAMPLE/Folder/../', unchanged),
    hookWorktree('win32', 'd:/example', unchanged),
  );
  assert.notEqual(hookWorktree('linux', '/EXAMPLE', unchanged), worktree);
  assert.equal(hookWorktree('linux', '/bad\0location', unchanged), null);
});

test('Windows hook and Git spellings identify one real folder and distinguish its neighbour', () => {
  const short = 'D:/WORKSP~1/Repo';
  const long = 'd:\\Workspace Projects\\REPO\\';
  const other = 'D:/Workspace Projects/Other';
  const resolved: string[] = [];
  const realpath = (folder: string) => {
    resolved.push(folder);
    if (folder === short) return 'D:\\Workspace Projects\\Repo';
    if (folder === long || folder === other) return folder;
    throw new Error('missing folder');
  };
  const fromHook = (cwd: string) =>
    JSON.parse(projectClaudeHookRecord(recordOf({ ...input, cwd }), at, 'win32', realpath)!)
      .worktree;
  const root = hookWorktree('win32', long, realpath);
  assert.ok(root);
  assert.equal(fromHook(short), root);
  const neighbour = fromHook(other);
  assert.ok(neighbour);
  assert.notEqual(neighbour, root);
  assert.equal(fromHook('D:/missing'), null);
  assert.equal(fromHook('\\\\example.invalid\\share\\repo'), null);
  assert.deepEqual(resolved, [long, short, other, 'D:/missing']);
});

test('a malformed marker or unknown format discloses one gap with no extra value', () => {
  for (const change of [
    ...Object.keys(marker).map((key) => ({ [key]: undefined })),
    { client: 'codex' },
    { client: 'antigravity' },
    { event: 'PostToolUse' },
    { agent: turn },
    { event: 'SubagentStop' },
    { worktree: '/example' },
    { turn: 'raw' },
    { at: '2030-02-29T01:00:00Z' },
    { extra: 'secret-canary' },
    { schemaVersion: 57 },
  ]) {
    const event = read({ ...marker, ...change });
    assert.equal(event.kind, 'gap');
    assert.equal(event.payload.records, 1);
    assert.ok(!JSON.stringify(event).includes('secret-canary'));
  }
});
