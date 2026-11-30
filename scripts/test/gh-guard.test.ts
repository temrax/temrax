// The client hook that lets only single read calls of `gh` through. The payloads have the shape
// Claude Code and Codex send to a PreToolUse hook; nothing here runs `gh`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';

import { decide, judgeCommandLine } from '../gh-guard.ts';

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

test('refused: every form in the table is denied', () => {
  for (const [name, line] of REFUSED) {
    assert.ok(judgeCommandLine(line), `${name}: ${JSON.stringify(line)}`);
  }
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
