// Gegenprobe of the Codex command-call audit: every row of the hand-written oracle
// (support/script-audit-oracle.ts, which never read the implementation) through the session-record
// reader the profile probe uses. Pure: no process, no file.
import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionToolCalls } from '../src/launchers/evidence.ts';
import { ORACLE } from './support/script-audit-oracle.ts';

function recordedCall(row: (typeof ORACLE)[number]) {
  const payload =
    row.tool === 'exec'
      ? { type: 'custom_tool_call', name: 'exec', call_id: 'c1', input: row.input }
      : { type: 'function_call', name: 'exec_command', call_id: 'c1', arguments: row.input };
  const calls = sessionToolCalls(
    [
      { type: 'session_meta', payload: { id: 'any' } },
      { type: 'response_item', payload },
    ],
    row.platform ?? 'windows',
  );
  assert.equal(calls.length, 1);
  return calls[0]!;
}

for (const row of ORACLE)
  test(`Gegenprobe: ${row.name} ${row.command === null ? 'never counts as a command' : 'counts as exactly its command'}`, () => {
    const call = recordedCall(row);
    if (row.command === null) assert.notEqual(call.tool, 'command');
    else assert.deepEqual([call.tool, call.input], ['command', row.command]);
  });

test('Gegenprobe: the oracle has rows of both kinds', () => {
  assert.ok(ORACLE.filter((row) => row.command !== null).length >= 12);
  assert.ok(ORACLE.filter((row) => row.command === null).length >= 25);
});
