// End-to-end: the pre-push hook and the router job ID of the records. A verdict or role result
// names its router job by a UUID Temrax itself makes (`job.id`); that one value is no session or
// thread identifier, so on `refs/temrax/verdicts` and `refs/temrax/results` a match of the UUID
// rule class that is exactly the value of `job.id` of an exactly read record is not a hit. Every
// other place, blob, ref and rule is checked as before. Real `git push` from a sandbox whose
// core.hooksPath is this folder; gitleaks must be on PATH. UUIDs are made at run time, so this file
// holds none. Records are invented.
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test, type TestContext } from 'node:test';

import {
  canonicalGovernanceText,
  parseGovernanceRecord,
} from '../../packages/schema/src/governance.ts';
import { HOOKS_FOLDER, createSandbox, writePrivateList, type Sandbox } from './sandbox.ts';

const STORE_ENVIRONMENT = {
  GIT_AUTHOR_NAME: 'Temrax verify',
  GIT_AUTHOR_EMAIL: 'verify@temrax.invalid',
  GIT_COMMITTER_NAME: 'Temrax verify',
  GIT_COMMITTER_EMAIL: 'verify@temrax.invalid',
};
const fixture = (kind: string): Record<string, any> =>
  JSON.parse(
    readFileSync(
      new URL(`../../packages/schema/test/fixtures/governance-v1/${kind}.json`, import.meta.url),
      'utf8',
    ),
  );

/** A sandbox with the hooks, a private list holding a rule of the UUID class too, and a remote. */
function hookedSandbox(t: TestContext): { sandbox: Sandbox; remote: string } {
  const sandbox = createSandbox();
  t.after(() => sandbox.dispose());
  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);
  const privateFile = writePrivateList(path.join(sandbox.root, 'private'));
  // The private part may name the same class: the exemption holds for both lists.
  writeFileSync(
    privateFile,
    `${readFileSync(privateFile, 'utf8')}Z12 i [0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}\n`,
  );
  sandbox.git(['config', 'temrax.privateCheck', privateFile]);
  const remote = path.join(sandbox.root, 'remote.git');
  sandbox.git(['init', '-q', '--bare', remote], { cwd: sandbox.root });
  return { sandbox, remote };
}

function output(sandbox: Sandbox, args: readonly string[], input?: string, env = {}): string {
  const result = sandbox.git(args, { input, env: { ...sandbox.env, ...env } });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr}`);
  return result.stdout.trim();
}

/** A root store commit whose tree holds `texts`, each named by its SHA-256, with `message`. */
function storeCommit(sandbox: Sandbox, texts: readonly string[], message: string): string {
  const entries = texts.map((text) => {
    const blob = output(sandbox, ['hash-object', '-w', '--stdin'], text);
    return `100644 blob ${blob}\t${createHash('sha256').update(text, 'utf8').digest('hex')}`;
  });
  const tree = output(sandbox, ['mktree'], `${entries.join('\n')}\n`);
  return output(sandbox, ['commit-tree', tree, '-m', message], undefined, STORE_ENVIRONMENT);
}

/** The canonical text of a fixture record with `change` applied, read back by its reader. */
function recordText(
  kind: 'verdict' | 'role-result',
  change: (record: Record<string, any>) => void,
): string {
  const record = fixture(kind);
  change(record);
  return canonicalGovernanceText(parseGovernanceRecord(JSON.stringify(record), kind));
}

function push(sandbox: Sandbox, remote: string, spec: string) {
  return sandbox.git(['push', '-q', remote, spec]);
}

function blockedByUuidRule(result: { status: number | null; stderr: string }, label: string) {
  assert.notEqual(result.status, 0, label);
  assert.match(result.stderr, /\[Z12\]/, label);
}

test('a UUID only in job.id of an exactly read verdict or role result is no hit', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  const id = randomUUID();
  const verdict = recordText('verdict', (r) => (r.job.id = id));
  const result = recordText('role-result', (r) => (r.job.id = id));
  const pushed = push(
    sandbox,
    remote,
    `${storeCommit(sandbox, [verdict], 'temrax verdict')}:refs/temrax/verdicts`,
  );
  assert.equal(pushed.status, 0, pushed.stderr);
  const results = push(
    sandbox,
    remote,
    `${storeCommit(sandbox, [result], 'temrax role-result')}:refs/temrax/results`,
  );
  assert.equal(results.status, 0, results.stderr);
  // Twin, to an empty remote: the same UUID in a second field of the same verdict is a hit there.
  const fresh = path.join(sandbox.root, 'fresh.git');
  sandbox.git(['init', '-q', '--bare', fresh], { cwd: sandbox.root });
  const twice = recordText('verdict', (r) => {
    r.job.id = id;
    r.binding.view.paths = [`packages/toy/src/${id}.ts`];
  });
  blockedByUuidRule(
    push(sandbox, fresh, `${storeCommit(sandbox, [twice], 'temrax verdict')}:refs/temrax/verdicts`),
    'the UUID also in a view path',
  );
  // A UUID inside a longer job ID lies wholly inside the value: no hit.
  const longer = recordText('verdict', (r) => (r.job.id = `job.${id}`));
  const passed = push(
    sandbox,
    fresh,
    `${storeCommit(sandbox, [longer], 'temrax verdict')}:refs/temrax/verdicts`,
  );
  assert.equal(passed.status, 0, passed.stderr);
});

test('a blob the record reader does not take exactly is scanned whole', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  const id = randomUUID();
  const canonical = recordText('verdict', (r) => (r.job.id = id));
  const extra = JSON.stringify({ ...JSON.parse(canonical), extra: true });
  const spaced = JSON.stringify(JSON.parse(canonical), null, 2);
  for (const [label, text] of [
    ['an extra field', extra],
    ['not the canonical text', spaced],
    ['a role result read as a verdict', recordText('role-result', (r) => (r.job.id = id))],
  ] as const)
    blockedByUuidRule(
      push(
        sandbox,
        remote,
        `${storeCommit(sandbox, [text], 'temrax verdict')}:refs/temrax/verdicts`,
      ),
      label,
    );
  // Twin: the canonical verdict passes.
  const passed = push(
    sandbox,
    remote,
    `${storeCommit(sandbox, [canonical], 'temrax verdict')}:refs/temrax/verdicts`,
  );
  assert.equal(passed.status, 0, passed.stderr);
});

test('on another record ref and on a branch the same UUID is a hit as before', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  const id = randomUUID();
  const verdict = recordText('verdict', (r) => (r.job.id = id));
  for (const [ref, message] of [
    ['refs/temrax/choices', 'temrax contract-choice'],
    ['refs/temrax/contracts', 'temrax contract revision'],
  ] as const)
    blockedByUuidRule(
      push(sandbox, remote, `${storeCommit(sandbox, [verdict], message)}:${ref}`),
      ref,
    );
  // A branch file holding the record: the noreply author commits it, the UUID is a hit.
  sandbox.write('records/verdict.json', verdict);
  sandbox.git(['add', '--', 'records/verdict.json']);
  sandbox.git(['config', 'core.hooksPath', path.join(sandbox.root, 'no-hooks')]);
  sandbox.git(['commit', '-q', '-m', 'Add a record file']);
  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);
  blockedByUuidRule(push(sandbox, remote, 'HEAD:refs/heads/main'), 'a branch file');
  // Twin: the same record on the verdicts store passes.
  const passed = push(
    sandbox,
    remote,
    `${storeCommit(sandbox, [verdict], 'temrax verdict')}:refs/temrax/verdicts`,
  );
  assert.equal(passed.status, 0, passed.stderr);
});

test('a hooks folder without packages/schema exempts nothing and still runs every hook', (t) => {
  const { sandbox, remote } = hookedSandbox(t);
  // A copy of the hooks with no packages folder beside it: the record reader cannot load.
  const copied = path.join(sandbox.root, 'copy', '.githooks');
  cpSync(HOOKS_FOLDER, copied, { recursive: true });
  sandbox.git(['config', 'core.hooksPath', copied]);
  const id = randomUUID();
  const verdict = recordText('verdict', (r) => (r.job.id = id));
  // pre-commit runs as always: a clean file commits, a UUID in a file is a hit.
  sandbox.write('notes.md', 'plain\n');
  sandbox.git(['add', '--', 'notes.md']);
  const clean = sandbox.git(['commit', '-q', '-m', 'Add notes']);
  assert.equal(clean.status, 0, clean.stderr);
  sandbox.write('leak.md', `session ${randomUUID()}\n`);
  sandbox.git(['add', '--', 'leak.md']);
  blockedByUuidRule(sandbox.git(['commit', '-q', '-m', 'Leak']), 'pre-commit of a UUID');
  // pre-push: without the reader the verdict is scanned whole, so its job ID is a hit.
  blockedByUuidRule(
    push(
      sandbox,
      remote,
      `${storeCommit(sandbox, [verdict], 'temrax verdict')}:refs/temrax/verdicts`,
    ),
    'a verdict without the record reader',
  );
  // Twin: the repository's own hooks, which load the reader, take the same verdict.
  sandbox.git(['config', 'core.hooksPath', HOOKS_FOLDER]);
  const passed = push(
    sandbox,
    remote,
    `${storeCommit(sandbox, [verdict], 'temrax verdict')}:refs/temrax/verdicts`,
  );
  assert.equal(passed.status, 0, passed.stderr);
});
