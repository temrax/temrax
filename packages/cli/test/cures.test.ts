// Which sentence stands beside which stop. A wrong one sends a user the wrong way, so each reason is
// checked for the words that name its cure and for the ones of its neighbour.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { baseCure, runCure } from '../src/cures.ts';

const command = (failed: readonly string[], output?: string) => ({
  ...{ name: 'maven', exit: 1, failed, flaky: [], problems: [], stillRunning: [] },
  ...(output === undefined ? {} : { output }),
});
const typecheck = { step: 'typecheck', failed: [] };
const tests = { step: 'node', failed: ['adds'], details: '/state/evidence/ab/abcd' };

test('each stop of a run names its own cure, and an unknown one names none', () => {
  type Row = readonly [
    string | null,
    readonly string[],
    Parameters<typeof runCure>[2],
    RegExp | null,
    Parameters<typeof runCure>[3]?,
  ];
  const rows: readonly Row[] = [
    ['inventory_missing', ['vitest'], undefined, /^The test tool vitest is not installed/u],
    ['runner_unqualified', ['vitest'], undefined, /^The test tool vitest is not installed/u],
    // Every tool is there, so nobody is told to install one again.
    ['inventory_missing', [], undefined, /^Temrax could not list the tests/u],
    ['runner_unqualified', [], undefined, null],
    ['no_results', [], undefined, /^The run gave no test result/u],
    ['no_results', [], [command([])], /"problems" says why/u],
    ['red_evidence', [], undefined, /^A test failed: .* under "failures"/u, [typecheck, tests]],
    // No test ran, and nothing holds the message of the compiler.
    [
      'red_evidence',
      [],
      undefined,
      /^The step typecheck failed .* Run the same tool/u,
      [typecheck],
    ],
    ['red_evidence', [], [command([]), command(['adds'])], /its name stands under "failed"/u],
    ['red_evidence', [], [command([], '/state/output')], /before .* under "output" shows/u],
    ['red_evidence', [], [command([])], /before .* printed nothing/u],
    // What a green neighbour printed says nothing about the red one.
    [
      'red_evidence',
      [],
      [command([]), { ...command([], '/state/output'), exit: 0 }],
      /before .* printed nothing/u,
    ],
    ['end_unconfirmed', [], undefined, null],
    [null, [], undefined, null],
  ];
  for (const [reason, uninstalled, commands, expected, failures] of rows) {
    const cure = runCure(reason, uninstalled, commands, failures);
    const what = JSON.stringify([reason, uninstalled, commands, failures]);
    if (expected === null) assert.equal(cure, null, what);
    else assert.match(cure ?? '', expected, what);
  }
});

test('each stop at the base names what is wrong there, and an unknown one nothing', () => {
  for (const [stop, detail, expected] of [
    ['configuration_refused', { code: 'source_unavailable' }, /has no temrax\.config\.json/u],
    ['configuration_refused', { code: 'schema' }, /cannot use .* \(schema\)/u],
    ['configuration_refused', { code: 'git_failed' }, /^Git could not read the base commit/u],
    ['checks_unsupported', {}, /does not know \(checks_unsupported\)/u],
    ['format_unknown', {}, /does not know \(format_unknown\)/u],
    ['base_unresolved', {}, /no commit with the ID/u],
    ['unsafe_git_configuration', { keys: ['core.pager'] }, /Remove these settings: core\.pager/u],
  ] as const)
    assert.match(baseCure(stop, detail) ?? '', expected, stop);
  assert.equal(baseCure('head_unresolved', {}), null);
});
