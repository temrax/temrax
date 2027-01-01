// What the caller learns about the reviews left for a change, including on a replacing pull request.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { usedRounds } from '../src/review.ts';
import { APPROVE, FINDING } from './support/review-answers.ts';
import { REVIEWED, reviewCheckout } from './support/review-checkout.ts';
import { API_MODEL, CONFIG, git, NAME, onPlatform } from './support/review-platform.ts';
import { edit, setup } from './support/review-rounds.ts';
import { gitPath, MODEL } from './support/world.ts';

const USER = 'Only the user decides on more';
const ONE = { blocker: 0, major: 1, minor: 0 };
const LAST =
  'Collect and prove all corrections before the one remaining round, because only the user can allow more rounds after that.';

test('run and status count finished reviews and warn only before the last correction', async (t) => {
  const { p, invoke } = setup(t, false, 3);
  p.api.answer = FINDING;
  const initial = await invoke('status', EXIT.passed);
  assert.deepEqual([initial.roundsUsed, initial.roundsLeft], [0, 3]);
  for (const [used, left, text] of [
    [1, 2, '1 review round used, 2 left.'],
    [2, 1, '2 review rounds used, 1 left.'],
    [3, 0, '3 review rounds used, 0 left.'],
  ] as const) {
    if (used > 1) p.head = p.commitOn(p.head, edit(used));
    for (const action of ['run', 'run', 'status'] as const) {
      const answer = await invoke(action, action === 'run' ? EXIT.domainBlocked : EXIT.passed);
      assert.deepEqual([answer.roundsUsed, answer.roundsLeft], [used, left]);
      assert.ok(answer.hint.includes(text), answer.hint);
      assert.equal(answer.hint.includes(LAST), left === 1, answer.hint);
      assert.equal(answer.hint.includes(USER), left === 0, answer.hint);
    }
    assert.equal(p.api.requests, used);
  }
});

test('an approval counts linked reviews without asking for corrections or charging a replay', async (t) => {
  const { p, invoke, state } = setup(t);
  state.number = 13;
  p.api.answer = FINDING;
  await invoke('run', EXIT.domainBlocked);
  state.number = 14;
  p.head = p.commitOn(p.head, edit(2));
  const pending = await invoke('status', EXIT.passed);
  assert.deepEqual([pending.roundsUsed, pending.roundsLeft], [1, 1]);
  const link = ' (1 in pull request #13 for the same change).';
  assert.equal(pending.hint, '1 review round used, 1 left' + link);
  p.api.answer = APPROVE;
  for (const action of ['run', 'run', 'status'] as const) {
    const answer = await invoke(action, EXIT.passed);
    assert.equal(answer.record.round, 1);
    assert.deepEqual([answer.roundsUsed, answer.roundsLeft], [2, 0]);
    assert.equal(answer.hint, '2 review rounds used, 0 left' + link);
  }
  assert.equal(p.api.requests, 2);
});

test('a replacement names each pull request that used rounds, once per pull request', async (t) => {
  const { p, invoke, state } = setup(t, false, 4);
  p.api.answer = APPROVE;
  await invoke('run', EXIT.passed);
  p.head = p.commitOn(p.head, edit(2));
  await invoke('run', EXIT.passed);
  state.number = 8;
  p.head = p.commitOn(p.head, edit(3));
  await invoke('run', EXIT.passed);
  state.number = 9;
  p.head = p.commitOn(p.head, edit(4));
  const links = ' (2 in pull request #7 and 1 in pull request #8 for the same change).';
  assert.equal((await invoke('status', EXIT.passed)).hint, '3 review rounds used, 1 left' + links);
  assert.equal((await invoke('run', EXIT.passed)).hint, '4 review rounds used, 0 left' + links);
});

test('a used-up role names the rounds of the replaced pull request too, without new fields', async (t) => {
  const { p, invoke, state } = setup(t);
  state.role = true;
  p.api.answer = 'State: finished\n\nNothing is missing.';
  for (const change of [2, 3]) {
    await invoke('run', EXIT.passed);
    p.head = p.commitOn(p.head, edit(change));
  }
  const own = await invoke('run', EXIT.domainBlocked);
  assert.doesNotMatch(own.hint, /pull request #/u);
  state.number = 8;
  const link = '2 review rounds used, 0 left (2 in pull request #7 for the same change).';
  for (const action of ['run', 'status'] as const) {
    const answer = await invoke(action, action === 'run' ? EXIT.domainBlocked : EXIT.passed);
    assert.ok(answer.hint.endsWith(link), answer.hint);
    assert.equal('roundsUsed' in answer, false);
  }
});

test('without linked rounds the hint stays unchanged', async (t) => {
  const { p, invoke } = setup(t);
  p.api.answer = APPROVE;
  assert.equal('hint' in (await invoke('status', EXIT.passed)), false);
  for (const action of ['run', 'status'] as const)
    assert.equal((await invoke(action, EXIT.passed)).hint, '1 review round used, 1 left.');
});

test('delivery names the linked rounds for a current verdict and a blocked replacement', async (t) => {
  const { p, invoke, state, host } = setup(t);
  const deliveryHint = () =>
    usedRounds(
      host,
      {
        repository: p.world.repository,
        git: gitPath(),
        name: NAME,
        number: state.number,
        adapter: { vcs: 'github', gh: join(p.world.root, 'gh-stand-in') },
      },
      ['code-review'],
    );
  p.api.answer = FINDING;
  await invoke('run', EXIT.domainBlocked);
  state.number = 8;
  p.head = p.commitOn(p.head, edit(2));
  await invoke('run', EXIT.domainBlocked);
  const current = await deliveryHint();
  state.number = 9;
  p.head = p.commitOn(p.head, edit(3));
  const blocked = await deliveryHint();
  assert.ok(
    current?.endsWith('2 review rounds used, 0 left (1 in pull request #7 for the same change).'),
    current ?? 'no hint',
  );
  assert.ok(
    blocked?.endsWith(
      '2 review rounds used, 0 left (1 in pull request #7 and 1 in pull request #8 for the same change).',
    ),
    blocked ?? 'no hint',
  );
  assert.equal(p.api.requests, 2);
});

test('the last permitted review that asks for changes already leaves the next one to the user', async (t) => {
  for (const rounds of [1, 2]) {
    const c = reviewCheckout(t, {
      ...REVIEWED,
      review: { ...REVIEWED.review, rounds },
      mergeGovernance: { ...REVIEWED.mergeGovernance, approvers: ['Owner-One'] },
    });
    const writer = c.session('claude-code', MODEL);
    c.api.answer = FINDING;
    // The run that wrote the verdict, the same call again, and status.
    for (const action of ['run', 'run', 'status'] as const) {
      const { line } = await c.review(writer, action);
      const where = `${rounds} ${action}: ${line.hint}`;
      assert.equal(line.hint.includes(USER), rounds === 1, where);
      assert.equal(line.hint.includes(LAST), rounds === 2, where);
      assert.equal(line.hint.includes('correct the findings'), true, where);
      if (rounds > 1) continue;
      assert.ok(line.hint.includes('once the correction is pushed'), where);
      assert.deepEqual(line.findings, ONE, where);
      assert.equal(line.findingLines.length, 1, where);
    }
    assert.equal(c.api.requests, 1);
  }
});

test('a call that names the pull request by options gets the words and the findings too', async (t) => {
  const { p, invoke, state } = setup(t, false, 1);
  p.api.answer = FINDING;
  assert.equal((await invoke('run', EXIT.domainBlocked)).status, 'written');
  const check = (answer: any) => {
    assert.ok(answer.hint.includes(USER), answer.hint);
    assert.match(
      answer.hint,
      /temrax review authorize --git .* --pull-request 7 .* --role code-review/u,
    );
    assert.deepEqual(answer.findings, ONE);
    assert.equal(answer.findingLines.length, 1);
  };
  // The verdict is current and red, then a correction is refused.
  check(await invoke('run', EXIT.domainBlocked));
  check(await invoke('status', EXIT.passed));
  p.head = p.commitOn(p.head, edit(2));
  const refused = await invoke('run', EXIT.domainBlocked);
  assert.equal(refused.reason.code, 'rounds_exhausted');
  check(refused);
  check(await invoke('status', EXIT.passed));
  assert.equal(state.calls > 0 && p.api.requests, 1);
});

test('a replacing pull request is told the findings of the review that used up its rounds', async (t) => {
  const { p, invoke, state } = setup(t, false, 1);
  p.api.answer = FINDING;
  await invoke('run', EXIT.domainBlocked);
  state.number = 8;
  p.head = p.commitOn(p.head, edit(2));
  for (const action of ['run', 'status'] as const) {
    const answer = await invoke(action, action === 'run' ? EXIT.domainBlocked : EXIT.passed);
    assert.ok(answer.hint.includes(USER), answer.hint);
    assert.ok(
      answer.hint.endsWith(
        '1 review round used, 0 left (1 in pull request #7 for the same change).',
      ),
    );
    if (action === 'run') {
      assert.equal(answer.reason.code, 'rounds_exhausted');
      assert.equal('roundsUsed' in answer, false);
      assert.equal('roundsLeft' in answer, false);
    }
    assert.deepEqual(answer.findings, ONE, action);
    assert.equal(answer.findingLines?.length, 1, action);
  }
  assert.equal(p.api.requests, 1);
});

test('the next reviewer gets the findings of the last round and judges what moved', async (t) => {
  const { p, invoke } = setup(t, false, 3);
  const sent = () => p.api.body.replaceAll('\\n', '\n');
  p.api.answer = FINDING;
  await invoke('run', EXIT.domainBlocked);
  assert.match(sent(), /This is the first review of the change\./u);
  assert.doesNotMatch(sent(), /follow-up/u);
  p.head = p.commitOn(p.head, edit(2));
  p.api.answer = APPROVE;
  assert.equal((await invoke('run', EXIT.passed)).status, 'written');
  assert.match(
    sent(),
    /This is a follow-up\. Check first whether the findings of round 1 below are cured\. Then judge the delta and what it touches\./u,
  );
  assert.ok(sent().includes('Findings of round 1:\n- major | example.ts:1 | the value is wrong\n'));
  assert.doesNotMatch(sent(), /review the change again/u);
  assert.equal(p.api.requests, 2);
});

for (const previous of ['changes', 'approval', 'missing report', 'role'] as const) {
  test(`the default second round sends the short check after ${previous}`, async (t) => {
    const p = onPlatform(t, {
      ...CONFIG,
      review: {
        familyPolicy: CONFIG.review.familyPolicy,
        required: [{ role: 'code-review', paths: ['example.ts'] }],
      },
    });
    const role = previous === 'role';
    const invoke = () => run(p.args('run', role ? ['--operation', 'role'] : []), p.host);
    const state = 'State: finished\n\nNothing is missing.';
    const approved = FINDING.replace('major', 'minor').replace('REQUEST_CHANGES', 'APPROVE');
    p.api.answer = role ? state : previous === 'approval' ? approved : FINDING;
    assert.equal(
      await invoke(),
      role || previous === 'approval' ? EXIT.passed : EXIT.domainBlocked,
    );
    if (previous === 'missing report')
      git(p.world.repository, ['update-ref', '-d', 'refs/temrax/reports/7']);
    p.head = p.commitOn(p.head, { 'example.ts': 'export const example = 3;\n' });
    p.api.answer = role ? state : APPROVE;
    assert.equal(await invoke(), EXIT.passed);
    assert.equal(p.api.requests, 2);
    const sent = p.api.body.replaceAll('\\n', '\n');
    assert.equal(
      sent.slice(sent.indexOf('## Review scope'), sent.indexOf('## Answer format')),
      [
        '## Review scope',
        '',
        'Role: code-review. Round 2. Head limit 2. This is a short check: review only the delta since round 1.',
        '',
        ...(previous === 'changes'
          ? [
              'Check first whether the findings below are cured. If the delta does not show a cure, judge that finding from the current view. Then judge only the delta.',
              '',
              'Findings of round 1:',
              '- major | example.ts:1 | the value is wrong',
              '',
            ]
          : []),
        'Delta paths:',
        '- example.ts',
        '',
        'Required items of the view:',
        '- base:example.ts',
        '- candidate:example.ts',
        '',
        '',
      ].join('\n'),
    );
  });
}

test('a finding that quotes a diff header or a sign-in keeps its place and never stops the next round', async (t) => {
  const quotes = [
    'a hunk header such as @@ -1 +1 @@ is dropped',
    ['https://user', 'pw@host is logged'].join(':'),
  ];
  for (const shortCheck of [false, true])
    for (const quote of quotes) {
      const { p, invoke } = setup(t, false, shortCheck ? 2 : 3, shortCheck);
      p.api.answer =
        `FINDING: major | example.ts:1 | ${quote}\nFINDING: minor | example.ts:2 | a plain reason\n` +
        'VERDICT: REQUEST_CHANGES';
      await invoke('run', EXIT.domainBlocked);
      p.head = p.commitOn(p.head, edit(2));
      p.api.answer = APPROVE;
      const answer = await invoke('run', EXIT.passed);
      assert.equal(answer.record.round, 2, quote);
      const sent = p.api.body.replaceAll('\\n', '\n');
      assert.ok(
        sent.includes(
          'Findings of round 1:\n- major | example.ts:1 | (Temrax cannot repeat the text of this finding. Read this place again.)\n- minor | example.ts:2 | a plain reason\n',
        ),
        sent.slice(sent.indexOf('## Review scope'), sent.indexOf('## Answer format')),
      );
      assert.equal(sent.includes(quote), false);
    }
});

test('a finding without field marks, and a pattern across two findings, never stop the next round', async (t) => {
  const marked = ' | (Temrax cannot repeat the text of this finding. Read this place again.)';
  const cases = [
    {
      answer: 'major example.ts:1 a header such as @@ -1 +1 @@ is dropped',
      sent: ['major | example.ts:1' + marked],
      withheld: '-1 +1',
      patterns: [],
    },
    {
      answer:
        'FINDING: blocker | app/[id]/(shop)/page.ts:12 | @@ -1 +1 @@\n' +
        'major app/[id]/page.ts:3-9 drops @@ -1 +1 @@ | always\n' +
        '__FINDING__: [major] | src/c.ts:6 | drops @@ -1 +1 @@\n' +
        '- **minor** [src/a.ts:4](src/a.ts) drops @@ -1 +1 @@\n' +
        '2. major: `src/b.ts:5` drops @@ -1 +1 @@',
      sent: [
        'blocker | app/[id]/(shop)/page.ts:12' + marked,
        'major | app/[id]/page.ts:3-9' + marked,
        'major | src/c.ts:6' + marked,
        // The report keeps the findings in the order of their severity.
        'major | src/b.ts:5' + marked,
        'minor | src/a.ts:4' + marked,
      ],
      withheld: '-1 +1',
      patterns: [],
    },
    {
      answer: 'FINDING: blocker | one.ts:1 | first\nFINDING: major | two.ts:2 | second',
      sent: [
        'blocker | 1 in all (Temrax cannot repeat them.)',
        'major | 1 in all (Temrax cannot repeat them.)',
      ],
      withheld: 'one.ts:1',
      patterns: ['one\\.ts:1[\\s\\S]*two\\.ts:2'],
    },
  ];
  for (const { answer, sent, withheld, patterns } of cases) {
    const p = onPlatform(t, {
      ...CONFIG,
      security: { ...CONFIG.security, secretPatterns: patterns },
      review: {
        familyPolicy: CONFIG.review.familyPolicy,
        required: [{ role: 'code-review', paths: ['example.ts'] }],
      },
    });
    p.api.answer = answer + '\nVERDICT: REQUEST_CHANGES';
    assert.equal(await run(p.args('run'), p.host), EXIT.domainBlocked);
    p.head = p.commitOn(p.head, { 'example.ts': 'export const example = 3;\n' });
    p.api.answer = APPROVE;
    assert.equal(await run(p.args('run'), p.host), EXIT.passed);
    const body = p.api.body.replaceAll('\\n', '\n');
    assert.ok(
      body.includes(`Findings of round 1:\n${sent.map((line) => '- ' + line).join('\n')}\n`),
      body.slice(body.indexOf('## Review scope'), body.indexOf('## Answer format')),
    );
    assert.equal(body.includes(withheld), false);
  }
});

for (const [what, findings, sent] of [
  [
    'a long finding',
    [`major | example.ts:1 | ${'long '.repeat(20_000)}`],
    'major | example.ts:1 | (Temrax cannot repeat the text of this finding. Read this place again.)',
  ],
  [
    'a great many findings',
    Array.from({ length: 1000 }, (_, i) => `minor | example.ts:${i + 1} | ${'x'.repeat(60)}`),
    'minor | 1000 in all (Temrax cannot repeat them.)',
  ],
] as const)
  test(`${what} beside a long order never stop the next round`, async (t) => {
    const p = onPlatform(t, {
      ...CONFIG,
      review: {
        familyPolicy: CONFIG.review.familyPolicy,
        required: [{ role: 'code-review', paths: ['example.ts'] }],
      },
    });
    const order = 'Read the change. '.repeat(58_000);
    const invoke = () => {
      const args = p.args('run');
      writeFileSync(args[args.indexOf('--prompt-file') + 1]!, order);
      return run(args, p.host);
    };
    p.api.answer =
      ['blocker | one.ts:1 | first', ...findings].map((line) => 'FINDING: ' + line).join('\n') +
      '\nVERDICT: REQUEST_CHANGES';
    assert.equal(await invoke(), EXIT.domainBlocked);
    p.head = p.commitOn(p.head, { 'example.ts': 'export const example = 3;\n' });
    p.api.answer = APPROVE;
    assert.equal(await invoke(), EXIT.passed);
    assert.ok(p.api.body.includes('- ' + sent), what);
    assert.match(p.api.body, /- blocker \| (?:one\.ts:1|1 in all)/u);
  });

test('a request with room for everything but the findings is refused before a reviewer starts', async (t) => {
  const limit = 1_048_576;
  // The last words of the answer format, after which the view begins.
  const END = 'else on it. State no verdict anywhere else.';
  const second = async (previous: 'approval' | 'changes', orderBytes: number) => {
    const p = onPlatform(t, {
      ...CONFIG,
      review: {
        familyPolicy: CONFIG.review.familyPolicy,
        required: [{ role: 'code-review', paths: ['example.ts'] }],
      },
    });
    const invoke = async (order: string) => {
      const args = p.args('run');
      writeFileSync(args[args.indexOf('--prompt-file') + 1]!, order);
      await run(args, p.host);
    };
    p.api.answer = previous === 'changes' ? FINDING : APPROVE;
    await invoke('Read the change.');
    assert.equal(p.api.requests, 1);
    p.head = p.commitOn(p.head, { 'example.ts': 'export const example = 3;\n' });
    p.api.answer = APPROVE;
    await invoke('x'.repeat(orderBytes));
    return { requests: p.api.requests as number, body: p.api.body };
  };
  // What Temrax adds to the order without any finding, measured once.
  const { body } = await second('approval', 1000);
  const text = JSON.parse(body)
    .input.map((part: unknown) => JSON.stringify(part))
    .join('');
  const rest = JSON.parse(`"${/x{1000}((?:[^"\\]|\\.)*)"/u.exec(text)![1]}"`) as string;
  const asked = rest.slice(0, rest.indexOf(END) + END.length);
  const room = limit - Buffer.byteLength(asked) - 20;
  assert.equal((await second('approval', room)).requests, 2);
  assert.equal((await second('changes', room)).requests, 1);
});

for (const first of ['changes', 'approval'] as const) {
  test(`a follow-up gets the findings of its own last round after ${first}, never those of another pull request`, async (t) => {
    const { p, invoke, state } = setup(t, false, 4);
    const own = 'FINDING: blocker | own.ts:3 | the own reason\nVERDICT: REQUEST_CHANGES';
    const foreign =
      'FINDING: blocker | foreign.ts:9 | the foreign reason\nVERDICT: REQUEST_CHANGES';
    const start = p.head;
    p.api.answer = first === 'changes' ? own : APPROVE;
    await invoke('run', first === 'changes' ? EXIT.domainBlocked : EXIT.passed);
    const mine = p.head;
    // Another open pull request changes the same file and is reviewed in between.
    state.number = 8;
    p.head = p.commitOn(start, edit(5));
    p.api.answer = first === 'changes' ? APPROVE : foreign;
    await invoke('run', first === 'changes' ? EXIT.passed : EXIT.domainBlocked);
    state.number = 7;
    p.head = p.commitOn(mine, edit(3));
    p.api.answer = APPROVE;
    assert.equal((await invoke('run', EXIT.passed)).record.round, 2);
    const sent = p.api.body.replaceAll('\\n', '\n');
    assert.equal(sent.includes('- blocker | own.ts:3 | the own reason'), first === 'changes');
    assert.equal(sent.includes('the foreign reason'), false);
    assert.equal(p.api.requests, 3);
  });
}

test('an approval, and a report that does not match its record, name no findings to the next reviewer', async (t) => {
  const minor = FINDING.replace('major', 'minor');
  const cases = [
    { what: 'approved', answer: minor.replace('REQUEST_CHANGES', 'APPROVE'), change: null },
    { what: 'other severity', answer: FINDING, change: ['major | example', 'minor | example'] },
  ] as const;
  for (const { what, answer, change } of cases) {
    const { p, invoke } = setup(t, false, 3);
    const read = (...args: string[]) => git(p.world.repository, args);
    p.api.answer = answer;
    await invoke('run', change === null ? EXIT.passed : EXIT.domainBlocked);
    if (change !== null) {
      const reports = 'refs/temrax/reports/7';
      const name = read('ls-tree', '--name-only', reports);
      const kept = read('show', `${reports}:${name}`);
      assert.ok(kept.includes(change[0]), kept);
      const blob = read(
        'hash-object',
        '-w',
        p.world.file('other-report.md', kept.replaceAll(change[0], change[1])),
      );
      const tree = execFileSync('git', ['-C', p.world.repository, 'mktree'], {
        input: `100644 blob ${blob}\t${name}\n`,
        encoding: 'utf8',
      }).trim();
      read('update-ref', reports, tree);
    }
    p.head = p.commitOn(p.head, edit(2));
    p.api.answer = APPROVE;
    assert.equal((await invoke('run', EXIT.passed)).record.round, 2, what);
    const sent = p.api.body.replaceAll('\\n', '\n');
    assert.match(sent, /This is a follow-up\. Judge the delta and what it touches\./u, what);
    assert.doesNotMatch(sent, /Findings of round 1|the value is wrong/u, what);
  }
});
