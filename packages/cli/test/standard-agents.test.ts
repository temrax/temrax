import assert from 'node:assert/strict';
import test from 'node:test';
import { standardClientEdits } from '../src/agents/standard.ts';

const all = { claude: true, codex: true, agy: true };
const empty = { existingAgents: [], routedRoles: [], foundClients: all };

test('the standard matrix follows the clients that were found', () => {
  for (const [bits, count] of [0, 8, 8, 16, 11, 19, 19, 27].entries()) {
    const foundClients = {
      claude: Boolean(bits & 1),
      codex: Boolean(bits & 2),
      agy: Boolean(bits & 4),
    };
    const edits = standardClientEdits({ ...empty, foundClients });
    assert.equal(edits.length, count);
    assert.equal(
      edits.filter((e) => e.client === 'claude-code').length,
      foundClients.claude ? 8 : 0,
    );
    assert.equal(edits.filter((e) => e.client === 'codex').length, foundClients.codex ? 8 : 0);
    assert.equal(edits.filter((e) => e.client === 'antigravity').length, foundClients.agy ? 11 : 0);
    assert.ok(edits.every((e) => e.client !== null && !e.remove));
  }
  const edits = standardClientEdits(empty);
  assert.equal(new Set(edits.map((edit) => edit.agent)).size, 11);
  assert.equal(new Set(edits.map((edit) => edit.agent + '/' + edit.client)).size, 27);
  assert.ok(!edits.some((edit) => edit.agent === 'advisor-protective' && edit.client === 'codex'));
  assert.deepEqual(
    edits.filter((edit) => edit.callerModel),
    [
      {
        agent: 'helper',
        client: 'claude-code',
        remove: false,
        callerModel: true,
        models: ['claude-sonnet-5-6:high', 'claude-haiku-5-5:low'],
      },
    ],
  );
});

test('a configured name stays entirely with its owner and a known list takes precedence over prices', () => {
  const input = {
    ...empty,
    existingAgents: [{ agent: 'implementer', client: 'codex' as const }],
    routedRoles: ['architect'],
  };
  const remaining = standardClientEdits(input);
  assert.equal(remaining.length, 21);
  assert.ok(remaining.every((e) => e.agent !== 'implementer' && e.agent !== 'architect'));
  const availableModels = { 'claude-code': ['claude-haiku-5-5'], codex: [], antigravity: [] };
  assert.deepEqual(standardClientEdits({ ...input, availableModels }), [
    {
      agent: 'helper',
      client: 'claude-code',
      callerModel: true,
      models: ['claude-haiku-5-5:low'],
      remove: false,
    },
  ]);
  assert.deepEqual(
    standardClientEdits({ ...input, availableModels: { ...availableModels, 'claude-code': [] } }),
    [],
  );
});
