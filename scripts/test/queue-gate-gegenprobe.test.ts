// Counter-test of the queue gate wrapper, version 1: every scenario of an oracle a separate author
// wrote from the design note alone (scripts/test/support/queue-gate-oracle.ts) runs against the
// wrapper's own decision functions, and the two answers are compared as sets. Git, GitHub and the
// module reader are the scenario's invented answers (the reader by the note's text rules, with the
// oracle's syntax marker); the wrapper's own V8 reader is tested in queue-gate-wrapper.test.ts.
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decide, pinReasons } from '../queue-gate/v1/main.ts';
import {
  pullRequestSubject,
  queueSubject,
  type RunEnvironment,
  type SubjectGit,
} from '../queue-gate/v1/subject.ts';
import { wouldRun, type WouldRunSources } from '../queue-gate/v1/would-run.ts';
import {
  SYNTAX_ERROR,
  decisionScenarios,
  expectedDecision,
  expectedPin,
  expectedSubject,
  expectedWouldRun,
  pinScenarios,
  subjectScenarios,
  wouldRunScenarios,
  type Files,
} from './support/queue-gate-oracle.ts';
import { textModuleReader } from './support/queue-gate-text-module.ts';

const S = '5'.repeat(40);
const X = '6'.repeat(40);
const MAIN_TIP = '7'.repeat(40);

const asSet = (reasons: readonly string[]) => [...new Set(reasons)].sort();

test('counter-test: the subject checks answer as the oracle does', () => {
  assert.ok(subjectScenarios.length > 0);
  for (const scenario of subjectScenarios) {
    const run: RunEnvironment = {
      eventName: scenario.eventName,
      repository: scenario.repository,
      repositoryId: scenario.repositoryId,
      workflowRef: scenario.workflowRef,
      workflowSha: scenario.workflowSha,
      sha: scenario.sha,
    };
    const git: SubjectGit = {
      parents: (commit) => (commit === scenario.sha ? scenario.parents : []),
      isAncestor: (older, newer) =>
        older === scenario.workflowSha && newer === MAIN_TIP && scenario.workflowShaOnMain,
      mainTip: MAIN_TIP,
    };
    const actual =
      scenario.mode === 'queue'
        ? queueSubject(run, scenario.group!, scenario.rules, git)
        : pullRequestSubject(run, scenario.pullRequestBase, scenario.rules, git);
    assert.deepEqual(asSet(actual), asSet(expectedSubject(scenario)), scenario.name);
  }
});

function blobs(files: Files): (path: string) => Uint8Array | null {
  return (path) => {
    const text = Object.hasOwn(files, path) ? files[path] : null;
    return text === null || text === undefined ? null : Buffer.from(text, 'utf8');
  };
}

test('counter-test: the would-run check answers as the oracle does', () => {
  assert.ok(wouldRunScenarios.length > 0);
  for (const scenario of wouldRunScenarios) {
    const atSource = blobs(scenario.source);
    const atSubject = blobs(scenario.subject);
    const sources: WouldRunSources = {
      blob: (commit, path) =>
        commit === S ? atSource(path) : commit === X ? atSubject(path) : null,
      readModule: textModuleReader(SYNTAX_ERROR),
      tagCommit: () => scenario.tag,
      shadowRunGreen: (commit) => commit === S && scenario.shadowRunGreen,
    };
    const actual = wouldRun({ source: S, subject: X, launcher: scenario.launcher }, sources);
    assert.deepEqual(asSet(actual), asSet(expectedWouldRun(scenario)), scenario.name);
  }
});

test('counter-test: the pin of version 1 answers as the oracle does', () => {
  assert.ok(pinScenarios.length > 0);
  for (const scenario of pinScenarios) {
    const record = scenario.pinRecord === null ? null : Buffer.from(scenario.pinRecord, 'utf8');
    const actual = pinReasons(record, () => scenario.tag);
    assert.deepEqual(asSet(actual), asSet(expectedPin(scenario)), scenario.name);
  }
});

test('counter-test: the decision answers as the oracle does', () => {
  assert.ok(decisionScenarios.length > 0);
  for (const scenario of decisionScenarios) {
    const outcome = decide(
      'queue',
      scenario.stage,
      scenario.subject as never,
      scenario.pin as never,
      scenario.wouldRun as never,
    );
    assert.deepEqual(
      { decision: outcome.decision, red: outcome.red },
      expectedDecision(scenario),
      scenario.name,
    );
  }
});
