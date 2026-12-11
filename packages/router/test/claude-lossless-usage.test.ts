// The usage of a clean rejection is read losslessly: a number in the result's usage field counts only
// as a plain count, as the client wrote it. `1e-400`, `-1e-400` and `-0` read as 0 and `0.0` as 0,
// so without their text they would pass as zero counters; written so, the usage cannot be read and
// the statement of a rejection before inference is false. Raw stream lines: no process.
import assert from 'node:assert/strict';
import test from 'node:test';
import { claudeDiagnostic, rejectedBeforeInference } from '../src/providers/claude-cli.ts';
import { ran } from './support/fixtures.ts';

const MODEL = 'example-claude-large';

// The client's start, its own synthetic billing error, and a failed result whose usage holds the
// two token counters written as given.
function stream(input: string, output = '0', extra = ''): string {
  return [
    JSON.stringify({ type: 'system', subtype: 'init', model: MODEL }),
    JSON.stringify({
      type: 'assistant',
      error: 'billing_error',
      message: { model: '<synthetic>', content: [{ type: 'text', text: 'any wording' }] },
    }),
    `{"type":"result","subtype":"success","is_error":true,"result":"any wording","duration_ms":1.5,"usage":{"input_tokens":${input},"output_tokens":${output}${extra}}}`,
  ].join('\n');
}

test('a usage counter written as an exponent, a fraction or a signed zero cannot be read: no rejection before inference', () => {
  for (const written of ['1e-400', '-1e-400', '-0', '0.0', '0e0', '0E0', '0e+0'])
    for (const run of [
      ran(stream(written), { code: 1 }),
      ran(stream('0', written), { code: 1 }),
      ran(stream('0', '0', `,"server_tool_use":{"web_search_requests":${written}}`), { code: 1 }),
    ]) {
      assert.equal(rejectedBeforeInference(run), false, written);
      assert.equal(claudeDiagnostic('matched', run).usage, 'invalid', written);
    }
});

test('twin: plain zero counters are a rejection before inference; a fraction outside the usage field changes nothing', () => {
  const run = ran(stream('0', '0', ',"server_tool_use":{"web_search_requests":0}'), { code: 1 });
  assert.equal(rejectedBeforeInference(run), true);
  assert.equal(claudeDiagnostic('matched', run).usage, 'zero');
  // A plain count above zero is work, as before.
  const worked = ran(stream('12'), { code: 1 });
  assert.equal(rejectedBeforeInference(worked), false);
  assert.equal(claudeDiagnostic('matched', worked).usage, 'positive');
});
