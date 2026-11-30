// The client hook that blocks direct writing `gh` calls. The payloads have the shape Claude Code
// and Codex send to a PreToolUse hook; nothing here runs `gh`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { decide, findBlockedCalls } from '../gh-guard.ts';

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

test('a direct gh pr create is blocked in a Claude Code session, with a message naming the command', () => {
  const result = runGuard(claudePayload('gh pr create --title "Add x" --body-file body.md'));

  assert.equal(result.status, 0);
  assert.ok(result.denied);
  assert.match(result.reason, /direct "gh pr create" is blocked/);
  assert.match(result.reason, /node scripts\/checked-gh\.ts pr create/);
});

test('a direct gh pr create is blocked in a Codex session and through the PowerShell tool', () => {
  assert.ok(runGuard(codexPayload('gh pr create --fill')).denied);
  const powershell = runGuard(claudePayload('& gh.exe pr create --title x', 'PowerShell'));
  assert.ok(powershell.denied);
});

test('read calls pass', () => {
  for (const command of [
    'gh pr view 7',
    'gh pr view 7 --json state,mergeStateStatus',
    'gh pr list --state open',
    'gh pr checks 7',
    'gh pr diff 7',
    'gh issue view 3',
    'gh run list --limit 5',
    'gh api repos/temrax/temrax/pulls/7',
    'gh api --method GET repos/temrax/temrax/rulesets',
    'gh api user --jq .login',
    'gh pr --help',
    'node scripts/checked-gh.ts pr create --title "x" --body-file body.md',
    'git commit -F message.txt',
  ]) {
    const result = runGuard(codexPayload(command));
    assert.equal(result.status, 0, command);
    assert.ok(!result.denied, `${command}: ${result.reason}`);
  }
});

test('every writing pr and issue subcommand is blocked', () => {
  for (const subcommand of ['create', 'edit', 'comment', 'review', 'merge', 'close', 'reopen']) {
    assert.deepEqual(findBlockedCalls(`gh pr ${subcommand} 7`), [`gh pr ${subcommand}`]);
    assert.deepEqual(findBlockedCalls(`gh issue ${subcommand} 3`), [`gh issue ${subcommand}`]);
  }
  assert.deepEqual(findBlockedCalls('gh pr ready 7'), ['gh pr ready']);
});

test('writing gh api calls are blocked: another method, fields or an input file', () => {
  for (const command of [
    'gh api -X POST repos/x/y/issues',
    'gh api -XPATCH repos/x/y',
    'gh api --method=PUT repos/x/y/pulls/2/update-branch',
    'gh api repos/x/y/issues -f title=x',
    'gh api repos/x/y/issues -F title=x',
    'gh api repos/x/y/issues --field title=x',
    'gh api repos/x/y/issues --raw-field=title=x',
    'gh api repos/x/y/issues --input body.json',
    'gh api graphql -f query=x',
  ]) {
    assert.deepEqual(findBlockedCalls(command), ['gh api (writing)'], command);
  }
});

test('calls are found after separators, behind a path and inside a quoted command line', () => {
  assert.deepEqual(findBlockedCalls('cd repo && gh pr list; gh pr merge 7 --squash'), [
    'gh pr merge',
  ]);
  assert.deepEqual(findBlockedCalls('"C:\\Program Files\\GitHub CLI\\gh.exe" pr comment 7'), [
    'gh pr comment',
  ]);
  assert.deepEqual(findBlockedCalls('/usr/bin/gh issue close 3'), ['gh issue close']);
  assert.deepEqual(findBlockedCalls(`bash -c 'gh pr review 7 --approve'`), ['gh pr review']);
  assert.deepEqual(findBlockedCalls('echo $(gh pr create --title x)'), ['gh pr create']);
});

test('an argument vector payload is checked word by word', () => {
  const result = runGuard({
    tool_name: 'Bash',
    tool_input: { command: ['gh', 'pr', 'edit', '7'] },
  });

  assert.ok(result.denied);
  assert.match(result.reason, /"gh pr edit"/);
});

test('a tool call without a command passes; an unreadable payload blocks', () => {
  assert.ok(!runGuard({ tool_name: 'Read', tool_input: { file_path: 'x' } }).denied);
  assert.ok(runGuard('not json').denied);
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

test('options before the subcommand do not hide a write; a read with them still passes', () => {
  assert.deepEqual(findBlockedCalls('gh pr --repo=o/r create --title x --body-file b.md'), [
    'gh pr create',
  ]);
  assert.deepEqual(findBlockedCalls('gh pr -R o/r merge 7 --squash'), ['gh pr merge']);
  assert.deepEqual(findBlockedCalls('gh issue --repo o/r comment 3 --body-file b.md'), [
    'gh issue comment',
  ]);
  assert.deepEqual(findBlockedCalls('gh pr --repo o/r view 7'), []);
});

test('clustered and glued short options of gh api are classified or denied', () => {
  assert.deepEqual(findBlockedCalls('gh api repos/o/r/issues/7/comments -iF body=@b.md'), [
    'gh api (writing)',
  ]);
  assert.deepEqual(findBlockedCalls('gh api -iX DELETE repos/o/r/issues/7'), ['gh api (writing)']);
  assert.deepEqual(findBlockedCalls('gh api -X=PATCH repos/o/r'), ['gh api (writing)']);
  assert.deepEqual(findBlockedCalls('gh api -X=GET repos/o/r'), []);
  assert.deepEqual(findBlockedCalls('gh api -XGET repos/o/r -H Accept:x -q .name'), []);
});

test('line continuations of Bash and PowerShell are joined before reading the command', () => {
  const bash = ['gh api repos/o/r/issues \\', '  -f title=x'].join('\n');
  const powershell = ['gh api repos/o/r/issues `', '  -f title=x'].join('\r\n');

  assert.deepEqual(findBlockedCalls(bash), ['gh api (writing)']);
  assert.deepEqual(findBlockedCalls(powershell), ['gh api (writing)']);
  assert.deepEqual(findBlockedCalls('gh pr `create --title x'), ['gh pr create']);
});

test('a redirection does not end the command: options after it still count', () => {
  for (const command of [
    'gh api repos/o/r/issues >response.json -X POST -f title=x',
    'gh api repos/o/r/issues 2>&1 -X POST',
    'gh api repos/o/r/issues &> out.txt --input body.json',
    'gh api repos/o/r/issues < /dev/null -f title=x',
  ]) {
    assert.deepEqual(findBlockedCalls(command), ['gh api (writing)'], command);
  }
  assert.deepEqual(findBlockedCalls('gh pr view 7 2>&1 | head -5'), []);
  assert.deepEqual(findBlockedCalls('gh pr list >out.txt; gh pr merge 7'), ['gh pr merge']);
});

test('options before the group do not hide a write', () => {
  assert.deepEqual(findBlockedCalls('gh --repo=o/r pr create --title x --body-file b.md'), [
    'gh pr create',
  ]);
  assert.deepEqual(findBlockedCalls('gh -R o/r issue edit 3'), ['gh issue edit']);
  assert.deepEqual(findBlockedCalls('gh --repo o/r pr view 7'), []);
});

test('a payload that cannot be read is denied with exit code 0', () => {
  const reason = decide(() => {
    throw Object.assign(new Error('read failed'), { code: 'EAGAIN' });
  });

  assert.match(reason ?? '', /could not be read; blocked/);
});

test('shell syntax cannot hide a write: words are judged without structure', () => {
  // A file descriptor before a redirection, ahead of the group.
  assert.deepEqual(findBlockedCalls('gh 2>/dev/null pr create --title x --body-file b.md'), [
    'gh pr create',
  ]);
  // An escaped quote inside a Bash string.
  assert.deepEqual(findBlockedCalls('gh api repos/o/r/issues -H "X-Note: a\\"b" -f title=x'), [
    'gh api (writing)',
  ]);
  // A grouped PowerShell argument.
  assert.deepEqual(findBlockedCalls("gh api repos/o/r/issues -H ('X-Note: x') -f title=x"), [
    'gh api (writing)',
  ]);
  // A here-string body and a cmd caret continuation.
  assert.deepEqual(findBlockedCalls("$b = @'\nx\n'@; gh pr comment 7 --body $b"), [
    'gh pr comment',
  ]);
  assert.deepEqual(findBlockedCalls('gh api repos/o/r/issues ^\r\n -F title=x'), [
    'gh api (writing)',
  ]);
});

test('glued values of gh api read options are not mistaken for writes', () => {
  assert.deepEqual(findBlockedCalls('gh api -HAccept:application/vnd.github+json repos/o/r'), []);
  assert.deepEqual(findBlockedCalls('gh api -q.full_name repos/o/r'), []);
  assert.deepEqual(findBlockedCalls('gh api -iXGET repos/o/r'), []);
  assert.deepEqual(findBlockedCalls('gh api -iXPOST repos/o/r'), ['gh api (writing)']);
  assert.deepEqual(findBlockedCalls('gh api -Z repos/o/r'), ['gh api (writing)']);
});

test('the checked command passes on its own; next to a direct gh call it is judged with it', () => {
  assert.deepEqual(
    findBlockedCalls('node scripts/checked-gh.ts pr merge 7 --squash --match-head-commit abc'),
    [],
  );
  assert.deepEqual(
    findBlockedCalls('node scripts/checked-gh.ts pr comment 7 --body-file b.md; gh pr view 7'),
    ['gh pr comment'],
  );
  assert.deepEqual(findBlockedCalls('gh run list --limit 5; gh pr checks 7'), []);
});
