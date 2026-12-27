import assert from 'node:assert/strict';
import test from 'node:test';
import { ROUTED_WORKER, startedByClient } from '../src/session-mark.ts';

test('startedByClient recognizes CLAUDECODE independently of the session ID', () => {
  assert.equal(startedByClient({ CLAUDECODE: '1' }), true);
  assert.equal(
    startedByClient({ CLAUDE_CODE_SESSION_ID: '0e1d2c3b-4a59-4687-9a5b-000000000001' }),
    true,
  );
  assert.equal(startedByClient({ CODEX_THREAD_ID: '0e1d2c3b-4a59-4687-9a5b-000000000002' }), true);
  assert.equal(
    startedByClient({ ANTIGRAVITY_CONVERSATION_ID: '0e1d2c3b-4a59-4687-9a5b-000000000003' }),
    true,
  );
  assert.equal(startedByClient({ [ROUTED_WORKER]: '1' }), true);
  assert.equal(startedByClient({}), false);
  assert.equal(startedByClient({ CLAUDECODE: '' }), false);
});
