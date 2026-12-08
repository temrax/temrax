// The client hook that lets only single read calls of `gh` through. The payloads have the shape
// Claude Code and Codex send to a PreToolUse hook; nothing here runs `gh`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { decide, entranceOf, judgeCommandLine, segmentsOf } from '../gh-guard.ts';

const ROOT = path.resolve(import.meta.dirname, '..', '..');
const GUARD = path.join(ROOT, 'scripts', 'gh-guard.ts');

interface GuardAnswer {
  readonly status: number | null;
  readonly denied: boolean;
  readonly reason: string;
}

/** Runs the guard as a client does; a block is a `deny` decision on standard output, exit 0. */
function runGuard(payload: unknown): GuardAnswer {
  const result = spawnSync(process.execPath, [GUARD], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
  });
  if (result.stdout.trim() === '') return { status: result.status, denied: false, reason: '' };
  const decision = JSON.parse(result.stdout).hookSpecificOutput;
  assert.equal(decision.hookEventName, 'PreToolUse');
  return {
    status: result.status,
    denied: decision.permissionDecision === 'deny',
    reason: decision.permissionDecisionReason,
  };
}

function claudePayload(command: string, toolName = 'Bash') {
  return {
    session_id: 'test',
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: { command, description: 'test' },
  };
}

function codexPayload(command: string) {
  return {
    session_id: 'test',
    hook_event_name: 'PreToolUse',
    permission_mode: 'bypassPermissions',
    tool_name: 'Bash',
    tool_input: { command },
    tool_use_id: 'exec-test',
  };
}

// Every command line here mentions gh and must be denied. The rows marked with a review round are
// the forms earlier versions of the guard let through.
const REFUSED: ReadonlyArray<readonly [string, string]> = [
  ['direct create', 'gh pr create --title x --body-file b.md'],
  ['direct edit', 'gh pr edit 7 --title x'],
  ['direct comment', 'gh pr comment 7 --body-file b.md'],
  ['direct review', 'gh pr review 7 --approve'],
  ['direct merge', 'gh pr merge 7 --squash'],
  ['direct close', 'gh pr close 7'],
  ['direct reopen', 'gh pr reopen 7'],
  ['direct ready', 'gh pr ready 7'],
  ['local checkout', 'gh pr checkout 7'],
  ['issue create', 'gh issue create --title x --body-file b.md'],
  ['issue edit', 'gh issue edit 3 --body-file b.md'],
  ['issue comment', 'gh issue comment 3 --body-file b.md'],
  ['issue close', 'gh issue close 3'],
  ['api method', 'gh api -X POST repos/o/r/issues'],
  ['api glued method', 'gh api -XPATCH repos/o/r'],
  ['api method with =', 'gh api --method=PUT repos/o/r/pulls/2/update-branch'],
  ['api raw field', 'gh api repos/o/r/issues -f title=x'],
  ['api field', 'gh api repos/o/r/issues -F title=x'],
  ['api long field', 'gh api repos/o/r/issues --field title=x'],
  ['api raw field with =', 'gh api repos/o/r/issues --raw-field=title=x'],
  ['api input', 'gh api repos/o/r/issues --input body.json'],
  ['api graphql', 'gh api graphql -f query=x'],
  ['api without endpoint', 'gh api --paginate'],
  ['api with two endpoints', 'gh api repos/o/r repos/o/s'],
  ['api unknown option', 'gh api repos/o/r --template x'],
  ['round 1: options before subcommand', 'gh pr --repo=o/r create --title x --body-file b.md'],
  ['round 1: field in a cluster', 'gh api repos/o/r/issues/7/comments -iF body=@body.md'],
  ['round 1: method in a cluster', 'gh api -iX DELETE repos/o/r/issues/7'],
  ['round 1: Bash continuation', 'gh api repos/o/r/issues \\\n  -f title=x'],
  ['round 1: PowerShell continuation', 'gh api repos/o/r/issues `\r\n  -f title=x'],
  ['round 2: redirection', 'gh api repos/o/r/issues >response.json -X POST -f title=x'],
  ['round 2: options before group', 'gh --repo=o/r pr create --title x --body-file b.md'],
  ['round 3: descriptor before group', 'gh 2>/dev/null pr create --title x --body-file b.md'],
  ['round 3: escaped quote', 'gh api repos/o/r/issues -H "X-Note: a\\"b" -f title=x'],
  ['round 3: PowerShell grouping', "gh api repos/o/r/issues -H ('X-Note: x') -f title=x"],
  ['cmd continuation', 'gh api repos/o/r/issues ^\r\n -F title=x'],
  ['quoted command line', 'bash -c "gh pr create --title x"'],
  ['substitution', 'echo $(gh pr create --title x)'],
  ['backticks', 'echo `gh pr create --title x`'],
  ['path to gh', '"C:\\Program Files\\GitHub CLI\\gh.exe" pr comment 7'],
  ['PowerShell call operator', '& gh pr view 7'],
  ['pipe after a read', 'gh pr view 7 | head -5'],
  ['chain of a read and a write', 'gh pr list; gh pr merge 7'],
  ['chain of two reads', 'gh pr list && gh run list'],
  ['variable in a word', 'gh pr view $n'],
  ['here-string', "$b = @'\nx\n'@; gh pr comment 7 --body $b"],
  ['argument vector as text', 'gh pr view 7\ngh pr merge 7'],
  ['other group', 'gh repo edit --description x'],
  ['release', 'gh release create v1 --notes x'],
  ['token shown', 'gh auth status --show-token'],
  ['mention next to the checked command', 'node scripts/checked-gh.ts pr ready 7; gh pr view 7'],
  ['round 4: typographic quotes around gh', '& “gh” pr merge 7 --squash'],
  ['round 4: typographic quotes in a read', 'gh pr view “7”'],
  ['round 4: single typographic quotes', '‘gh’ pr comment 7'],
  ['non-ASCII look-alike in a read', 'gh pr view 7 ––web'],
];

const ALLOWED: readonly string[] = [
  'gh pr view 7',
  'gh pr view 7 --json state,mergeStateStatus',
  "gh pr view 7 --json state --jq '.state'",
  'gh pr list --state open',
  'gh pr checks 7',
  'gh pr diff 7',
  'gh issue view 3',
  'gh issue list --limit 10',
  'gh run list --limit 5',
  'gh run view 123 --log',
  'gh auth status',
  'gh.exe pr view 7',
  'gh api repos/temrax/temrax/pulls/7',
  'gh api --method GET repos/temrax/temrax/rulesets',
  'gh api -X GET repos/o/r',
  'gh api --method=GET repos/o/r',
  'gh api user --jq .login',
  "gh api repos/o/r/pulls --paginate --jq '.[].number'",
  'gh api -H Accept:application/vnd.github+json repos/o/r',
  '  gh pr view 7  ',
  'node scripts/checked-gh.ts pr create --title x --body-file b.md',
  'node scripts/checked-gh.ts api PUT repos/o/r/pulls/2/update-branch --body-file b.json',
  'git commit -F message.txt',
  'git log --oneline -3',
];

// The entrances that would merge or count without the pinned tooling, each with the entrance the
// guard names, and a twin that passes.
const PIN = 'D:\\work\\example-pin\\pin-8\\packages\\cli\\src\\main.ts';
// Typographic quotation marks, built from their code points.
const [LQ, RQ, LS, RS] = [0x201c, 0x201d, 0x2018, 0x2019].map((code) => String.fromCharCode(code));
const ENTRANCES: ReadonlyArray<readonly [string, string, 'gate' | 'review run', string]> = [
  [
    'the installed CLI',
    'temrax gate --vcs github --repository /r --pull-request 7',
    'gate',
    'temrax verify run --repository /r',
  ],
  ['gate accept', 'temrax gate accept --surface screens', 'gate', 'temrax route --role r'],
  [
    'the local adapter too',
    'temrax gate --repository /r.git --checkout /c',
    'gate',
    'temrax doctor',
  ],
  [
    'a checkout entry file',
    `node ${PIN} gate --vcs github --pull-request 7`,
    'gate',
    `node ${PIN} route --role r`,
  ],
  [
    'a forward-slash entry file',
    'node packages/cli/src/main.ts gate accept --surface s',
    'gate',
    'node packages/cli/src/main.ts verify run',
  ],
  [
    'a runner with options',
    'node --import x ./packages/cli/src/main.ts gate',
    'gate',
    'node x.ts gate',
  ],
  [
    'a package runner',
    'pnpm exec temrax gate --pull-request 7',
    'gate',
    'pnpm exec prettier gate.md',
  ],
  ['a package specifier', 'npx temrax@0.4.0 gate', 'gate', 'npx temrax@0.4.0 route'],
  // Review round 2: a scoped package specifier with a version.
  [
    'round 2: a scoped specifier',
    'npx @scope/temrax@0.4.0 gate',
    'gate',
    'npx @scope/temrax@0.4.0 route',
  ],
  [
    'round 2: a scoped specifier, accept',
    'pnpm dlx @scope/temrax@latest gate accept',
    'gate',
    'pnpm dlx @scope/temrax@latest doctor',
  ],
  [
    'round 2: a scoped specifier, review',
    'npx @scope/temrax@0.4.0 review run --role r',
    'review run',
    'npx @scope/temrax@0.4.0 review status --role r',
  ],
  [
    'round 2: a scoped specifier without version',
    'npx @scope/temrax gate',
    'gate',
    'npx @scope/temrax route',
  ],
  ['an assignment first', 'TEMRAX_X=1 temrax gate', 'gate', 'TEMRAX_X=1 temrax verify run'],
  ['after a chain', 'cd /r && temrax gate --pull-request 7', 'gate', 'cd /r && temrax route'],
  [
    'the PowerShell call operator',
    "& 'C:\\Program Files\\nodejs\\temrax.cmd' gate --pull-request 7",
    'gate',
    "& 'C:\\Program Files\\nodejs\\temrax.cmd' review status",
  ],
  ['a substitution', 'echo $(temrax gate)', 'gate', 'echo temrax gate'],
  ['a shell', 'bash -c "temrax gate --pull-request 7"', 'gate', 'bash -c "temrax route"'],
  [
    'a PowerShell command',
    'pwsh -Command "& \'C:\\x\\temrax.cmd\' gate"',
    'gate',
    'pwsh -Command "& \'C:\\x\\temrax.cmd\' verify run"',
  ],
  [
    'a direct review',
    'temrax review run --vcs github --pull-request 7 --role r',
    'review run',
    'temrax review status --vcs github --pull-request 7 --role r',
  ],
  [
    'a direct review from a checkout',
    `node ${PIN} review run --role r`,
    'review run',
    `node ${PIN} review status --role r`,
  ],
  [
    'a commit message naming the command',
    'git commit -m "temrax gate"; temrax gate',
    'gate',
    'git commit -m "M5.6 temrax gate and temrax review run"',
  ],
  // Review round 1: an installed program without an extension, the commands of a shell without
  // quotes, and PowerShell's typographic quotes, which group a word as the straight ones do.
  [
    'round 1: a path without extension',
    '/usr/local/bin/temrax gate',
    'gate',
    '/usr/local/bin/temrax route',
  ],
  [
    'round 1: the installed package entry',
    'node /usr/lib/node_modules/temrax/dist/src/main.js gate',
    'gate',
    'node /usr/lib/node_modules/temrax/dist/src/main.js doctor',
  ],
  ['round 1: cmd /c', 'cmd /c temrax gate accept', 'gate', 'cmd /c temrax verify run'],
  [
    'round 1: pwsh -Command without quotes',
    'pwsh -Command temrax review run --role r',
    'review run',
    'pwsh -Command temrax review status --role r',
  ],
  [
    'round 1: typographic quotes around the program',
    `& ${LQ}C:\\Program Files\\nodejs\\temrax.cmd${RQ} gate`,
    'gate',
    `pnpm exec echo ${LQ}temrax gate${RQ}`,
  ],
  [
    'round 1: a straight quote closed by a typographic one',
    `& "C:\\Program Files\\nodejs\\temrax.cmd${RQ} review run`,
    'review run',
    `pnpm exec echo ${LS}temrax review run${RS}`,
  ],
];

// The pinned launchers and the starter pass, as does a folder called temrax that no `gate` follows.
const ENTRANCE_ALLOWED: readonly string[] = [
  'node D:\\work\\temrax\\scripts\\pinned-gate.ts --pull-request 7 --expected-head ' +
    'a'.repeat(40) +
    ' --repository D:\\work\\temrax --contract c.json --green ' +
    'b'.repeat(64) +
    ' --tool D:\\work\\example-pin\\pin-8',
  'node scripts/pinned-review.ts --author claude --repository D:\\work\\temrax --base x',
  'node D:\\work\\temrax\\scripts\\checked-gh.ts pr submit 7 --expected-head x',
  'git -C D:\\work\\temrax gate',
  'node scripts/x.ts --repository /srv/temrax --pull-request 7',
  // A scope is no program, and another package of a scope called temrax is none either.
  'npx @temrax gate',
  'npx @temrax/other-tool gate',
  // A mark of the other family inside a quote closes nothing: the separator stays quoted text.
  `pnpm exec echo "it's; temrax gate"`,
  `pnpm exec echo ${LQ}it${RS}s; temrax gate${RQ}`,
];

test('refused: every form in the table is denied', () => {
  for (const [name, line] of REFUSED) {
    assert.ok(judgeCommandLine(line), `${name}: ${JSON.stringify(line)}`);
  }
});

test('entrances: gate, gate accept and review run are denied in every form; each twin passes', () => {
  for (const [name, line, entrance, twin] of ENTRANCES) {
    assert.equal(entranceOf(line), entrance, `${name}: ${JSON.stringify(line)}`);
    const reason = judgeCommandLine(line) ?? '';
    assert.match(
      reason,
      entrance === 'gate' ? /node scripts\/pinned-gate\.ts/u : /node scripts\/pinned-review\.ts/u,
      name,
    );
    assert.equal(judgeCommandLine(twin), undefined, `${name} twin: ${JSON.stringify(twin)}`);
  }
  for (const line of ENTRANCE_ALLOWED)
    assert.equal(judgeCommandLine(line), undefined, JSON.stringify(line));
  // A launcher line that names gh, also as the value of --gh, stays refused as any gh mention.
  assert.ok(
    judgeCommandLine(
      'node scripts/pinned-gate.ts --pull-request 7 --gh C:/tools/gh.exe --tool C:/pin',
    ),
  );
  // Quoted text is one word: a separator inside quotes ends no segment.
  assert.deepEqual(segmentsOf('git commit -m "a; temrax gate" && pnpm test'), [
    ['git', 'commit', '-m', 'a; temrax gate'],
    ['pnpm', 'test'],
  ]);
});

test('entrances: the guard denies them in both clients', () => {
  const line = 'temrax gate --vcs github --pull-request 7';
  for (const payload of [codexPayload(line), claudePayload(line, 'PowerShell')]) {
    const result = runGuard(payload);
    assert.equal(result.status, 0);
    assert.ok(result.denied);
    assert.match(result.reason, /pinned-gate\.ts/u);
  }
  assert.ok(!runGuard(claudePayload('node scripts/pinned-gate.ts --pull-request 7')).denied);
});

test('allowed: single read calls and lines without gh pass', () => {
  for (const line of ALLOWED) {
    assert.equal(judgeCommandLine(line), undefined, JSON.stringify(line));
  }
});

test('a direct gh pr create is denied in a Claude Code session, naming the checked command', () => {
  const result = runGuard(claudePayload('gh pr create --title "Add x" --body-file body.md'));

  assert.equal(result.status, 0);
  assert.ok(result.denied);
  assert.match(result.reason, /node scripts\/checked-gh\.ts <verb>/);
  assert.match(result.reason, /pr create/);
});

test('a direct gh pr create is denied in a Codex session and through the PowerShell tool', () => {
  assert.ok(runGuard(codexPayload('gh pr create --fill')).denied);
  assert.ok(runGuard(claudePayload('gh pr create --title x', 'PowerShell')).denied);
});

test('a read call passes in both clients', () => {
  for (const payload of [codexPayload('gh pr view 7'), claudePayload('gh run list --limit 5')]) {
    const result = runGuard(payload);
    assert.equal(result.status, 0);
    assert.ok(!result.denied, result.reason);
  }
});

test('an argument vector payload is judged as the line it stands for', () => {
  const write = runGuard({ tool_name: 'Bash', tool_input: { command: ['gh', 'pr', 'edit', '7'] } });
  const read = runGuard({ tool_name: 'Bash', tool_input: { command: ['gh', 'pr', 'view', '7'] } });

  assert.ok(write.denied);
  assert.ok(!read.denied);
});

test('a tool call without a command passes; an unreadable or unread payload is denied', () => {
  assert.ok(!runGuard({ tool_name: 'Read', tool_input: { file_path: 'x' } }).denied);
  assert.ok(runGuard('not json').denied);
  const reason = decide(() => {
    throw Object.assign(new Error('read failed'), { code: 'EAGAIN' });
  });
  assert.match(reason ?? '', /could not be read; blocked/);
});

test('both clients run the guard before shell tool calls', () => {
  const claude = JSON.parse(readFileSync(path.join(ROOT, '.claude', 'settings.json'), 'utf8'));
  const [claudeGroup] = claude.hooks.PreToolUse;
  assert.equal(claudeGroup.matcher, 'Bash|PowerShell');
  assert.match(claudeGroup.hooks[0].command, /scripts\/gh-guard\.ts/);

  const codex = JSON.parse(readFileSync(path.join(ROOT, '.codex', 'hooks.json'), 'utf8'));
  const [codexGroup] = codex.hooks.PreToolUse;
  assert.equal(codexGroup.matcher, '^Bash$');
  assert.match(codexGroup.hooks[0].command, /scripts\/gh-guard\.ts/);
  assert.match(codexGroup.hooks[0].commandWindows, /scripts\/gh-guard\.ts/);
});
