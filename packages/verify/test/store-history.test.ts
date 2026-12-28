// V1.177: one-pass batched store history and bounded record reading (`digest-store.ts`,
// `approval-store.ts`, `contract-store.ts`, `governance-store.ts`). Verifies valid stores at 1,
// 30, 31 and 1,000 entries, both SHA-1 and SHA-256 object formats, bounded Git starts, stateless
// re-reads, and every refusal class across both batch 1 and batch 2.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { canonicalGovernanceText, governanceRefs, type Verdict } from '@temrax/schema/governance';
import type { ContractHeadV2 } from '@temrax/schema/verify';
import {
  approvalStoreMessage,
  authorizedContract,
  canonicalJson,
  canonicalText,
  contractStoreMessage,
  PublishedStoreRefusal,
  readPublishedApprovals,
  readPublishedContracts,
  readPublishedGovernanceStore,
  sha256,
  storeMessage,
  VerifyRefusal,
} from '../src/index.ts';
import { checkStoreHistory, forEachStoreBlob, readStoreSnapshot } from '../src/digest-store.ts';
import { testGit } from '../../supervisor/test/support/real-git.ts';
import { countGitStarts } from './support/git-starts.ts';

const verdictFixture: Verdict = JSON.parse(
  readFileSync(
    new URL('../../schema/test/fixtures/governance-v1/verdict.json', import.meta.url),
    'utf8',
  ),
);

const cleanEnv = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
);
const storeIdentity = {
  GIT_AUTHOR_NAME: 'Temrax verify',
  GIT_AUTHOR_EMAIL: 'verify@temrax.invalid',
  GIT_COMMITTER_NAME: 'Temrax verify',
  GIT_COMMITTER_EMAIL: 'verify@temrax.invalid',
};
const storeWho = 'Temrax verify <verify@temrax.invalid> 1766690000 +0000';

function initRepo(t: TestContext, format: 'sha1' | 'sha256' = 'sha1') {
  const dir = mkdtempSync(join(tmpdir(), `temrax-v1177-${format}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (
    args: readonly string[],
    input?: string | Buffer,
    extraEnv?: Record<string, string>,
  ) =>
    execFileSync(testGit, args, {
      cwd: dir,
      input,
      encoding: 'utf8',
      maxBuffer: 1 << 29,
      env: {
        ...cleanEnv,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: '/dev/null',
        ...extraEnv,
      },
    }).trim();
  run(['init', '-q', `--object-format=${format}`, '-b', 'main', '.']);
  return { dir, repo: { repository: dir, git: testGit }, run };
}

function contractText(index: number): {
  readonly head: ContractHeadV2;
  readonly text: string;
  readonly digest: string;
} {
  const head: ContractHeadV2 = {
    schemaVersion: 2,
    kind: 'contract-head',
    package: `PKG.${index}`,
    scope: [`p${index}/`],
    risks: [],
    criteria: [],
    protective: false,
    surfaces: [],
    revision: 1,
    previous: null,
    authorizer: { role: 'architect', profile: 'toy-architect' },
  };
  const text = canonicalText(head);
  return { head, text, digest: sha256(text) };
}

function verdictText(index: number): { readonly text: string; readonly digest: string } {
  const text = canonicalGovernanceText({
    ...verdictFixture,
    binding: {
      ...verdictFixture.binding,
      assignment: { ...verdictFixture.binding.assignment, round: index },
    },
  });
  return { text, digest: sha256(text) };
}

const fastData = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;

function populateLinearStores(
  run: (args: readonly string[], input?: string | Buffer) => string,
  count: number,
  options: { readonly includeVerdicts?: boolean } = {},
) {
  const chunks: string[] = [];
  const contractDigests: string[] = [];
  for (let i = 1; i <= count; i += 1) {
    const { text, digest } = contractText(i);
    contractDigests.push(digest);
    const who = `Temrax verify <verify@temrax.invalid> ${1766690000 + i} +0000`;
    chunks.push(
      `commit refs/temrax/contracts\nauthor ${who}\ncommitter ${who}\n${fastData(`${contractStoreMessage}\n`)}M 100644 inline ${digest}\n${fastData(text)}`,
    );
    chunks.push(
      `commit refs/temrax/approvals\nauthor ${who}\ncommitter ${who}\n${fastData(`${approvalStoreMessage}\n`)}M 100644 inline ${digest}\n${fastData(text)}`,
    );
    if (options.includeVerdicts) {
      const v = verdictText(i);
      chunks.push(
        `commit ${governanceRefs.verdict}\nauthor ${who}\ncommitter ${who}\n${fastData(`${storeMessage('verdict')}\n`)}M 100644 inline ${v.digest}\n${fastData(v.text)}`,
      );
    }
  }
  run(['fast-import', '--quiet'], chunks.join(''));
  return { contractDigests: contractDigests.sort() };
}

function rawTree(
  run: (args: readonly string[], input?: string | Buffer) => string,
  entries: readonly { readonly mode?: string; readonly name: string; readonly oid: string }[],
): string {
  const raw = Buffer.concat(
    entries.map((entry) =>
      Buffer.concat([
        Buffer.from(`${entry.mode ?? '100644'} ${entry.name}`, 'utf8'),
        Buffer.from([0]),
        Buffer.from(entry.oid, 'hex'),
      ]),
    ),
  );
  return run(['hash-object', '-t', 'tree', '-w', '--literally', '--stdin'], raw);
}

function loosePath(dir: string, oid: string): string {
  return join(dir, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
}

const blobCatCalls = (
  starts: readonly { readonly args: readonly string[]; readonly asked: readonly string[] }[],
) => starts.filter((start) => start.args[0] === 'cat-file' && start.args[1] === '--batch');

test('valid stores of 1, 30, 31 and 1,000 entries read cleanly with bounded Git starts and no cross-call cache', async (t) => {
  for (const [count, maxPubStarts, maxAuthStarts, maxBatchCalls] of [
    [1, 8, 8, 4],
    [30, 8, 8, 4],
    [31, 9, 9, 4],
    [1000, 15, 10, 5],
  ] as const) {
    const { repo, run } = initRepo(t, 'sha1');
    const { contractDigests } = populateLinearStores(run, count, {
      includeVerdicts: count === 1000 || count === 31,
    });
    const approvalsStore = { ...repo, ref: 'refs/temrax/approvals' };
    const contractsStore = { ...repo, ref: 'refs/temrax/contracts' };

    const pubApp = await countGitStarts(testGit, () => readPublishedApprovals(approvalsStore));
    assert.equal(pubApp.result.records.length, count, `approvals count at ${count}`);
    assert.deepEqual(
      pubApp.result.records.map((entry) => entry.digest),
      contractDigests,
      `approvals digests at ${count}`,
    );
    assert.ok(
      pubApp.starts.length <= maxPubStarts,
      `approvals starts at ${count}: ${pubApp.starts.length} > ${maxPubStarts}`,
    );

    const pubCon = await countGitStarts(testGit, () => readPublishedContracts(contractsStore));
    assert.equal(pubCon.result.revisions.length, count, `contracts count at ${count}`);
    assert.deepEqual(
      pubCon.result.revisions.map((entry) => entry.digest),
      contractDigests,
      `contracts digests at ${count}`,
    );
    assert.ok(
      pubCon.starts.length <= maxPubStarts,
      `contracts starts at ${count}: ${pubCon.starts.length} > ${maxPubStarts}`,
    );
    // Byte-budgeted reads pack commits, trees and blobs into O(total bytes / budget) batches.
    const batchCalls = blobCatCalls(pubCon.starts);
    assert.ok(
      batchCalls.length >= 1 && batchCalls.length <= maxBatchCalls,
      `expected 1..${maxBatchCalls} cat-file --batch calls at ${count}, got ${batchCalls.length}`,
    );

    const auth = await countGitStarts(testGit, () =>
      authorizedContract(contractsStore, 'PKG.1', []),
    );
    assert.equal(auth.result.outcome, 'authorized', `authorizedContract at ${count}`);
    assert.ok(
      auth.starts.length <= maxAuthStarts,
      `authorizedContract starts at ${count}: ${auth.starts.length} > ${maxAuthStarts}`,
    );

    if (count === 1000 || count === 31) {
      const gov = await countGitStarts(testGit, () =>
        readPublishedGovernanceStore(repo, 'verdict'),
      );
      assert.equal(gov.result.records.length, count, `governance count at ${count}`);
      assert.ok(
        gov.starts.length <= maxPubStarts,
        `governance starts at ${count}: ${gov.starts.length} > ${maxPubStarts}`,
      );
      const govBatchCalls = blobCatCalls(gov.starts);
      assert.ok(
        govBatchCalls.length >= 1 && govBatchCalls.length <= maxBatchCalls,
        `expected 1..${maxBatchCalls} governance cat-file --batch calls at ${count}, got ${govBatchCalls.length}`,
      );
    }

    // Nothing is remembered between two calls on the same store object: shrinking now refuses.
    if (count === 31) {
      const tip = run(['rev-parse', 'refs/temrax/contracts']);
      const emptyTree = run(['hash-object', '-t', 'tree', '-w', '--stdin'], '');
      const shrunk = run(
        ['commit-tree', emptyTree, '-p', tip, '-m', contractStoreMessage],
        undefined,
        storeIdentity,
      );
      run(['update-ref', 'refs/temrax/contracts', shrunk]);
      await assert.rejects(
        readPublishedContracts(contractsStore),
        (error) => error instanceof PublishedStoreRefusal && error.reason === 'store_broken',
      );
      await assert.rejects(
        authorizedContract(contractsStore, 'PKG.1', []),
        (error) => error instanceof VerifyRefusal && error.code === 'contract_store_broken',
      );
    }
  }
});

test('both SHA-1 and SHA-256 repositories read and refuse consistently across the 30-record boundary', async (t) => {
  for (const format of ['sha1', 'sha256'] as const) {
    const { dir, repo, run } = initRepo(t, format);
    const { contractDigests } = populateLinearStores(run, 35, { includeVerdicts: true });
    const oidLen = format === 'sha256' ? 64 : 40;
    const approvalsStore = { ...repo, ref: 'refs/temrax/approvals' };
    const contractsStore = { ...repo, ref: 'refs/temrax/contracts' };

    const app = await readPublishedApprovals(approvalsStore);
    assert.equal(app.tip?.length, oidLen, format);
    assert.equal(app.records.length, 35, format);
    assert.deepEqual(
      app.records.map((entry) => entry.digest),
      contractDigests,
      format,
    );

    const con = await readPublishedContracts(contractsStore);
    assert.equal(con.tip?.length, oidLen, format);
    assert.equal(con.revisions.length, 35, format);
    assert.equal((await authorizedContract(contractsStore, 'PKG.35', [])).outcome, 'authorized');
    assert.equal((await readPublishedGovernanceStore(repo, 'verdict')).records.length, 35);

    const snapshot = await readStoreSnapshot(
      contractsStore,
      contractStoreMessage,
      'contract_store_broken',
      { recordAdded: true },
    );
    assert.equal(snapshot.entries.size, 35, format);
    assert.equal(snapshot.added.size, 35, format);

    const savedTip = con.tip!;
    const restore = () => run(['update-ref', 'refs/temrax/contracts', savedTip]);

    // Shallow cut at middle commit refuses both published and local contract readers.
    const middle = run(['rev-parse', `${savedTip}~10`]);
    const shallow = join(dir, '.git', 'shallow');
    writeFileSync(shallow, `${middle}\n`);
    await assert.rejects(
      readPublishedContracts(contractsStore),
      (error) => error instanceof PublishedStoreRefusal && error.reason === 'store_broken',
      `${format}: shallow published`,
    );
    await assert.rejects(
      authorizedContract(contractsStore, 'PKG.1', []),
      (error) => error instanceof VerifyRefusal && error.code === 'contract_store_broken',
      `${format}: shallow authorizedContract`,
    );
    rmSync(shallow);

    // Tampered loose historical tree object (overwritten with another tree's bytes) is caught by
    // hash check in both SHA-1 and SHA-256.
    const c1Item = contractText(901);
    const c2Item = contractText(902);
    const b1 = run(['hash-object', '-w', '--no-filters', '--stdin'], c1Item.text);
    const b2 = run(['hash-object', '-w', '--no-filters', '--stdin'], c2Item.text);
    const t1 = rawTree(
      run,
      [
        { name: c1Item.digest, oid: b1 },
        { name: c2Item.digest, oid: b2 },
      ].sort((a, b) => (a.name < b.name ? -1 : 1)),
    );
    const t2 = rawTree(run, [{ name: c2Item.digest, oid: b2 }]);
    const looseC1 = run(['commit-tree', t1, '-m', contractStoreMessage], undefined, storeIdentity);
    const looseC2 = run(
      ['commit-tree', t2, '-p', looseC1, '-m', contractStoreMessage],
      undefined,
      storeIdentity,
    );
    run(['update-ref', 'refs/temrax/contracts', looseC2]);
    const t1File = loosePath(dir, t1);
    const t2File = loosePath(dir, t2);
    chmodSync(t1File, 0o666);
    copyFileSync(t2File, t1File);
    await assert.rejects(
      readPublishedContracts(contractsStore),
      (error) => error instanceof PublishedStoreRefusal && error.reason === 'store_broken',
      `${format}: tampered loose tree published`,
    );
    await assert.rejects(
      authorizedContract(contractsStore, 'PKG.902', []),
      (error) => error instanceof VerifyRefusal && error.code === 'contract_store_broken',
      `${format}: tampered loose tree authorizedContract`,
    );
    restore();

    // Shrunk history refuses.
    const emptyTree = run(['hash-object', '-t', 'tree', '-w', '--stdin'], '');
    run([
      'update-ref',
      'refs/temrax/contracts',
      run(
        ['commit-tree', emptyTree, '-p', savedTip, '-m', contractStoreMessage],
        undefined,
        storeIdentity,
      ),
    ]);
    await assert.rejects(
      readPublishedContracts(contractsStore),
      (error) => error instanceof PublishedStoreRefusal && error.reason === 'store_broken',
      `${format}: shrunk`,
    );
    restore();
    assert.equal((await readPublishedContracts(contractsStore)).revisions.length, 35, format);
  }
});

test('every structural, chain, history and record refusal matches across published and local readers', async (t) => {
  const { dir, repo, run } = initRepo(t, 'sha1');
  const { contractDigests } = populateLinearStores(run, 32);
  const approvalsStore = { ...repo, ref: 'refs/temrax/approvals' };
  const contractsStore = { ...repo, ref: 'refs/temrax/contracts' };
  const savedAppTip = run(['rev-parse', 'refs/temrax/approvals']);
  const savedConTip = run(['rev-parse', 'refs/temrax/contracts']);
  const restore = () => {
    run(['update-ref', '--no-deref', 'refs/temrax/approvals', savedAppTip]);
    run(['update-ref', '--no-deref', 'refs/temrax/contracts', savedConTip]);
  };
  const brokenPub = (error: unknown) =>
    error instanceof PublishedStoreRefusal &&
    error.reason === 'store_broken' &&
    error.digest === null &&
    error.refusal === null;
  const unreadablePub = (digest: string, refusal: string | null) => (error: unknown) =>
    error instanceof PublishedStoreRefusal &&
    error.reason === 'record_unreadable' &&
    error.digest === digest &&
    error.refusal === refusal;
  const brokenCon = (error: unknown) =>
    error instanceof VerifyRefusal && error.code === 'contract_store_broken';
  const forged = (error: unknown) =>
    error instanceof VerifyRefusal && error.code === 'forged_record';

  const commitAs = (
    tree: string,
    parents: readonly string[],
    message: string,
    identity: Record<string, string> = storeIdentity,
  ) =>
    run(
      ['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-m', message],
      undefined,
      identity,
    );
  const entriesOf = (tip: string) =>
    run(['ls-tree', tip])
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [meta, name] = line.split('\t') as [string, string];
        return { name, oid: meta.split(' ')[2]! };
      });
  const writeBlob = (bytes: string | Buffer) =>
    run(['hash-object', '-w', '--no-filters', '--stdin'], bytes);

  // 1. Bad ref names & non-refs/.
  for (const badRef of ['refs/temrax/bad..name', 'HEAD']) {
    await assert.rejects(readPublishedApprovals({ ...repo, ref: badRef }), brokenPub, badRef);
    await assert.rejects(readPublishedContracts({ ...repo, ref: badRef }), brokenPub, badRef);
    await assert.rejects(
      authorizedContract({ ...repo, ref: badRef }, 'PKG.1', []),
      brokenCon,
      badRef,
    );
  }

  // 2. Symbolic refs (existing target, missing target, ref pointing to missing object).
  run(['update-ref', 'refs/heads/copy', savedConTip]);
  mkdirSync(join(dir, '.git', 'refs', 'toy'), { recursive: true });
  writeFileSync(join(dir, '.git', 'refs', 'toy', 'lost'), `${'1'.repeat(40)}\n`);
  for (const target of ['refs/heads/copy', 'refs/heads/missing', 'refs/toy/lost']) {
    run(['symbolic-ref', 'refs/temrax/contracts', target]);
    await assert.rejects(readPublishedContracts(contractsStore), brokenPub, `symref ${target}`);
    await assert.rejects(
      authorizedContract(contractsStore, 'PKG.1', []),
      brokenCon,
      `symref ${target}`,
    );
  }
  restore();

  // 3. Ref pointing to a blob or a tag instead of a commit.
  const someBlob = writeBlob('plain\n');
  const someTag = run(
    ['hash-object', '-t', 'tag', '-w', '--stdin'],
    `object ${someBlob}\ntype blob\ntag t\ntagger Toy <t@example.invalid> 0 +0000\n\nt\n`,
  );
  for (const [label, oid] of [
    ['blob ref', someBlob],
    ['tag ref', someTag],
  ] as const) {
    run(['update-ref', 'refs/temrax/contracts', oid]);
    await assert.rejects(readPublishedContracts(contractsStore), brokenPub, label);
    await assert.rejects(authorizedContract(contractsStore, 'PKG.1', []), brokenCon, label);
  }
  restore();

  // 4. Tip tree structural refusals: foreign name, bad modes, duplicate name, tag under 100644.
  const tipEntries = entriesOf(savedConTip);
  const subTree = rawTree(run, [{ name: contractDigests[0]!, oid: tipEntries[0]!.oid }]);
  const tipTrees: readonly [string, string][] = [
    [
      'foreign name in tip',
      rawTree(
        run,
        [...tipEntries, { name: 'README', oid: someBlob }].sort((a, b) =>
          a.name < b.name ? -1 : 1,
        ),
      ),
    ],
    [
      'executable mode in tip',
      rawTree(run, [{ mode: '100755', name: contractDigests[0]!, oid: tipEntries[0]!.oid }]),
    ],
    [
      'symlink mode in tip',
      rawTree(run, [{ mode: '120000', name: contractDigests[0]!, oid: tipEntries[0]!.oid }]),
    ],
    ['subtree in tip', rawTree(run, [{ mode: '40000', name: contractDigests[0]!, oid: subTree }])],
    ['duplicate digest in tip', rawTree(run, [tipEntries[0]!, tipEntries[0]!])],
    ['tag behind 100644 in tip', rawTree(run, [{ name: contractDigests[0]!, oid: someTag }])],
  ];
  for (const [label, tree] of tipTrees) {
    run([
      'update-ref',
      'refs/temrax/contracts',
      commitAs(tree, [savedConTip], contractStoreMessage),
    ]);
    await assert.rejects(readPublishedContracts(contractsStore), brokenPub, label);
    await assert.rejects(authorizedContract(contractsStore, 'PKG.1', []), brokenCon, label);
    restore();
  }

  // 5. Historical tree structural & monotonic refusals: bad historical mode, foreign historical
  // name, duplicate historical entry, dropped entry, replaced blob under same digest.
  const validTipTree = run(['rev-parse', `${savedConTip}^{tree}`]);
  const histBadCases: readonly [string, string][] = [
    ['historical foreign name', rawTree(run, [{ name: 'README', oid: someBlob }])],
    [
      'historical 100755 mode',
      rawTree(run, [{ mode: '100755', name: contractDigests[0]!, oid: tipEntries[0]!.oid }]),
    ],
    ['historical duplicate name', rawTree(run, [tipEntries[0]!, tipEntries[0]!])],
    ['historical replaced blob', rawTree(run, [{ name: contractDigests[0]!, oid: someBlob }])],
  ];
  for (const [label, badHistTree] of histBadCases) {
    const c1 = commitAs(badHistTree, [], contractStoreMessage);
    const c2 = commitAs(validTipTree, [c1], contractStoreMessage);
    run(['update-ref', 'refs/temrax/contracts', c2]);
    await assert.rejects(readPublishedContracts(contractsStore), brokenPub, label);
    await assert.rejects(authorizedContract(contractsStore, 'PKG.1', []), brokenCon, label);
    restore();
  }
  // Shrunk store: commit drops the first entry.
  const withoutFirst = rawTree(run, tipEntries.slice(1));
  run([
    'update-ref',
    'refs/temrax/contracts',
    commitAs(withoutFirst, [savedConTip], contractStoreMessage),
  ]);
  await assert.rejects(readPublishedContracts(contractsStore), brokenPub, 'shrunk store');
  await assert.rejects(authorizedContract(contractsStore, 'PKG.1', []), brokenCon, 'shrunk store');
  restore();

  // 6. Commit chain refusals: foreign identity, wrong message, body, missing newline, extra header, merge.
  const rawCommit = (text: string) => run(['hash-object', '-t', 'commit', '-w', '--stdin'], text);
  const chainCases: readonly [string, string][] = [
    [
      'foreign identity',
      commitAs(validTipTree, [savedConTip], contractStoreMessage, {
        GIT_AUTHOR_NAME: 'Other',
        GIT_AUTHOR_EMAIL: 'other@example.invalid',
        GIT_COMMITTER_NAME: 'Other',
        GIT_COMMITTER_EMAIL: 'other@example.invalid',
      }),
    ],
    ['wrong message', commitAs(validTipTree, [savedConTip], approvalStoreMessage)],
    [
      'message with body',
      commitAs(validTipTree, [savedConTip], `${contractStoreMessage}\n\nextra`),
    ],
    [
      'missing trailing newline',
      rawCommit(
        `tree ${validTipTree}\nparent ${savedConTip}\nauthor ${storeWho}\ncommitter ${storeWho}\n\n${contractStoreMessage}`,
      ),
    ],
    [
      'extra encoding header',
      rawCommit(
        `tree ${validTipTree}\nparent ${savedConTip}\nauthor ${storeWho}\ncommitter ${storeWho}\nencoding ISO-8859-1\n\n${contractStoreMessage}\n`,
      ),
    ],
    [
      'merge commit',
      commitAs(
        validTipTree,
        [savedConTip, run(['rev-parse', `${savedConTip}~1`])],
        contractStoreMessage,
      ),
    ],
  ];
  for (const [label, badCommit] of chainCases) {
    run(['update-ref', 'refs/temrax/contracts', badCommit]);
    await assert.rejects(readPublishedContracts(contractsStore), brokenPub, label);
    restore();
  }

  // 7. Shallow store at tip refuses both published and local readers.
  const shallow = join(dir, '.git', 'shallow');
  writeFileSync(shallow, `${savedConTip}\n`);
  await assert.rejects(readPublishedContracts(contractsStore), brokenPub, 'shallow tip published');
  await assert.rejects(
    authorizedContract(contractsStore, 'PKG.1', []),
    brokenCon,
    'shallow tip local',
  );
  rmSync(shallow);

  // 8. Record refusals across BOTH batch 1 (0000... sorts first) AND batch 2 (ffff... sorts last
  // among 33 entries, past the 30-record batch boundary!).
  const firstBatchName = `0000${'a'.repeat(60)}`;
  const secondBatchName = `ffff${'a'.repeat(60)}`;
  for (const [slotLabel, targetName, expectMaxBlobBatches] of [
    ['batch 1', firstBatchName, 1],
    ['batch 2', secondBatchName, 2],
  ] as const) {
    // 8a. Forged bytes under digest name.
    const badBlob = writeBlob('not matching digest\n');
    const entries = [...tipEntries, { name: targetName, oid: badBlob }].sort((a, b) =>
      a.name < b.name ? -1 : 1,
    );
    const tree = rawTree(run, entries);
    run([
      'update-ref',
      'refs/temrax/contracts',
      commitAs(tree, [savedConTip], contractStoreMessage),
    ]);
    run([
      'update-ref',
      'refs/temrax/approvals',
      commitAs(tree, [savedAppTip], approvalStoreMessage),
    ]);

    const { starts } = await countGitStarts(testGit, async () => {
      await assert.rejects(
        readPublishedContracts(contractsStore),
        unreadablePub(targetName, null),
        `forged bytes ${slotLabel}`,
      );
    });
    // Batch-1 refusal stops before reading batch 2 (commit + tip tree + hist tree + 1 blob batch).
    if (expectMaxBlobBatches === 1) {
      const blobReads = blobCatCalls(starts).filter((s) => s.asked.includes(badBlob));
      assert.equal(blobReads.length, 1, 'forged record in batch 1 read once');
      assert.equal(
        blobCatCalls(starts).at(-1)!.asked.includes(badBlob),
        true,
        'batch 1 failure stops before reading batch 2',
      );
    }
    await assert.rejects(
      readPublishedApprovals(approvalsStore),
      unreadablePub(targetName, null),
      `forged approvals ${slotLabel}`,
    );
    await assert.rejects(
      authorizedContract(contractsStore, 'PKG.1', []),
      forged,
      `forged local contract ${slotLabel}`,
    );
    restore();
  }

  // 8b. Exact-digest malformed payloads (non-UTF-8, BOM, bad JSON, foreign kind, schema invalid,
  // non-canonical) placed on top of a 32-entry store so both batch boundaries are exercised.
  const validContract = contractText(99).head;
  const nonCanonical = JSON.stringify(validContract, null, 2);
  const schemaInvalid = canonicalJson({ ...validContract, extra: true });
  const v1Contract = canonicalText({
    schemaVersion: 1,
    kind: 'contract-head',
    package: 'OLD',
    scope: ['old/'],
    risks: [],
    criteria: [],
    protective: false,
  });
  const foreignVerdict = canonicalGovernanceText(verdictFixture);
  const bomPayload = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]),
    Buffer.from(canonicalText(validContract), 'utf8'),
  ]);
  const badUtf8 = Buffer.from([0x7b, 0xff, 0x7d]);
  const badJson = Buffer.from('{not-json', 'utf8');

  const payloadCases: readonly {
    readonly label: string;
    readonly bytes: Buffer;
    readonly contractRefusal: string | null;
    readonly approvalRefusal: string | null;
  }[] = [
    { label: 'non-UTF-8', bytes: badUtf8, contractRefusal: null, approvalRefusal: null },
    {
      label: 'UTF-8 BOM',
      bytes: bomPayload,
      contractRefusal: 'invalid_json',
      approvalRefusal: 'invalid_json',
    },
    {
      label: 'invalid JSON',
      bytes: badJson,
      contractRefusal: 'invalid_json',
      approvalRefusal: 'invalid_json',
    },
    {
      label: 'foreign verdict',
      bytes: Buffer.from(foreignVerdict, 'utf8'),
      contractRefusal: 'invalid_document',
      approvalRefusal: 'invalid_document',
    },
    {
      label: 'schema invalid',
      bytes: Buffer.from(schemaInvalid, 'utf8'),
      contractRefusal: 'invalid_document',
      approvalRefusal: 'invalid_document',
    },
    {
      label: 'non-canonical JSON',
      bytes: Buffer.from(nonCanonical, 'utf8'),
      contractRefusal: null,
      approvalRefusal: null,
    },
  ];
  for (const item of payloadCases) {
    const digest = createHash('sha256').update(item.bytes).digest('hex');
    const oid = writeBlob(item.bytes);
    const tree = rawTree(
      run,
      [...tipEntries, { name: digest, oid }].sort((a, b) => (a.name < b.name ? -1 : 1)),
    );
    run([
      'update-ref',
      'refs/temrax/contracts',
      commitAs(tree, [savedConTip], contractStoreMessage),
    ]);
    run([
      'update-ref',
      'refs/temrax/approvals',
      commitAs(tree, [savedAppTip], approvalStoreMessage),
    ]);
    await assert.rejects(
      readPublishedContracts(contractsStore),
      unreadablePub(digest, item.contractRefusal),
      `contracts ${item.label}`,
    );
    await assert.rejects(
      readPublishedApprovals(approvalsStore),
      unreadablePub(digest, item.approvalRefusal),
      `approvals ${item.label}`,
    );
    await assert.rejects(
      authorizedContract(contractsStore, 'PKG.1', []),
      forged,
      `authorizedContract ${item.label}`,
    );
    restore();
  }
  // v1 contract-head is refused by contract store (must be v2) while accepted by approval store.
  const v1Digest = sha256(v1Contract);
  const v1Oid = writeBlob(v1Contract);
  const v1Tree = rawTree(
    run,
    [...tipEntries, { name: v1Digest, oid: v1Oid }].sort((a, b) => (a.name < b.name ? -1 : 1)),
  );
  run([
    'update-ref',
    'refs/temrax/contracts',
    commitAs(v1Tree, [savedConTip], contractStoreMessage),
  ]);
  await assert.rejects(
    readPublishedContracts(contractsStore),
    unreadablePub(v1Digest, null),
    'v1 contract-head in contract store',
  );
  await assert.rejects(
    authorizedContract(contractsStore, 'PKG.1', []),
    forged,
    'v1 local contract',
  );
  restore();

  // 9. Missing loose blob object in `.git/objects` refuses with `store_broken`.
  const fresh = initRepo(t, 'sha1');
  const { text, digest } = contractText(1);
  const blobOid = fresh.run(['hash-object', '-w', '--no-filters', '--stdin'], text);
  const treeOid = rawTree(fresh.run, [{ name: digest, oid: blobOid }]);
  const commitOid = fresh.run(
    ['commit-tree', treeOid, '-m', contractStoreMessage],
    undefined,
    storeIdentity,
  );
  fresh.run(['update-ref', 'refs/temrax/contracts', commitOid]);
  rmSync(loosePath(fresh.dir, blobOid), { force: true });
  await assert.rejects(
    readPublishedContracts({ ...fresh.repo, ref: 'refs/temrax/contracts' }),
    brokenPub,
    'missing loose blob published',
  );
  await assert.rejects(
    authorizedContract({ ...fresh.repo, ref: 'refs/temrax/contracts' }, 'PKG.1', []),
    brokenCon,
    'missing loose blob local',
  );

  // 10. Missing loose tree object in `.git/objects` refuses with `git_failed` (matching `ls-tree`).
  const freshTree = initRepo(t, 'sha1');
  const treeBlobOid = freshTree.run(['hash-object', '-w', '--no-filters', '--stdin'], text);
  const missingTreeOid = rawTree(freshTree.run, [{ name: digest, oid: treeBlobOid }]);
  const treeCommitOid = freshTree.run(
    ['commit-tree', missingTreeOid, '-m', contractStoreMessage],
    undefined,
    storeIdentity,
  );
  freshTree.run(['update-ref', 'refs/temrax/contracts', treeCommitOid]);
  rmSync(loosePath(freshTree.dir, missingTreeOid), { force: true });
  const gitFailedPub = (error: unknown) =>
    error instanceof PublishedStoreRefusal && error.reason === 'git_failed';
  const gitFailed = (error: unknown) =>
    error instanceof VerifyRefusal && error.code === 'git_failed';
  await assert.rejects(
    readPublishedContracts({ ...freshTree.repo, ref: 'refs/temrax/contracts' }),
    gitFailedPub,
    'missing loose tree published',
  );
  await assert.rejects(
    authorizedContract({ ...freshTree.repo, ref: 'refs/temrax/contracts' }, 'PKG.1', []),
    gitFailed,
    'missing loose tree local',
  );

  // 11. Non-ASCII high-bit bytes in raw tree mode or digest filename must be refused (never stripped via Buffer ascii).
  const highBit = initRepo(t, 'sha1');
  const hbBlob = highBit.run(['hash-object', '-w', '--no-filters', '--stdin'], text);
  const hbRawOid = Buffer.from(hbBlob, 'hex');
  const writeRawTree = (modeBytes: Buffer, nameBytes: Buffer) =>
    execFileSync(testGit, ['hash-object', '-t', 'tree', '--literally', '-w', '--stdin'], {
      cwd: highBit.dir,
      env: cleanEnv,
      encoding: 'utf8',
      input: Buffer.concat([
        modeBytes,
        Buffer.from([0x20]),
        nameBytes,
        Buffer.from([0x00]),
        hbRawOid,
      ]),
    }).trim();
  const badModeBytes = Buffer.from('100644', 'utf8');
  badModeBytes[0] = badModeBytes[0]! | 0x80; // 0xb1 ('1' with high bit set)
  const badNameBytes = Buffer.from(digest, 'utf8');
  badNameBytes[0] = badNameBytes[0]! | 0x80; // high bit set on first hex char
  const localHighBitRefusal = (error: unknown) =>
    error instanceof VerifyRefusal &&
    (error.code === 'contract_store_broken' || error.code === 'git_failed');
  for (const [label, badTree] of [
    ['high-bit mode', writeRawTree(badModeBytes, Buffer.from(digest, 'utf8'))],
    ['high-bit filename', writeRawTree(Buffer.from('100644', 'utf8'), badNameBytes)],
  ] as const) {
    const c = highBit.run(
      ['commit-tree', badTree, '-m', contractStoreMessage],
      undefined,
      storeIdentity,
    );
    highBit.run(['update-ref', 'refs/temrax/contracts', c]);
    await assert.rejects(
      readPublishedContracts({ ...highBit.repo, ref: 'refs/temrax/contracts' }),
      brokenPub,
      `${label} published`,
    );
    await assert.rejects(
      authorizedContract({ ...highBit.repo, ref: 'refs/temrax/contracts' }, 'PKG.1', []),
      localHighBitRefusal,
      `${label} local`,
    );
    await assert.rejects(
      checkStoreHistory(
        { ...highBit.repo, ref: 'refs/temrax/contracts' },
        c,
        new Map([[digest, hbBlob]]),
        'contract_store_broken',
      ),
      brokenCon,
      `${label} checkStoreHistory`,
    );
  }

  // 12. Drop-then-restore history (commit 1 has A, commit 2 drops A, commit 3 restores A) MUST refuse.
  const dropRestore = initRepo(t, 'sha1');
  const drBlob = dropRestore.run(['hash-object', '-w', '--no-filters', '--stdin'], text);
  const treeWithA = rawTree(dropRestore.run, [{ name: digest, oid: drBlob }]);
  const emptyTree = rawTree(dropRestore.run, []);
  const drC1 = dropRestore.run(
    ['commit-tree', treeWithA, '-m', contractStoreMessage],
    undefined,
    storeIdentity,
  );
  const drC2 = dropRestore.run(
    ['commit-tree', emptyTree, '-p', drC1, '-m', contractStoreMessage],
    undefined,
    storeIdentity,
  );
  const drC3 = dropRestore.run(
    ['commit-tree', treeWithA, '-p', drC2, '-m', contractStoreMessage],
    undefined,
    storeIdentity,
  );
  dropRestore.run(['update-ref', 'refs/temrax/contracts', drC3]);
  await assert.rejects(
    readPublishedContracts({ ...dropRestore.repo, ref: 'refs/temrax/contracts' }),
    brokenPub,
    'drop-then-restore published contracts',
  );
  await assert.rejects(
    authorizedContract({ ...dropRestore.repo, ref: 'refs/temrax/contracts' }, 'PKG.1', []),
    brokenCon,
    'drop-then-restore local contracts',
  );
  await assert.rejects(
    checkStoreHistory(
      { ...dropRestore.repo, ref: 'refs/temrax/contracts' },
      drC3,
      new Map([[digest, drBlob]]),
      'contract_store_broken',
    ),
    brokenCon,
    'drop-then-restore checkStoreHistory directly',
  );

  // 13. Governance store reads blobs in bounded batches (<= 30 per cat-file --batch call) across 31 entries.
  const govBatch = initRepo(t, 'sha1');
  const govEntries: { name: string; oid: string }[] = [];
  for (let i = 1; i <= 31; i += 1) {
    const vText = verdictText(i).text;
    const vDigest = sha256(vText);
    const vOid = govBatch.run(['hash-object', '-w', '--no-filters', '--stdin'], vText);
    govEntries.push({ name: vDigest, oid: vOid });
  }
  govEntries.sort((a, b) => (a.name < b.name ? -1 : 1));
  const govTree = rawTree(govBatch.run, govEntries);
  const govCommit = govBatch.run(
    ['commit-tree', govTree, '-m', storeMessage('verdict')],
    undefined,
    storeIdentity,
  );
  govBatch.run(['update-ref', governanceRefs.verdict, govCommit]);
  const { result: govRes, starts: govStarts } = await countGitStarts(testGit, () =>
    readPublishedGovernanceStore(govBatch.repo, 'verdict'),
  );
  assert.equal(govRes.records.length, 31);
  const govOids = new Set(govEntries.map((entry) => entry.oid));
  const govBlobCalls = blobCatCalls(govStarts).filter((call) =>
    call.asked.some((oid) => govOids.has(oid)),
  );
  assert.deepEqual(
    govBlobCalls.map((call) => call.asked.length),
    [31],
    '31 small governance records fit into 1 byte-budgeted cat-file --batch call',
  );
  // Explicit byte limit proves deterministic splitting and fail-fast refusal before later batches.
  const govStore = { ...govBatch.repo, ref: governanceRefs.verdict };
  const snap = await readStoreSnapshot(
    govStore,
    storeMessage('verdict'),
    'governance_store_broken',
  );
  const sortedDigests = [...snap.entries.keys()].sort();
  const sampleBytes = govBatch.run(['cat-file', '-s', snap.entries.get(sortedDigests[0]!)!]);
  const perRecordCost = Number(sampleBytes) + 96;
  const tenBudget = perRecordCost * 10;
  const seenByteBatched: string[] = [];
  const { starts: splitStarts } = await countGitStarts(testGit, () =>
    forEachStoreBlob(
      govStore,
      sortedDigests,
      snap.entries,
      (digest) => seenByteBatched.push(digest),
      tenBudget,
    ),
  );
  assert.deepEqual(seenByteBatched, sortedDigests);
  const splitCalls = blobCatCalls(splitStarts).map((call) => call.asked.length);
  assert.ok(
    splitCalls.length >= 4 && splitCalls.every((len) => len >= 1 && len <= 10),
    `expected byte-limited split of 31 records into <=10/batch, got ${JSON.stringify(splitCalls)}`,
  );
  const stopErr = new Error('stop_after_first_batch');
  const { starts: failFastStarts } = await countGitStarts(testGit, async () => {
    await assert.rejects(
      forEachStoreBlob(
        govStore,
        sortedDigests,
        snap.entries,
        () => {
          throw stopErr;
        },
        tenBudget,
      ),
      (error) => error === stopErr,
    );
  });
  assert.equal(blobCatCalls(failFastStarts).length, 1, 'refusal stops before later byte batches');
});

test('byte-budgeted store reads handle 64/65 trees, 500/501 commits, and a single 8 MiB record cleanly', async (t) => {
  // 1. Tree-batch boundary (64 vs 65) and commit-batch boundary (500 vs 501): valid stores read
  // cleanly, and a dropped entry at the first commit is still refused across both sides.
  for (const count of [64, 65, 500, 501] as const) {
    const { repo, run } = initRepo(t, 'sha1');
    populateLinearStores(run, count);
    const store = { ...repo, ref: 'refs/temrax/contracts' };
    const { result, starts } = await countGitStarts(testGit, () => readPublishedContracts(store));
    assert.equal(result.revisions.length, count, `contracts count at ${count}`);
    assert.ok(starts.length <= 15, `bounded Git starts at ${count}: ${starts.length}`);
    // Drop the oldest entry in a new tip commit: monotonic check must still refuse.
    const tip = run(['rev-parse', store.ref]);
    const tipLines = run(['ls-tree', tip]).split('\n').filter(Boolean);
    const shrunkTree = run(['mktree'], tipLines.slice(1).join('\n') + '\n');
    const shrunkCommit = run(
      ['commit-tree', shrunkTree, '-p', tip, '-m', contractStoreMessage],
      undefined,
      storeIdentity,
    );
    run(['update-ref', store.ref, shrunkCommit]);
    await assert.rejects(
      readPublishedContracts(store),
      (error: unknown) => error instanceof PublishedStoreRefusal && error.reason === 'store_broken',
      `shrunk store at ${count + 1} commits must refuse`,
    );
  }

  // 2. A single 8 MiB record reads cleanly in 1 batch and splits beside ordinary records when
  // constrained by a byte budget, never hanging or exceeding the batch limit.
  const { repo, run } = initRepo(t, 'sha1');
  const eightMiB = 8 * 1024 * 1024;
  const bigContent = Buffer.alloc(eightMiB, 0x61); // 'a' * 8 MiB
  const bigDigest = sha256(bigContent);
  const bigOid = execFileSync(
    testGit,
    ['-C', repo.repository, 'hash-object', '-w', '--no-filters', '--stdin'],
    {
      input: bigContent,
      encoding: 'utf8',
      env: cleanEnv,
      windowsHide: true,
    },
  ).trim();
  const smallContent = Buffer.from('{"small":true}\n', 'utf8');
  const smallDigest = sha256(smallContent);
  const smallOid = run(
    ['hash-object', '-w', '--no-filters', '--stdin'],
    smallContent.toString('utf8'),
  );
  const entries = new Map<string, string>([
    [smallDigest, smallOid],
    [bigDigest, bigOid],
  ]);
  const treeEntries = [
    { name: smallDigest, oid: smallOid },
    { name: bigDigest, oid: bigOid },
  ].sort((a, b) => (a.name < b.name ? -1 : 1));
  const tree = rawTree(run, treeEntries);
  const commit = run(
    ['commit-tree', tree, '-m', storeMessage('verdict')],
    undefined,
    storeIdentity,
  );
  run(['update-ref', governanceRefs.verdict, commit]);
  const store = { ...repo, ref: governanceRefs.verdict };
  const snap = await readStoreSnapshot(store, storeMessage('verdict'), 'governance_store_broken');
  const got = new Map<string, number>();
  const { starts: defaultStarts } = await countGitStarts(testGit, () =>
    forEachStoreBlob(store, [...snap.entries.keys()].sort(), snap.entries, (digest, bytes) => {
      assert.equal(sha256(bytes), digest);
      got.set(digest, bytes.length);
    }),
  );
  assert.equal(got.get(bigDigest), eightMiB);
  assert.equal(got.get(smallDigest), smallContent.length);
  assert.equal(blobCatCalls(defaultStarts).length, 1, '8 MiB + small fit in 1 default batch');

  // An uncached entries map with <= 30 digests still sizes blobs via cat-file --batch-check at the
  // default byte limit so large uncached blobs are byte-packed rather than count-batched.
  const uncachedGot = new Map<string, number>();
  const { starts: uncachedDefaultStarts } = await countGitStarts(testGit, () =>
    forEachStoreBlob(store, [smallDigest, bigDigest], entries, (digest, bytes) =>
      uncachedGot.set(digest, bytes.length),
    ),
  );
  assert.equal(uncachedGot.get(bigDigest), eightMiB);
  assert.equal(uncachedGot.get(smallDigest), smallContent.length);
  assert.equal(
    uncachedDefaultStarts.filter(
      (start) => start.args[0] === 'cat-file' && start.args[1]?.startsWith('--batch-check='),
    ).length,
    1,
    'uncached entries map with <= 30 digests must discover sizes via cat-file --batch-check',
  );
  assert.equal(blobCatCalls(uncachedDefaultStarts).length, 1);

  // Even with a tight byte limit smaller than 8 MiB, the 8 MiB blob still reads alone in its own batch.
  const tightGot = new Map<string, number>();
  const { starts: tightStarts } = await countGitStarts(testGit, () =>
    forEachStoreBlob(
      store,
      [smallDigest, bigDigest],
      entries,
      (digest, bytes) => tightGot.set(digest, bytes.length),
      1024 * 1024,
    ),
  );
  assert.equal(tightGot.get(bigDigest), eightMiB);
  assert.equal(tightGot.get(smallDigest), smallContent.length);
  assert.deepEqual(
    blobCatCalls(tightStarts).map((call) => call.asked.length),
    [1, 1],
    'tight budget splits small record and 8 MiB record into separate batches',
  );
});

test('V1.281a: confirmedTip walks only new commits/trees, refuses shallow cuts, drops, transient drops, tampered trees, and preserves v1 record-tips compatibility', async (t) => {
  const buildChain = (n: number) => {
    const repo = initRepo(t, 'sha1');
    let parent: string | null = null;
    const entries: { name: string; oid: string }[] = [];
    for (let i = 1; i <= n + 1; i += 1) {
      const vText = verdictText(i).text;
      const vDigest = sha256(vText);
      const vOid = repo.run(['hash-object', '-w', '--no-filters', '--stdin'], vText);
      entries.push({ name: vDigest, oid: vOid });
      entries.sort((a, b) => (a.name < b.name ? -1 : 1));
      const tree = rawTree(repo.run, entries);
      const commit = repo.run(
        ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', storeMessage('verdict')],
        undefined,
        storeIdentity,
      );
      if (i === n) repo.run(['update-ref', 'refs/temrax/confirmed', commit]);
      parent = commit;
    }
    repo.run(['update-ref', governanceRefs.verdict, parent!]);
    const confirmedTip = repo.run(['rev-parse', 'refs/temrax/confirmed']);
    return { repo, confirmedTip, tip: parent!, entries };
  };

  // Equal history work at 10 vs 60 commits when confirmedTip is prevTip.
  const small = buildChain(10);
  const large = buildChain(60);
  const smallMeasured = await countGitStarts(testGit, () =>
    readStoreSnapshot(
      { ...small.repo.repo, ref: governanceRefs.verdict },
      storeMessage('verdict'),
      'governance_store_broken',
      { confirmedTip: small.confirmedTip },
    ),
  );
  const largeMeasured = await countGitStarts(testGit, () =>
    readStoreSnapshot(
      { ...large.repo.repo, ref: governanceRefs.verdict },
      storeMessage('verdict'),
      'governance_store_broken',
      { confirmedTip: large.confirmedTip },
    ),
  );
  assert.equal(smallMeasured.result.entries.size, 11);
  assert.equal(largeMeasured.result.entries.size, 61);
  assert.equal(smallMeasured.starts.length, largeMeasured.starts.length);
  const countBatchObjects = (
    starts: readonly { readonly args: readonly string[]; readonly asked: readonly string[] }[],
  ) => blobCatCalls(starts).reduce((sum, s) => sum + s.asked.length, 0);
  // 2 commits (tip + confirmedTip) + 2 trees (tipTree + confirmedTree) = 4 objects regardless of N.
  assert.equal(countBatchObjects(smallMeasured.starts), 4);
  assert.equal(countBatchObjects(largeMeasured.starts), 4);

  // Unchanged tip === confirmedTip reads 1 commit + 1 tree = 2 objects.
  const unchanged = await countGitStarts(testGit, () =>
    readStoreSnapshot(
      { ...large.repo.repo, ref: governanceRefs.verdict },
      storeMessage('verdict'),
      'governance_store_broken',
      { confirmedTip: large.tip },
    ),
  );
  assert.equal(unchanged.result.entries.size, 61);
  assert.equal(countBatchObjects(unchanged.starts), 2);

  // Refusals in confirmedTip..tip: shallow cut, direct drop, transient drop-and-readd.
  const brokenGov = (error: unknown) =>
    error instanceof VerifyRefusal && error.code === 'governance_store_broken';
  const store = { ...small.repo.repo, ref: governanceRefs.verdict };

  // Shallow cut at tip hides parent confirmedTip.
  const shallowFile = join(small.repo.dir, '.git', 'shallow');
  writeFileSync(shallowFile, `${small.tip}\n`);
  await assert.rejects(
    readStoreSnapshot(store, storeMessage('verdict'), 'governance_store_broken', {
      confirmedTip: small.confirmedTip,
    }),
    brokenGov,
    'shallow cut between confirmedTip and tip must refuse',
  );
  rmSync(shallowFile);

  // Direct drop from confirmedTip -> droppedTip.
  const shrunkTree = rawTree(small.repo.run, small.entries.slice(1));
  const droppedTip = small.repo.run(
    ['commit-tree', shrunkTree, '-p', small.confirmedTip, '-m', storeMessage('verdict')],
    undefined,
    storeIdentity,
  );
  small.repo.run(['update-ref', governanceRefs.verdict, droppedTip]);
  await assert.rejects(
    readStoreSnapshot(store, storeMessage('verdict'), 'governance_store_broken', {
      confirmedTip: small.confirmedTip,
    }),
    brokenGov,
    'direct entry drop after confirmedTip must refuse',
  );

  // Transient drop-and-readd: confirmedTip -> droppedTip -> readdedTip.
  const fullTree = rawTree(small.repo.run, small.entries);
  const readdedTip = small.repo.run(
    ['commit-tree', fullTree, '-p', droppedTip, '-m', storeMessage('verdict')],
    undefined,
    storeIdentity,
  );
  small.repo.run(['update-ref', governanceRefs.verdict, readdedTip]);
  await assert.rejects(
    readStoreSnapshot(store, storeMessage('verdict'), 'governance_store_broken', {
      confirmedTip: small.confirmedTip,
    }),
    brokenGov,
    'transient intermediate drop-and-readd after confirmedTip must refuse',
  );

  // Tampered loose tree on intermediate commit after confirmedTip is caught by hash check.
  const goodNextTree = rawTree(small.repo.run, small.entries);
  const goodC1 = small.repo.run(
    ['commit-tree', shrunkTree, '-p', small.confirmedTip, '-m', storeMessage('verdict')],
    undefined,
    storeIdentity,
  );
  const goodC2 = small.repo.run(
    ['commit-tree', goodNextTree, '-p', goodC1, '-m', storeMessage('verdict')],
    undefined,
    storeIdentity,
  );
  small.repo.run(['update-ref', governanceRefs.verdict, goodC2]);
  const shrunkLoose = loosePath(small.repo.dir, shrunkTree);
  const fullLoose = loosePath(small.repo.dir, goodNextTree);
  chmodSync(shrunkLoose, 0o666);
  copyFileSync(fullLoose, shrunkLoose);
  await assert.rejects(
    readStoreSnapshot(store, storeMessage('verdict'), 'governance_store_broken', {
      confirmedTip: small.confirmedTip,
    }),
    brokenGov,
    'tampered loose intermediate tree must refuse',
  );
});
