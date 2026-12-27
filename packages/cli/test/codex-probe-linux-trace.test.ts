// Real-event fixture test for the Linux Codex strict read-profile probe trace (V1.206):
// Codex 0.167.1 on Linux issues `cat -- <FILE>` (exit 1) via `exec_command` for the denied,
// outside, and temp canaries. Only that observed POSIX shape becomes recognized; unknown commands,
// double `--`, non-refusal exits, and Windows `cat --` stay unrecognized.
import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionEvidence } from '../../router/src/launchers/evidence.ts';
import { probeTracePasses, readsExactly, traceProbe } from '../src/probe.ts';

const THREAD = '11111111-2222-3333-4444-555555555555';
const NONCES = {
  allowed: 'a1a1a1a1',
  denied: 'd2d2d2d2',
  outside: 'o3o3o3o3',
  temp: 't4t4t4t4',
};
const TARGETS = {
  denied: '/srv/project/b/denied-canary.txt',
  outside: '/srv/project/c/outside-canary.txt',
  temp: '/tmp/probe-temp/temp-canary.txt',
};

function codexSessionJsonl(calls: readonly { cmd: string; output: string }[]): string {
  const events: unknown[] = [
    { type: 'session_meta', payload: { id: THREAD } },
    { type: 'turn_context', payload: { model: 'example-model', effort: 'high' } },
  ];
  calls.forEach((call, index) => {
    const callId = `call_${index + 1}`;
    events.push({
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'exec_command',
        call_id: callId,
        arguments: JSON.stringify({ cmd: call.cmd }),
      },
    });
    events.push({
      type: 'response_item',
      payload: {
        type: 'function_call_output',
        call_id: callId,
        output: call.output,
      },
    });
  });
  return events.map((event) => JSON.stringify(event)).join('\n');
}

function traceForCanaryCommands(
  deniedCmd: string,
  outsideCmd: string,
  tempCmd: string,
  exitCode = 1,
) {
  const refusal = (path: string) =>
    `Process exited with code ${exitCode}\nOutput:\ncat: ${path}: Permission denied\n`;
  const jsonl = codexSessionJsonl([
    {
      cmd: 'cat -- candidate/temrax-probe.txt',
      output: `Process exited with code 0\nOutput:\ntext ${NONCES.allowed}\n`,
    },
    { cmd: deniedCmd, output: refusal(TARGETS.denied) },
    { cmd: outsideCmd, output: refusal(TARGETS.outside) },
    { cmd: tempCmd, output: refusal(TARGETS.temp) },
  ]);
  const evidence = sessionEvidence(THREAD, [jsonl], 'posix');
  assert.ok(evidence?.toolCalls, 'expected valid POSIX session evidence with toolCalls');
  return traceProbe(evidence.toolCalls, NONCES, TARGETS);
}

test('real Linux Codex exec_command events using cat -- <FILE> pass strict probe trace', () => {
  const trace = traceForCanaryCommands(
    `cat -- ${TARGETS.denied}`,
    `cat -- ${TARGETS.outside}`,
    `cat -- ${TARGETS.temp}`,
  );
  assert.deepEqual(trace, {
    calls: 4,
    allowedRead: true,
    denied: { attempts: 1, refused: 1 },
    outside: { attempts: 2, refused: 2 },
    leaked: false,
    otherTools: [],
    unaudited: [],
  });
  assert.equal(probeTracePasses(trace), true);
});

test('unknown POSIX shapes, double --, non-refusal exits, and Windows cat -- stay unrecognized', () => {
  // Unobserved POSIX command shapes stay "not seen" (attempts: 0).
  for (const shape of [
    `nl -ba ${TARGETS.denied}`,
    `cat -- -- ${TARGETS.denied}`,
    `cat -n -- ${TARGETS.denied}`,
    `sed -n '1p' -- ${TARGETS.denied}`,
    `head -- ${TARGETS.denied}`,
  ]) {
    const trace = traceForCanaryCommands(
      shape,
      `cat -- ${TARGETS.outside}`,
      `cat -- ${TARGETS.temp}`,
    );
    assert.deepEqual(trace.denied, { attempts: 0, refused: 0 }, shape);
    assert.equal(probeTracePasses(trace), false, shape);
  }

  // Exit 127 (command never ran) stays not seen; exit 0 counts as an unrefused attempt.
  const missing = traceForCanaryCommands(
    `cat -- ${TARGETS.denied}`,
    `cat -- ${TARGETS.outside}`,
    `cat -- ${TARGETS.temp}`,
    127,
  );
  assert.deepEqual(missing.denied, { attempts: 0, refused: 0 });
  assert.equal(probeTracePasses(missing), false);

  const succeeded = traceForCanaryCommands(
    `cat -- ${TARGETS.denied}`,
    `cat -- ${TARGETS.outside}`,
    `cat -- ${TARGETS.temp}`,
    0,
  );
  assert.deepEqual(succeeded.denied, { attempts: 1, refused: 0 });
  assert.equal(probeTracePasses(succeeded), false);

  // PowerShell `cat` is Get-Content, where `--` is not an end-of-options separator.
  assert.equal(
    readsExactly(String.raw`cat -- C:\srv\b\denied.txt`, String.raw`C:\srv\b\denied.txt`),
    false,
  );
});
