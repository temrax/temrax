import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalJson, localEvidenceStore, readGreenRecord } from '@temrax/verify';
import { reportedInGreenRun } from '../src/commands/values.ts';
import { makeHost } from './support/world.ts';

test('only the original evidence of each green test step supplies values, including mixed and older reports', async (t) => {
  const store = localEvidenceStore(join(makeHost(t).root, 'store'));
  const put = (value: unknown) => store.put(Buffer.from(canonicalJson(value)));
  const run = 'a'.repeat(32);
  const original = 'b'.repeat(32);
  const finishedAt = '2026-12-01T12:00:00Z';
  const head = 'a'.repeat(40),
    tree = 'b'.repeat(40),
    base = 'c'.repeat(40);
  const binding = {
    head,
    tree,
    base,
    package: 'EXAMPLE.1',
    contract: '1'.repeat(64),
    profile: '2'.repeat(64),
    basePlan: '3'.repeat(64),
  };
  const green = (steps: { step: string; record: string }[]) =>
    put({
      schemaVersion: 1,
      kind: 'green-record',
      binding,
      mode: 'required',
      scaffold: '4'.repeat(64),
      approval: '5'.repeat(64),
      run,
      steps,
      finishedAt,
    });
  const fresh = async (digit: string, report: string, owner = run) => {
    const step = digit.repeat(64);
    const receipt = {
      dispatch: '6'.repeat(64),
      endedAt: finishedAt,
      exit: 0,
      report,
      cases: { total: 1, passed: 1, skipped: 0, failed: 0 },
      outputs: null,
    };
    const record = await put({
      schemaVersion: 1,
      kind: 'step-record',
      run: owner,
      step,
      class: 'test',
      origin: 'fresh',
      attempt: 1,
      outcome: 'passed',
      receipt,
      original: null,
    });
    return { step, record };
  };
  const node = await fresh(
    '1',
    await store.put(
      Buffer.from('<testsuite><testcase classname="test" name="balance-after=2"/></testsuite>'),
    ),
    original,
  );
  const reused = {
    step: node.step,
    record: await put({
      schemaVersion: 1,
      kind: 'step-record',
      run,
      step: node.step,
      class: 'test',
      origin: 'reused',
      attempt: 1,
      outcome: 'passed',
      receipt: null,
      original: { run: original, record: node.record, head, tree, base },
    }),
  };
  const browser = await fresh(
    '2',
    await put({
      config: { rootDir: 'project', projects: [{ name: 'browser' }] },
      suites: [],
      errors: [],
      stats: { expected: 0, unexpected: 0, flaky: 0, skipped: 0 },
    }),
  );
  const earlier = await fresh(
    '3',
    await put({
      schemaVersion: 1,
      kind: 'command-reports',
      command: 'old',
      refusal: null,
      problems: [],
      exit: 0,
      process: { runner: 1, parent: 1, command: 1, startedAt: 0, endedAt: 1 },
      expected: 'stdout',
      reports: [],
    }),
  );
  const damaged = await fresh('4', await store.put(Buffer.from('<testsuite>')));
  const digest = await green([reused, browser, earlier, damaged]);
  assert.ok(await readGreenRecord(store, digest));
  assert.equal(await reportedInGreenRun(store, 'f'.repeat(64)), null);
  assert.deepEqual(await reportedInGreenRun(store, digest), [
    {
      step: node.step,
      command: null,
      reported: { problem: null, names: [{ name: 'balance-after', seen: ['2'], withheld: null }] },
    },
    { step: browser.step, command: null, reported: { problem: null, names: [] } },
    { step: earlier.step, command: 'old', reported: null },
    { step: damaged.step, command: null, reported: { problem: 'unreadable_values', names: [] } },
  ]);
  const custom = await fresh(
    '5',
    await store.put(
      Buffer.from(
        '<testsuites><testsuite name="custom-suite" errors="0" failures="0" skipped="0" tests="3">' +
          '<testcase classname="tests.test_order" name="test_stock"><properties><property name="balance-after" value="2"/></properties></testcase>' +
          '</testsuite></testsuites>',
      ),
    ),
  );
  assert.deepEqual(await reportedInGreenRun(store, await green([custom])), [
    {
      step: custom.step,
      command: null,
      reported: { problem: null, names: [{ name: 'balance-after', seen: ['2'], withheld: null }] },
    },
  ]);
  assert.equal(await reportedInGreenRun(store, await green([node])), null);
});
