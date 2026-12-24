// The plan and the gate of ci.yml: which jobs a run owes, and when `ci-gate` is green. The GitHub
// answers are invented; no network, no Git. The workflow itself: ci-workflow.test.ts.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  OBLIGATIONS,
  judge,
  readContract,
  needsGitleaks,
  testGitleaksOutput,
  testMatrixOutput,
  windowsMatrixOutput,
  windowsPartsOutput,
  type Contract,
  type Obligation,
} from '../ci/gate.ts';
import {
  PlanRefused,
  admit,
  outputLines,
  plan,
  type PlanInput,
  type PlanSources,
} from '../ci/plan.ts';
import { queueProblem } from '../ci/queue-rules.ts';
import type { RepositoryTree } from '../ci/select.ts';
import { linuxFiles } from '../ci/linux-part.ts';
import { UNKNOWN_MS } from '../ci/test-parts.ts';

const SHA = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const BASE = 'c'.repeat(40);
const REPOSITORY_ID = 1101;
const AUDIT = { repositoryId: REPOSITORY_ID, stage: 'observing' } as const;

const WINDOWS = ['windows-test-part', 'windows-proof'];
/** A product change in a group whose Linux tests, format and types the queue verifier runs. */
const BESIDE_VERIFIER = ['secrets', ...WINDOWS];
const NOT_WINDOWS = OBLIGATIONS.filter((name) => !WINDOWS.includes(name));
/** Changes that can alter a Windows result, or that no rule places, and one that cannot. */
const ON_WINDOWS = [
  [],
  ['mystery.bin'],
  ['pnpm-lock.yaml'],
  ['packages/toy/src/toy.ts'],
  ['scripts/windows-proof/run.ts'],
];
const TEXT = ['docs/glossary.md'];
const PRODUCT = ['packages/toy/src/toy.ts'];

const QUEUE_RULES = [
  { type: 'pull_request', parameters: {} },
  { type: 'merge_queue', parameters: { merge_method: 'SQUASH' } },
  {
    type: 'required_status_checks',
    parameters: { required_status_checks: [{ context: 'ci-gate', integration_id: 15368 }] },
  },
];

/** An invented tree: a glossary with its contract test, a package and an unrelated one. */
const TEXTS: Readonly<Record<string, string>> = {
  'docs/glossary.md': '# Glossary',
  'test/glossary.test.mjs': "readFileSync('../docs/glossary.md')",
  'packages/toy/src/toy.ts': '',
  'packages/toy/src/windows/job.ts': '',
  'packages/toy/test/toy.test.ts': "import '../src/toy.ts'; import '../src/windows/job.ts';",
  'packages/far/test/far.test.ts': '',
  'scripts/test/checked-gh.test.ts': '',
  'scripts/ci/linux-times.json': '{"test/glossary.test.mjs":80}',
  // The head names both checks. Only the base may leave them to the verifier.
  'temrax.config.json':
    '{"schemaVersion":9,"evidence":{"stack":{"checks":["typecheck","format"]}},"delivery":{"stages":[]}}',
};
const TREE: RepositoryTree = {
  files: Object.keys(TEXTS),
  read: (path) => TEXTS[path] ?? '',
};
const LINUX_SUITE = [
  'packages/far/test/far.test.ts',
  'packages/toy/test/toy.test.ts',
  'scripts/test/checked-gh.test.ts',
  'test/glossary.test.mjs',
];
const WINDOWS_SUITE = LINUX_SUITE.slice(0, 2);

/** The configuration of the protected base: which verifier it requires, and what that checks. */
function baseConfiguration(
  options: { verify?: string; queue?: string; mode?: string; checks?: readonly string[] } = {},
): string {
  const { verify = 'required', queue = 'required', mode = 'single-user' } = options;
  return JSON.stringify({
    schemaVersion: 9,
    operation: { mode },
    evidence: { stack: { checks: options.checks ?? ['typecheck', 'format'] } },
    delivery: {
      stages: [
        { component: 'queue-gate', stage: queue },
        { component: 'verify', stage: verify },
      ],
    },
  });
}

const LEGACY_RULES = [
  {
    type: 'required_status_checks',
    parameters: { required_status_checks: [{ context: 'static' }, { context: 'test (26)' }] },
  },
];

function sources(
  options: {
    rules?: unknown;
    pullRequest?: unknown;
    /** The change set; undefined means Git could not tell. */
    changes?: readonly string[];
    /** The protected base; unset means one without the queue verifier. */
    base?: string;
    versionOnly?: boolean;
  } = {},
): PlanSources & { readonly asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    rulesOfMain: async () => {
      asked.push('rules');
      return options.rules ?? QUEUE_RULES;
    },
    pullRequest: async (number) => {
      asked.push(`pull ${number}`);
      return (
        options.pullRequest ?? {
          number: 7,
          state: 'open',
          draft: false,
          head: { sha: HEAD },
          base: { ref: 'main' },
        }
      );
    },
    ...(options.versionOnly ? { versionOnly: async () => true } : {}),
    baseConfiguration: (base) => {
      assert.equal(base, BASE);
      return options.base ?? '{"schemaVersion":1}';
    },
    changedPaths: async (base, head) => {
      asked.push(`changes ${base.slice(0, 1)}..${head.slice(0, 1)}`);
      return options.changes;
    },
    tree: () => TREE,
  };
}

function pullRequestEvent(overrides: Record<string, unknown> = {}): PlanInput {
  return {
    eventName: 'pull_request',
    sha: SHA,
    repositoryId: REPOSITORY_ID,
    event: {
      pull_request: {
        number: 7,
        draft: false,
        head: { sha: HEAD },
        base: { sha: BASE, ref: 'main' },
      },
    },
    ...overrides,
  };
}

function mergeGroupEvent(group: Record<string, unknown> = {}): PlanInput {
  return {
    eventName: 'merge_group',
    sha: SHA,
    repositoryId: REPOSITORY_ID,
    event: {
      merge_group: { head_sha: SHA, base_sha: BASE, base_ref: 'refs/heads/main', ...group },
    },
  };
}

function requiredJobs(contract: Contract): Obligation[] {
  return OBLIGATIONS.filter((name) => contract.jobs[name]);
}

/** The `needs` context of the gate job as GitHub would give it. */
function needsOf(
  contract: Contract | null,
  results: Partial<Record<Obligation, string>> = {},
  plan: Record<string, unknown> = {},
): Record<string, unknown> {
  const outputs: Record<string, string> = {};
  if (contract !== null)
    // GitHub leaves an output with an empty value out of the needs context.
    for (const line of outputLines(contract)) {
      const at = line.indexOf('=');
      if (at < line.length - 1) outputs[line.slice(0, at)] = line.slice(at + 1);
    }
  const needs: Record<string, unknown> = { plan: { result: 'success', outputs, ...plan } };
  for (const name of OBLIGATIONS)
    needs[name] = {
      result: results[name] ?? (contract?.jobs[name] ? 'success' : 'skipped'),
      outputs: {},
    };
  return needs;
}

function gate(needs: Record<string, unknown>, event: string, sha = SHA) {
  return judge(JSON.stringify(needs), event, sha);
}

// ---- Plan ----------------------------------------------------------------------------------

test('plan: a merge group without the queue verifier runs everything here', async () => {
  for (const changes of [undefined, ...ON_WINDOWS]) {
    const seen = sources({ ...(changes === undefined ? {} : { changes }) });
    const contract = await plan(mergeGroupEvent(), seen);
    assert.deepEqual(requiredJobs(contract), [...OBLIGATIONS], JSON.stringify(changes));
    assert.equal(contract.admission, null);
    assert.deepEqual(contract.linuxParts?.flat().sort(), LINUX_SUITE);
    assert.deepEqual(contract.windowsParts?.flat().sort(), WINDOWS_SUITE);
    assert.equal(contract.typecheck, true);
    assert.deepEqual(seen.asked, ['changes c..a']);
    // A plan writes every output, each with an explicit value.
    const names = outputLines(contract).map((line) => line.slice(0, line.indexOf('=')));
    assert.deepEqual(names, [
      'contract',
      ...OBLIGATIONS,
      'test-matrix',
      'test-gitleaks',
      'windows-parts',
      'windows-matrix',
      'typecheck',
    ]);
    for (const name of OBLIGATIONS) assert.ok(outputLines(contract).includes(`${name}=true`));
    assert.ok(outputLines(contract).includes('test-gitleaks=true'));
  }
  // Even with a base that requires the verifier, an unreadable change set could be a repair.
  const unreadable = await plan(mergeGroupEvent(), sources({ base: baseConfiguration() }));
  assert.deepEqual(requiredJobs(unreadable), [...OBLIGATIONS]);
  // The full Linux suite stays, whatever changed. Only Windows follows the change.
  const text = await plan(mergeGroupEvent(), sources({ changes: TEXT }));
  assert.deepEqual(requiredJobs(text), NOT_WINDOWS);
  assert.deepEqual(text.linuxParts?.flat().sort(), LINUX_SUITE);
  assert.deepEqual(gate(needsOf(text), 'merge_group').problems, []);
});

test('plan: beside the queue verifier a merge group runs the secret scan, and all of Windows where it can matter', async () => {
  for (const changes of ON_WINDOWS) {
    const contract = await plan(mergeGroupEvent(), sources({ changes, base: baseConfiguration() }));
    assert.deepEqual(requiredJobs(contract), BESIDE_VERIFIER, JSON.stringify(changes));
    assert.deepEqual(contract.windowsParts?.flat().sort(), WINDOWS_SUITE);
    assert.equal(contract.linuxParts, null);
    assert.deepEqual(gate(needsOf(contract), 'merge_group').problems, []);
  }
  const text = await plan(mergeGroupEvent(), sources({ changes: TEXT, base: baseConfiguration() }));
  assert.deepEqual(requiredJobs(text), ['secrets']);
  assert.match(text.reasons.join(), /no changed path can alter a Windows result/);
  assert.deepEqual(gate(needsOf(text), 'merge_group').problems, []);
  // The verifier checks what the protected base names. A check it drops comes back here.
  for (const checks of [[], ['typecheck'], ['format'], ['lint', 'format']]) {
    const contract = await plan(
      mergeGroupEvent(),
      sources({ changes: PRODUCT, base: baseConfiguration({ checks }) }),
    );
    assert.deepEqual(requiredJobs(contract), ['static', ...BESIDE_VERIFIER], checks.join());
    assert.equal(contract.typecheck, true);
    assert.deepEqual(gate(needsOf(contract), 'merge_group').problems, []);
  }
});

test('plan and gate: a change of the test side alone runs the tests that read it on Windows, the measured times none', async () => {
  const TOY_TEST = 'packages/toy/test/toy.test.ts';
  const TIMES = 'scripts/ci/windows-times.json';
  const group = (changes: readonly string[], base: string | undefined = baseConfiguration()) =>
    plan(mergeGroupEvent(), sources({ changes, ...(base === undefined ? {} : { base }) }));

  const selected = await group([TOY_TEST, 'docs/glossary.md', TIMES]);
  assert.deepEqual(requiredJobs(selected), ['secrets', 'windows-test-part']);
  assert.equal(selected.windowsSelected, true);
  assert.deepEqual(selected.windowsParts, [[TOY_TEST]]);
  assert.ok(outputLines(selected).includes('windows-selected=true'));
  assert.match(selected.reasons.join(), /Windows runs 1 test file\(s\) that read the change/);
  assert.deepEqual(gate(needsOf(selected), 'merge_group').problems, []);
  // Without the verifier CI still owes all of Linux; Windows follows the change alone.
  const alone = await plan(mergeGroupEvent(), sources({ changes: [TOY_TEST] }));
  assert.deepEqual(requiredJobs(alone), [...NOT_WINDOWS, 'windows-test-part']);
  assert.deepEqual(alone.linuxParts?.flat().sort(), LINUX_SUITE);
  assert.deepEqual(gate(needsOf(alone), 'merge_group').problems, []);
  // The mark relaxes nothing on Linux: its runner still refuses a list short of the checkout.
  assert.equal(alone.windowsSelected, true);
  assert.throws(
    () => linuxFiles({ ...alone, linuxParts: [[LINUX_SUITE[0]!]] }, 1, LINUX_SUITE),
    /in no part/,
  );
  // The selected files are dealt by their measured times: one long file and three short ones
  // share a part, where the same four unmeasured take two.
  const measured = (changes: readonly string[], added: readonly string[], times: object) =>
    plan(mergeGroupEvent(), {
      ...sources({ changes, base: baseConfiguration() }),
      tree: () => ({
        files: [...TREE.files, ...added, TIMES],
        read: (path) => (path === TIMES ? JSON.stringify(times) : (TEXTS[path] ?? '')),
      }),
    });
  const four = Array.from({ length: 4 }, (_, at) => `packages/toy/test/dealt-${at}.test.ts`);
  const heavy = Object.fromEntries(four.map((file, at) => [file, at === 0 ? 300_000 : 1_000]));
  assert.deepEqual((await measured(four, four, heavy)).windowsParts, [four]);
  assert.equal((await measured(four, four, {})).windowsParts?.length, 2);

  const times = await group([TIMES, 'scripts/ci/linux-times.json']);
  assert.deepEqual(requiredJobs(times), ['secrets']);
  assert.equal(times.windowsParts, null);
  assert.equal(times.windowsSelected, undefined);
  assert.match(times.reasons.join(), /No Windows: only the measured test times changed/);
  assert.ok(!outputLines(times).some((line) => line.startsWith('windows-selected')));
  assert.deepEqual(gate(needsOf(times), 'merge_group').problems, []);
  // Without the verifier the measured times still owe the whole Linux share, and no Windows.
  const timesAlone = await plan(mergeGroupEvent(), sources({ changes: [TIMES] }));
  assert.deepEqual(requiredJobs(timesAlone), NOT_WINDOWS);
  assert.deepEqual(timesAlone.linuxParts?.flat().sort(), LINUX_SUITE);
  assert.deepEqual(gate(needsOf(timesAlone), 'merge_group').problems, []);

  // A product path beside the test side, or another file of scripts/ci/, keeps the full suite.
  for (const changes of [
    [TOY_TEST, ...PRODUCT],
    [TIMES, 'scripts/ci/test-parts.ts'],
    [TOY_TEST, 'mystery.bin'],
  ]) {
    const full = await group(changes);
    assert.deepEqual(requiredJobs(full), BESIDE_VERIFIER, changes.join());
    assert.equal(full.windowsSelected, undefined);
    assert.deepEqual(full.windowsParts?.flat().sort(), WINDOWS_SUITE);
    assert.match(full.reasons.join(), /Full Windows suite: /);
  }
  const product = await group(PRODUCT);
  assert.match(
    product.reasons.join(),
    /The change reaches 1 of 2 test files, 50 % of the measured time/,
  );
  // The share follows the measured times, and the measurement changes nothing that runs.
  const weighed = await measured(PRODUCT, [], {
    'packages/toy/test/toy.test.ts': 300,
    'packages/far/test/far.test.ts': 100,
  });
  assert.match(
    weighed.reasons.join(),
    /The change reaches 1 of 2 test files, 75 % of the measured/,
  );
  assert.deepEqual(requiredJobs(weighed), BESIDE_VERIFIER);
  assert.deepEqual(weighed.windowsParts?.flat().sort(), WINDOWS_SUITE);

  // The gate holds a selection to its form: a merge group, the test parts, no proof, and the output.
  const red = (contract: Contract, event = 'merge_group') =>
    gate(needsOf(contract), event).problems.join('\n');
  const withProof = { ...selected, jobs: { ...selected.jobs, 'windows-proof': true } };
  assert.match(red(withProof), /selects its Windows tests, and then without the proof/);
  const unmarked: Contract = { ...selected };
  delete (unmarked as { windowsSelected?: true }).windowsSelected;
  assert.match(red(unmarked), /both Windows jobs or neither/);
  const noParts = {
    ...selected,
    windowsParts: null,
    jobs: { ...selected.jobs, 'windows-test-part': false },
  };
  assert.match(red(noParts), /selects its Windows tests/);
  assert.match(red({ ...product, windowsSelected: true }), /selects its Windows tests/);
  const pullRequest = await plan(
    pullRequestEvent(),
    sources({ changes: ['packages/toy/src/windows/job.ts'] }),
  );
  assert.match(
    red({ ...pullRequest, windowsSelected: true }, 'pull_request'),
    /only a merge group selects/,
  );
  const silent = needsOf(selected);
  delete (silent.plan as { outputs: Record<string, string> }).outputs['windows-selected'];
  assert.match(gate(silent, 'merge_group').problems.join(), /windows-selected disagrees/);
  const loud = needsOf(product);
  (loud.plan as { outputs: Record<string, string> }).outputs['windows-selected'] = 'true';
  assert.match(gate(loud, 'merge_group').problems.join(), /windows-selected disagrees/);
  assert.match(
    readContract(JSON.stringify({ ...selected, windowsSelected: false })) as string,
    /exactly the contract fields/,
  );
});

test('plan to runner: the part script takes a selection only from a plan that marks it, and a short full plan never', async () => {
  // The outputs of a real plan, handed to the part script as ci.yml maps them.
  const outputOf = (contract: Contract, name: string) =>
    outputLines(contract)
      .find((line) => line.startsWith(name + '='))
      ?.slice(name.length + 1) ?? '';
  const folder = mkdtempSync(path.join(tmpdir(), 'plan-to-runner-'));
  try {
    for (const file of WINDOWS_SUITE) {
      mkdirSync(path.join(folder, path.dirname(file)), { recursive: true });
      writeFileSync(path.join(folder, file), '');
    }
    const script = path.resolve(import.meta.dirname, '..', 'ci', 'windows-parts.ts');
    const part = (parts: string, selected: string) =>
      spawnSync(process.execPath, [script, 'part', '1'], {
        cwd: folder,
        encoding: 'utf8',
        env: {
          ...process.env,
          GITHUB_EVENT_NAME: 'merge_group',
          WINDOWS_PARTS: parts,
          WINDOWS_SELECTED: selected,
        },
      });
    const toy = 'packages/toy/test/toy.test.ts';
    const selected = await plan(
      mergeGroupEvent(),
      sources({ changes: [toy], base: baseConfiguration() }),
    );
    const ran = part(outputOf(selected, 'windows-parts'), outputOf(selected, 'windows-selected'));
    assert.deepEqual([ran.status, ran.stdout], [0, toy + '\n']);
    // The same list without the mark of its plan is a short full plan.
    const unmarked = part(outputOf(selected, 'windows-parts'), '');
    assert.notEqual(unmarked.status, 0);
    assert.match(unmarked.stderr, /in no part/);
    // A full plan runs as it is, and with one file removed from its list it does not.
    const full = await plan(
      mergeGroupEvent(),
      sources({ changes: PRODUCT, base: baseConfiguration() }),
    );
    assert.equal(outputOf(full, 'windows-selected'), '');
    assert.equal(part(outputOf(full, 'windows-parts'), '').status, 0);
    const short = (JSON.parse(outputOf(full, 'windows-parts')) as string[][])
      .map((files) => files.filter((file) => file !== toy))
      .filter((files) => files.length > 0);
    const lost = part(JSON.stringify(short), outputOf(full, 'windows-selected'));
    assert.notEqual(lost.status, 0);
    assert.match(lost.stderr, /in no part/);
    // A marked list is still held to its files: one that is missing, one in two parts.
    const missing = part(JSON.stringify([['packages/toy/test/gone.test.ts']]), 'true');
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /is not a test file of the suite/);
    const twice = part(JSON.stringify([[toy], [toy]]), 'true');
    assert.notEqual(twice.status, 0);
    assert.match(twice.stderr, /is in parts 1 and 2/);
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
});

test('plan: a version change runs the release preflight in the group and nothing on the pull request', async () => {
  const release = {
    changes: ['packages/cli/package.json'],
    base: baseConfiguration(),
    versionOnly: true,
  };
  const group = await plan(mergeGroupEvent(), sources(release));
  assert.deepEqual(requiredJobs(group), ['static', 'secrets']);
  assert.equal(group.typecheck, false);
  assert.deepEqual(gate(needsOf(group), 'merge_group').problems, []);
  const admission = await plan(pullRequestEvent(), sources(release));
  assert.deepEqual(requiredJobs(admission), []);
  assert.deepEqual(gate(needsOf(admission), 'pull_request').problems, []);
  // Neither run may claim the shortcut without the mark, or add the mark to a longer run.
  for (const [contract, event] of [
    [group, 'merge_group'],
    [admission, 'pull_request'],
  ] as const) {
    const unmarked: Record<string, unknown> = { ...contract };
    delete unmarked.versionOnly;
    assert.equal(gate(needsOf(unmarked as unknown as Contract), event).passed, false, event);
    const longer = { ...contract, jobs: { ...contract.jobs, 'windows-proof': true } };
    assert.match(gate(needsOf(longer), event).problems.join(), /adds windows-proof/);
  }
});

test('plan: a merge group for another branch or another commit is refused', async () => {
  await assert.rejects(
    plan(mergeGroupEvent({ base_ref: 'refs/heads/other' }), sources()),
    PlanRefused,
  );
  await assert.rejects(plan(mergeGroupEvent({ head_sha: HEAD }), sources()), PlanRefused);
  await assert.rejects(plan(mergeGroupEvent({ base_sha: 'short' }), sources()), PlanRefused);
  await assert.rejects(plan({ ...mergeGroupEvent(), event: {} }, sources()), PlanRefused);
});

test('plan: a pull request checks format, types and the tests near its change, on Linux', async () => {
  const seen = sources({ changes: PRODUCT });
  const contract = await plan(pullRequestEvent(), seen);
  assert.deepEqual(contract.admission?.admitted, true);
  assert.deepEqual(requiredJobs(contract), ['static', 'test-part']);
  assert.deepEqual(contract.linuxParts, [['packages/toy/test/toy.test.ts']]);
  assert.equal(contract.typecheck, true);
  assert.deepEqual(JSON.parse(testMatrixOutput(contract)), { line: ['26'], part: [1], parts: [1] });
  assert.deepEqual(seen.asked, ['rules', 'pull 7', 'changes c..a']);
  assert.match(contract.reasons.join('\n'), /1 changed path\(s\) select 1 test file/);

  const windows = await plan(
    pullRequestEvent(),
    sources({ changes: ['packages/toy/src/windows/job.ts'] }),
  );
  assert.deepEqual(requiredJobs(windows), ['static', 'test-part', ...WINDOWS]);
  assert.deepEqual(windows.windowsParts, [['packages/toy/test/toy.test.ts']]);
  const proof = await plan(
    pullRequestEvent(),
    sources({ changes: ['scripts/windows-proof/run.ts'] }),
  );
  assert.deepEqual(requiredJobs(proof), ['static', 'windows-proof']);
  const nothingReadsIt = await plan(pullRequestEvent(), sources({ changes: ['mystery.bin'] }));
  assert.deepEqual(requiredJobs(nothingReadsIt), ['static']);
  for (const admitted of [contract, windows, proof, nothingReadsIt])
    assert.deepEqual(gate(needsOf(admitted), 'pull_request').problems, []);

  // Without a change set there is no selection to stand for the head.
  await assert.rejects(plan(pullRequestEvent(), sources()), /change set is unreadable/);
  const shortBase = pullRequestEvent();
  (shortBase.event as { pull_request: { base: { sha: string } } }).pull_request.base.sha = 'short';
  await assert.rejects(plan(shortBase, sources({ changes: PRODUCT })), PlanRefused);
});

test('plan: without a proven queue ruleset a pull request run is refused, so nothing is admitted', async () => {
  const unproven: unknown[] = [
    LEGACY_RULES,
    QUEUE_RULES.filter((rule) => rule.type !== 'merge_queue'),
    [...QUEUE_RULES, ...LEGACY_RULES],
    QUEUE_RULES.filter((rule) => rule.type !== 'required_status_checks'),
    [...QUEUE_RULES, { type: 'required_status_checks', parameters: {} }],
    [...QUEUE_RULES, { parameters: {} }],
    Array.from({ length: 100 }, () => QUEUE_RULES[1]),
    { rules: QUEUE_RULES },
  ];
  for (const rules of unproven) {
    assert.notEqual(queueProblem(rules, AUDIT), undefined);
    await assert.rejects(plan(pullRequestEvent(), sources({ rules })), PlanRefused);
  }
  assert.equal(queueProblem(QUEUE_RULES, AUDIT), undefined);
});

test('admission: only an open, ready pull request into main at the head of the run', () => {
  const event = { number: 7, headSha: HEAD, baseSha: BASE };
  const current = {
    number: 7,
    state: 'open',
    draft: false,
    head: { sha: HEAD },
    base: { ref: 'main' },
  };
  assert.equal(admit(current, event).admitted, true);
  for (const answer of [
    { ...current, head: { sha: SHA } },
    { ...current, draft: true },
    { ...current, state: 'closed' },
    { ...current, base: { ref: 'release' } },
    { ...current, number: 8 },
    { ...current, draft: undefined },
    null,
  ])
    assert.equal(admit(answer, event).admitted, false, JSON.stringify(answer));
});

test('plan: drafts, unknown events and short commits are refused', async () => {
  const draft = pullRequestEvent();
  (draft.event as { pull_request: { draft: boolean } }).pull_request.draft = true;
  await assert.rejects(plan(draft, sources()), PlanRefused);
  for (const eventName of ['repository_dispatch', 'push'])
    await assert.rejects(plan({ ...pullRequestEvent(), eventName }, sources()), PlanRefused);
  await assert.rejects(plan({ ...mergeGroupEvent(), sha: 'abc' }, sources()), PlanRefused);
});

// ---- Gate ----------------------------------------------------------------------------------

test('gate: every planned obligation succeeded, the rest skipped: green', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  const verdict = gate(needsOf(contract), 'merge_group');
  assert.deepEqual(verdict.problems, []);
  assert.equal(verdict.passed, true);
  assert.match(verdict.meaning, /merge group/);
});

test('gate: a failed, cancelled or skipped required job is red', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  for (const result of ['failure', 'cancelled', 'skipped'])
    for (const name of requiredJobs(contract)) {
      const verdict = gate(needsOf(contract, { [name]: result }), 'merge_group');
      assert.equal(verdict.passed, false, `${name} ${result}`);
      assert.ok(verdict.problems.includes(`required job ${name} is ${result}`));
    }
});

test('gate: a job that ran though the plan did not require it is red', async () => {
  const contract = await plan(pullRequestEvent(), sources({ changes: PRODUCT }));
  const verdict = gate(needsOf(contract, { 'windows-proof': 'success' }), 'pull_request');
  assert.equal(verdict.passed, false);
});

test('gate: a failed, cancelled or silent planner is red', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  for (const result of ['failure', 'cancelled', 'skipped']) {
    assert.equal(gate(needsOf(null, {}, { result }), 'merge_group').passed, false, result);
    // A plan job that wrote its outputs and failed afterwards is red too.
    const verdict = gate(needsOf(contract, {}, { result }), 'merge_group');
    assert.deepEqual(verdict.problems, [`the planner did not succeed (${result})`]);
  }
  assert.match(gate(needsOf(null), 'merge_group').problems[0] ?? '', /no contract/);
});

test('gate: a plan for another commit or event is red', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  assert.equal(gate(needsOf(contract), 'merge_group', HEAD).passed, false);
  assert.equal(gate(needsOf(contract), 'pull_request').passed, false);
  assert.match(
    readContract(JSON.stringify({ ...contract, event: 'push' })) as string,
    /unknown event/,
    'the gate does not decide pushes',
  );
  for (const old of [
    { ...contract, version: 5 },
    { ...contract, linuxTests: null },
    { ...contract, mode: null },
  ])
    assert.equal(typeof readContract(JSON.stringify(old)), 'string', 'an older contract is red');
});

test('gate: an unknown or missing obligation, or one below what the event owes, is red', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  const unknown = { ...contract, jobs: { ...contract.jobs, 'lint-extra': true } };
  assert.match(readContract(JSON.stringify(unknown)) as string, /unknown obligation: lint-extra/);
  const missing = { ...contract, jobs: { ...contract.jobs } } as Record<string, unknown>;
  delete (missing.jobs as Record<string, unknown>)['windows-proof'];
  assert.match(
    readContract(JSON.stringify(missing)) as string,
    /misses the obligation windows-proof/,
  );
  // A plan that leaves out one job contradicts the event, even with matching job outputs. With
  // Linux in CI its whole share is owed, beside the verifier the secret scan. Windows is one piece.
  const beside = await plan(
    mergeGroupEvent(),
    sources({ changes: PRODUCT, base: baseConfiguration() }),
  );
  for (const [whole, owed] of [
    [contract, OBLIGATIONS.filter((name) => name !== 'test-part')],
    [beside, BESIDE_VERIFIER as readonly Obligation[]],
  ] as const)
    for (const name of owed) {
      const narrowed: Contract = {
        ...whole,
        typecheck: name === 'static' ? false : whole.typecheck,
        windowsParts: name === 'windows-test-part' ? null : whole.windowsParts,
        jobs: { ...whole.jobs, [name]: false },
      };
      const verdict = gate(needsOf(narrowed), 'merge_group');
      assert.equal(verdict.passed, false);
      assert.match(
        verdict.problems.join('\n'),
        WINDOWS.includes(name) ? /both Windows jobs or neither/ : new RegExp(`leaves out ${name}`),
      );
    }
  // Leaving Linux to the verifier takes its Docker and Python tests along: half of it is no plan.
  const half = { ...contract, linuxParts: null, jobs: { ...contract.jobs, 'test-part': false } };
  assert.match(gate(needsOf(half), 'merge_group').problems.join(), /adds resources-docker/);
  // A plan whose job outputs disagree with its contract is red.
  const needs = needsOf(beside);
  (needs.plan as { outputs: Record<string, string> }).outputs.static = 'true';
  needs.static = { result: 'success' };
  assert.equal(gate(needs, 'merge_group').passed, false);
});

test('gate: a job it does not know, or a missing one, is red', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  assert.equal(
    gate({ ...needsOf(contract), extra: { result: 'success' } }, 'merge_group').passed,
    false,
  );
  const without = needsOf(contract);
  delete without['windows-proof'];
  assert.equal(gate(without, 'merge_group').passed, false);
  assert.equal(judge('not json', 'merge_group', SHA).passed, false);
});

test('gate: every selected check is required for admission, and static always', async () => {
  const contract = await plan(
    pullRequestEvent(),
    sources({ changes: ['packages/toy/src/windows/job.ts'] }),
  );
  const verdict = gate(needsOf(contract), 'pull_request');
  assert.equal(verdict.passed, true);
  assert.match(verdict.meaning, /the merge group runs the full suite/);
  for (const job of ['static', 'test-part', ...WINDOWS])
    for (const result of ['failure', 'cancelled', 'skipped'])
      assert.equal(gate(needsOf(contract, { [job]: result }), 'pull_request').passed, false);
  const withoutStatic = {
    ...contract,
    typecheck: false,
    jobs: { ...contract.jobs, static: false },
  };
  assert.match(gate(needsOf(withoutStatic), 'pull_request').problems.join(), /leaves out static/);
  const refused = await plan(
    pullRequestEvent(),
    sources({
      changes: PRODUCT,
      pullRequest: {
        number: 7,
        state: 'open',
        draft: false,
        head: { sha: SHA },
        base: { ref: 'main' },
      },
    }),
  );
  assert.equal(gate(needsOf(refused), 'pull_request').passed, false);
  assert.deepEqual(requiredJobs(refused), []);
  // A pull request plan cannot claim group jobs, and only it carries an admission.
  assert.equal(gate(needsOf({ ...contract, admission: null }), 'pull_request').passed, false);
  const withJob = { ...contract, jobs: { ...contract.jobs, secrets: true } };
  assert.match(gate(needsOf(withJob), 'pull_request').problems.join('\n'), /adds secrets/);
  const group = await plan(mergeGroupEvent(), sources());
  assert.equal(
    gate(needsOf({ ...group, admission: { admitted: true, reason: 'x' } }), 'merge_group').passed,
    false,
  );
});

test('plan and gate: only a pull request of Markdown alone skips the type check, and the outputs must agree', async () => {
  const prose = await plan(
    pullRequestEvent(),
    sources({ changes: ['docs/glossary.md', 'packages/toy/README.md'] }),
  );
  assert.equal(prose.typecheck, false);
  assert.ok(prose.jobs.static, 'static still checks the format');
  assert.deepEqual(gate(needsOf(prose), 'pull_request').problems, []);
  for (const output of ['typecheck', 'test-gitleaks']) {
    const needs = needsOf(prose);
    const outputs = (needs.plan as { outputs: Record<string, string> }).outputs;
    outputs[output] = outputs[output] === 'true' ? 'false' : 'true';
    assert.equal(gate(needs, 'pull_request').passed, false, output);
  }
  const group = await plan(mergeGroupEvent(), sources({ changes: ['docs/glossary.md'] }));
  assert.equal(group.typecheck, true);
  assert.match(
    gate(needsOf({ ...group, typecheck: false }), 'merge_group').problems.join(),
    /leaves out the type check/,
  );
  const needs = needsOf(group);
  (needs.plan as { outputs: Record<string, string> }).outputs.typecheck = 'false';
  assert.equal(gate(needs, 'merge_group').passed, false, 'a dropped type check is red');
  const beside = await plan(
    mergeGroupEvent(),
    sources({ changes: PRODUCT, base: baseConfiguration() }),
  );
  assert.match(
    gate(needsOf({ ...beside, typecheck: true }), 'merge_group').problems.join('\n'),
    /type check but static does not run it/,
  );
});

test('gate: gitleaks is installed exactly for a run with a test that needs it', async () => {
  const text = await plan(pullRequestEvent(), sources({ changes: ['docs/glossary.md'] }));
  assert.equal(testGitleaksOutput(text), 'false');
  for (const file of [
    '.githooks/test/hooks.test.ts',
    'scripts/test/bootstrap-hooks.test.ts',
    'scripts/test/checked-gh.test.ts',
  ])
    assert.equal(testGitleaksOutput({ ...text, linuxParts: [[file]] }), 'true', file);
  assert.equal(testGitleaksOutput({ ...text, linuxParts: null }), 'false');
  assert.equal(needsGitleaks('scripts/test/checked-gh.test.ts.bak'), false);
  assert.equal(needsGitleaks('x/.githooks/test/a.test.ts'), false);
});

test('gate: a selected run is green only when its matrix matches the contract', async () => {
  const contract = await plan(pullRequestEvent(), sources({ changes: ['docs/glossary.md'] }));
  assert.deepEqual(contract.linuxParts, [['test/glossary.test.mjs']]);
  assert.deepEqual(gate(needsOf(contract), 'pull_request').problems, []);
  for (const matrix of ['', '{"line":["26"],"part":[],"parts":[0]}']) {
    const needs = needsOf(contract);
    (needs.plan as { outputs: Record<string, string> }).outputs['test-matrix'] = matrix;
    assert.equal(gate(needs, 'pull_request').passed, false, matrix);
  }
  assert.equal(gate(needsOf(contract, { 'test-part': 'skipped' }), 'pull_request').passed, false);
});

test('gate: Linux parts must be disjoint sorted lists of test files, and only with test-part', async () => {
  const contract = await plan(pullRequestEvent(), sources({ changes: ['docs/glossary.md'] }));
  for (const linuxParts of [
    [],
    [[]],
    [['test/b.test.mjs', 'test/a.test.mjs']],
    [['test/a.test.mjs'], ['test/a.test.mjs']],
    [['../outside.test.mjs']],
    [['test/../x.test.mjs']],
    [['docs/glossary.md']],
    [['test/a b.test.mjs']],
    [[7]],
    Array.from({ length: 9 }, (_, at) => [`test/${at}.test.mjs`]),
    'test/a.test.mjs',
  ])
    assert.match(
      readContract(JSON.stringify({ ...contract, linuxParts })) as string,
      /Linux parts/,
      JSON.stringify(linuxParts),
    );
  for (const broken of [
    { ...contract, jobs: { ...contract.jobs, 'test-part': false } },
    { ...contract, linuxParts: null },
  ])
    assert.match(
      gate(needsOf(broken), 'pull_request').problems.join('\n'),
      /Linux parts exactly when it requires test-part/,
    );
});

// Comparing a sorted list (with repetitions) to the inventory catches both omissions and overlap.
function assertPartition(parts: readonly (readonly string[])[], expected: readonly string[]) {
  assert.deepEqual(parts.flat().sort(), [...expected].sort());
}

test('Linux: a group covers the whole checkout, a pull request the selection, once per file', async () => {
  const seen = { changes: ['docs/glossary.md'] };
  for (const [contract, expected, lines] of [
    [await plan(mergeGroupEvent(), sources(seen)), LINUX_SUITE, ['24.12', '26']],
    [await plan(pullRequestEvent(), sources(seen)), ['test/glossary.test.mjs'], ['26']],
  ] as const) {
    const matrix = JSON.parse(testMatrixOutput(contract));
    assert.deepEqual(matrix.line, lines);
    const parts = matrix.part.map((n: number) => linuxFiles(contract, n, LINUX_SUITE));
    assertPartition(parts, expected);
    // The checkout lacks a planned file, or the plan has no such part.
    assert.throws(() => linuxFiles(contract, 1, LINUX_SUITE.slice(0, -1)), /not a test file/);
    for (const part of [0, parts.length + 1, 1.5, Number.NaN])
      assert.throws(() => linuxFiles(contract, part, LINUX_SUITE), /no part/);
  }
});

test('Linux: a group whose parts miss a file of the checkout or overlap runs nothing', async () => {
  const contract = await plan(mergeGroupEvent(), sources());
  const a = 'test/a.test.mjs';
  const b = 'test/b.test.mjs';
  const c = 'test/c.test.mjs';
  const suite = [a, b, c];
  assert.deepEqual(linuxFiles({ ...contract, linuxParts: [[a, b], [c]] }, 1, suite), [a, b]);
  for (const linuxParts of [
    [[a], [c]],
    [
      [a, b],
      [b, c],
    ],
  ]) {
    assert.throws(() => assertPartition(linuxParts, suite));
    assert.throws(() => linuxFiles({ ...contract, linuxParts }, 1, suite), /partition/);
  }
  assert.throws(() => linuxFiles({ ...contract, linuxParts: null }, 1, suite), /partition/);
});

test('Linux: a file without a weight counts as UNKNOWN_MS, and without a table every file does', async () => {
  const files = Array.from({ length: 7 }, (_, at) => `test/${at}.test.mjs`);
  const withTimes = async (text?: string) => {
    const contract = await plan(mergeGroupEvent(), {
      ...sources(),
      tree: () => ({
        files,
        read: (file) => {
          if (file !== 'scripts/ci/linux-times.json') return '';
          if (text === undefined) throw new Error('unreadable');
          return text;
        },
      }),
    });
    assertPartition(contract.linuxParts!, files);
    return contract.linuxParts!;
  };
  const uniform = Object.fromEntries(files.map((file) => [file, UNKNOWN_MS]));
  for (const text of [undefined, '{'])
    assert.deepEqual(await withTimes(text), await withTimes(JSON.stringify(uniform)));
  const last = files.at(-1)!;
  const times = Object.fromEntries(files.slice(0, -1).map((file) => [file, 1000]));
  const fresh = await withTimes(JSON.stringify(times));
  assert.deepEqual(fresh, await withTimes(JSON.stringify({ ...times, [last]: UNKNOWN_MS })));
  assert.deepEqual(fresh[0], [last]);
});

test('plan: a run that owes Windows gives every package test file to exactly one part', async () => {
  const group = await plan(mergeGroupEvent(), sources());
  assertPartition(group.windowsParts!, WINDOWS_SUITE);
  const count = group.windowsParts!.length;
  assert.deepEqual(JSON.parse(windowsMatrixOutput(group)), {
    part: Array.from({ length: count }, (_, at) => at + 1),
    parts: [count],
  });
  assert.equal(windowsPartsOutput(group), JSON.stringify(group.windowsParts));
  const text = await plan(pullRequestEvent(), sources({ changes: ['docs/glossary.md'] }));
  assert.equal(text.windowsParts, null);
  assert.equal(windowsPartsOutput(text), '');
  // Part 0 of 0 would fail if the skipped job ever ran.
  assert.deepEqual(JSON.parse(windowsMatrixOutput(text)), { part: [0], parts: [0] });
});

test('gate: the plan contract and the matrices carry the most Windows parts and the whole-suite Linux parts', async () => {
  const event = 'workflow_dispatch';
  const contract = await plan(
    { eventName: event, sha: SHA, ref: 'refs/heads/main', event: {} },
    sources(),
  );
  const group = await plan(mergeGroupEvent(), sources());
  const windows = (count: number) => ({
    ...group,
    windowsParts: Array.from({ length: count }, (_, at) => [`packages/toy/test/${at}.test.ts`]),
  });
  const widest = windows(24);
  assert.equal(typeof readContract(JSON.stringify(widest)), 'object');
  assert.deepEqual(gate(needsOf(widest), 'merge_group').problems, []);
  assert.deepEqual(JSON.parse(windowsMatrixOutput(widest)), {
    part: Array.from({ length: 24 }, (_, at) => at + 1),
    parts: [24],
  });
  assert.equal(windowsPartsOutput(widest), JSON.stringify(widest.windowsParts));
  assert.equal(
    readContract(JSON.stringify(windows(25))),
    'the Windows parts of the plan contract are not a partition into sorted lists',
  );
  assert.equal(gate(needsOf(windows(25)), 'merge_group').passed, false);
  const whole = {
    ...contract,
    linuxParts: Array.from({ length: 8 }, (_, i) => [`test/${i}.test.mjs`]),
  };
  assert.deepEqual(gate(needsOf(whole), event).problems, []);
  assert.deepEqual(JSON.parse(testMatrixOutput(whole)), {
    line: ['24.12', '26'],
    part: [1, 2, 3, 4, 5, 6, 7, 8],
    parts: [8],
  });
});

test('gate: Windows parts must match the plan outputs, exist exactly with the job, and be disjoint', async () => {
  const contract = await plan(
    pullRequestEvent(),
    sources({ changes: ['packages/toy/src/windows/job.ts'] }),
  );
  assert.deepEqual(gate(needsOf(contract), 'pull_request').problems, []);
  for (const output of ['windows-parts', 'windows-matrix']) {
    const needs = needsOf(contract);
    (needs.plan as { outputs: Record<string, string> }).outputs[output] = '[]';
    assert.equal(gate(needs, 'pull_request').passed, false, output);
  }
  assert.match(
    gate(needsOf({ ...contract, windowsParts: null }), 'pull_request').problems.join('\n'),
    /Windows parts exactly when it requires windows-test-part/,
  );
  const toy = 'packages/toy/test/toy.test.ts';
  for (const windowsParts of [
    [],
    [[]],
    [[toy], [toy]],
    [[toy, 'packages/toy/test/b.test.ts']],
    [['scripts/test/x.test.ts']],
    Array.from({ length: 25 }, (_, at) => [`packages/toy/test/${at}.test.ts`]),
    'packages/toy/test/toy.test.ts',
  ])
    assert.match(
      readContract(JSON.stringify({ ...contract, windowsParts })) as string,
      /Windows parts/,
      JSON.stringify(windowsParts),
    );
});

test('only the protected base can leave Linux to the queue verifier', async () => {
  const run = async (changes: string[], base: Parameters<typeof baseConfiguration>[0] = {}) => {
    const contract = await plan(
      mergeGroupEvent(),
      sources({ changes, base: baseConfiguration(base) }),
    );
    assert.deepEqual(gate(needsOf(contract), 'merge_group').problems, []);
    // Either the whole share runs here, or exactly what the verifier leaves.
    assert.deepEqual(
      requiredJobs(contract).filter((name) => !WINDOWS.includes(name)),
      contract.jobs['test-part'] ? NOT_WINDOWS : ['secrets'],
    );
    return contract;
  };
  const inCi = async (...input: Parameters<typeof run>) => (await run(...input)).jobs['test-part'];
  const product = await run(PRODUCT);
  assert.equal(product.jobs['test-part'], false);
  assert.equal(gate(needsOf(product, { 'test-part': 'success' }), 'merge_group').passed, false);
  const pin = 'temrax.pin.json';
  assert.equal(await inCi([pin]), true);
  const wrapper = ['scripts/queue-gate/v5/repair.ts', '.github/workflows/queue-gate.yml'];
  assert.equal(await inCi(wrapper), true);
  assert.equal(await inCi([...wrapper, ...PRODUCT]), false);
  assert.equal(await inCi([pin, ...PRODUCT]), false);
  assert.equal(await inCi([pin], { mode: 'team' }), false);
  assert.equal(await inCi(PRODUCT, { verify: 'observing' }), true);
  assert.equal(await inCi(PRODUCT, { queue: 'observing' }), true);
});

for (const [eventName, lines] of [
  ['schedule', ['24.12']],
  ['workflow_dispatch', ['24.12', '26']],
] as const) {
  test(`${eventName} runs both suites and the proof, Linux on Node ${lines.join(' and ')}, and refuses less`, async () => {
    const owed = ['test-part', ...WINDOWS];
    const full = await plan({ eventName, sha: SHA, ref: 'refs/heads/main', event: {} }, sources());
    assert.deepEqual(requiredJobs(full), owed);
    assertPartition(full.linuxParts!, LINUX_SUITE);
    assertPartition(full.windowsParts!, WINDOWS_SUITE);
    assert.deepEqual(JSON.parse(testMatrixOutput(full)).line, lines);
    assert.equal(gate(needsOf(full), eventName).passed, true);
    // The mark of a selection belongs to a merge group alone.
    assert.match(
      gate(needsOf({ ...full, windowsSelected: true }), eventName).problems.join(),
      /only a merge group selects/,
    );
    for (const job of owed) {
      for (const result of ['failure', 'skipped', 'cancelled'])
        assert.equal(gate(needsOf(full, { [job]: result }), eventName).passed, false);
      const narrowed = {
        ...full,
        jobs: { ...full.jobs, [job]: false },
        linuxParts: job === 'test-part' ? null : full.linuxParts,
        windowsParts: job === 'windows-test-part' ? null : full.windowsParts,
      };
      assert.match(gate(needsOf(narrowed), eventName).problems.join(), /leaves out/);
    }
    // The runner of a part refuses a plan that names less than its checkout holds.
    const short = { ...full, linuxParts: [[LINUX_SUITE[0]!]] };
    assert.throws(() => linuxFiles(short, 1, LINUX_SUITE), /in no part/);
    const wrong = needsOf(full);
    const outputs = (wrong.plan as { outputs: Record<string, string> }).outputs;
    outputs['test-matrix'] = JSON.stringify({ ...JSON.parse(outputs['test-matrix']!), line: [] });
    assert.equal(gate(wrong, eventName).passed, false);
    for (const other of ['merge_group', 'pull_request', 'schedule', 'workflow_dispatch'])
      if (other !== eventName) assert.equal(gate(needsOf(full), other).passed, false);
  });
}
