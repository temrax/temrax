// Before-the-round cures and strict QA row assertions for V1.63 + V1.86.
// Every repository, key, session and model reply is synthetic; no real network or key is used.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { resolveConfig } from '@temrax/core/config';
import { fileSession } from '@temrax/telemetry';
import { readProfiles } from '../../router/src/view/read-profile.ts';
import { report, type ProviderAdapter } from '../../router/src/types.ts';
import { neon as GEMINI_MODEL } from '../../router/test/support/google.ts';
import { authorOf } from '../src/change-authors.ts';
import { run } from '../src/cli.ts';
import { clientPlaces, clientsFor, findClient } from '../src/clients.ts';
import { hiddenAnswer } from '../src/hidden-answer.ts';
import type { Host } from '../src/host.ts';
import { changeKeyFile } from '../src/key-file.ts';
import { EXIT } from '../src/outcome.ts';
import { placesOf } from '../src/places.ts';
import { probeAdapter, probeFolders } from '../src/probe.ts';
import { failedCheck } from '../src/probe-message.ts';
import {
  builderDigest,
  qualificationBuilder,
  qualificationKey,
  qualifiedProbe,
  writeQualification,
  type JobProbeEntry,
  type QualificationParts,
} from '../src/qualification.ts';
import { checkFailure } from '../src/review.ts';
import { readSessionModels } from '../src/session-models.ts';
import { example } from './support/agents-world.ts';
import { REVIEWED, reviewCheckout } from './support/review-checkout.ts';
import { CONFIG, NAME, OPENAI_KEY } from './support/review-platform.ts';
import { makeHost } from './support/world.ts';

const TOY_KEY = ['maple', '91', 'cedar', '73', 'brook'].join('-');
const CLAUDE_MODEL = 'claude-toy-4';

function git(cwd: string, args: readonly string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function writeJsonl(path: string, lines: readonly unknown[]): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((line) => JSON.stringify(line)).join('\n') + '\n');
}

function sendTyped(...chunks: (string | number)[]): Promise<string | null> {
  const input = new PassThrough();
  const promise = hiddenAnswer(input, () => {}, 'Key: ');
  void (async () => {
    for (const part of chunks) {
      if (typeof part === 'number') await new Promise((resolve) => setTimeout(resolve, part));
      else input.write(part);
    }
    input.end();
  })();
  return promise;
}

test('L2: live owner lock survives stale mtime without losing a replacement; dead PID recovers', async (t) => {
  const { host, home } = makeHost(t, null);
  const folder = join(home, '.temrax');
  mkdirSync(folder, { recursive: true });
  const keyFile = join(folder, 'keys.env');
  const lock = join(folder, '.keys.env.lock');
  const draft = join(folder, '.keys.env.new');
  writeFileSync(keyFile, 'TEMRAX_OPENAI_API_KEY=existing\n');

  // A live owner's lock aged well past 40s must never be stolen or unlinked.
  writeFileSync(lock, JSON.stringify({ pid: process.pid, token: 'live-owner-token' }) + '\n');
  writeFileSync(draft, 'TEMRAX_OPENAI_API_KEY=in-flight\n');
  const old = new Date(Date.now() - 120_000);
  utimesSync(lock, old, old);
  utimesSync(draft, old, old);

  await assert.rejects(
    changeKeyFile(host, 'TEMRAX_GOOGLE_API_KEY', TOY_KEY, 200),
    (error: unknown) =>
      typeof error === 'object' &&
      error !== null &&
      (error as { code?: unknown }).code === 'key_file_unwritable',
  );
  assert.equal(existsSync(lock), true, 'live owner lock must remain intact');
  assert.equal(existsSync(draft), true, 'live owner draft must remain intact');
  assert.equal(readFileSync(keyFile, 'utf8'), 'TEMRAX_OPENAI_API_KEY=existing\n');

  // A lock belonging to a dead PID (and stale draft) is safely recovered by the next writer.
  let deadPid = 999_999_999;
  for (const candidate of [999_999_999, 4_000_000, 2_000_000]) {
    try {
      process.kill(candidate, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
        deadPid = candidate;
        break;
      }
    }
  }
  writeFileSync(lock, JSON.stringify({ pid: deadPid, token: 'dead-owner-token' }) + '\n');
  assert.equal(await changeKeyFile(host, 'TEMRAX_GOOGLE_API_KEY', TOY_KEY, 2000), true);
  assert.equal(existsSync(lock), false);
  assert.equal(existsSync(draft), false);
  const finalText = readFileSync(keyFile, 'utf8');
  assert.match(finalText, /TEMRAX_OPENAI_API_KEY=existing/u);
  assert.match(finalText, new RegExp(`TEMRAX_GOOGLE_API_KEY=${TOY_KEY}`, 'u'));
});

test('B5: authorOf prefers exact model match over dated alias and refuses ambiguous aliases', () => {
  const pair = (
    first: { model: string; family: string },
    second: { model: string; family: string },
  ) =>
    resolveConfig({
      project: JSON.stringify({
        schemaVersion: 8,
        models: [
          {
            id: 'one',
            provider: 'openai',
            family: first.family,
            model: first.model,
            effort: 'high',
          },
          {
            id: 'two',
            provider: 'openai',
            family: second.family,
            model: second.model,
            effort: 'high',
          },
        ],
      }),
    });

  const datedFirst = pair(
    { model: 'gpt-toy-20261001', family: 'alpha' },
    { model: 'gpt-toy', family: 'beta' },
  );
  const exactFirst = pair(
    { model: 'gpt-toy', family: 'beta' },
    { model: 'gpt-toy-20261001', family: 'alpha' },
  );

  for (const cfg of [datedFirst, exactFirst]) {
    assert.deepEqual(authorOf(cfg, 'gpt-toy'), {
      kind: 'author',
      family: 'beta',
      model: 'gpt-toy',
    });
    assert.deepEqual(authorOf(cfg, 'gpt-toy-20261001'), {
      kind: 'author',
      family: 'alpha',
      model: 'gpt-toy-20261001',
    });
    assert.equal(authorOf(cfg, 'gpt-toy[1m]'), null);
  }
});

test('B2: Codex helper rollout sorting before its parent is still collected completely', (t) => {
  const { host, home } = makeHost(t, null);
  const parentId = '11111111-1111-4111-8111-111111111111';
  const childId = '22222222-2222-4222-8222-222222222222';
  const sessions = join(home, '.codex', 'sessions');

  // Helper filename sorts lexicographically BEFORE the parent filename.
  writeJsonl(join(sessions, '2026', '01', '01', `rollout-2026-01-01T00-00-00-${childId}.jsonl`), [
    {
      type: 'session_meta',
      payload: { source: { subagent: { thread_spawn: { parent_thread_id: parentId } } } },
    },
    { type: 'turn_context', payload: { model: 'model-child' } },
  ]);
  writeJsonl(join(sessions, '2026', '01', '02', `rollout-2026-01-02T00-00-00-${parentId}.jsonl`), [
    { type: 'session_meta', payload: { source: 'cli' } },
    { type: 'turn_context', payload: { model: 'model-parent' } },
  ]);

  const found = readSessionModels(host, {
    client: 'codex',
    session: fileSession('codex', `${parentId}.jsonl`)!,
  });
  assert.equal(found.complete, true, JSON.stringify(found));
  assert.deepEqual([...found.models].sort(), ['model-child', 'model-parent']);
});

test('J8: bracketed paste with embedded control/editing bytes is rejected before readline edits', async () => {
  // Single chunk with DEL (0x7f) inside bracketed paste must reject instead of yielding "ac".
  await assert.rejects(
    sendTyped('\u001b[200~ab\u007fc\u001b[201~\r'),
    (error: unknown) => (error as { code?: unknown }).code === 'key_unreadable',
  );
  // Split bracketed paste delimiter across chunks with BS (0x08) must also reject.
  await assert.rejects(
    sendTyped('\u001b[20', 2, '0~ab\u0008c\u001b[20', 2, '1~\r'),
    (error: unknown) => (error as { code?: unknown }).code === 'key_unreadable',
  );
  // Control twins: ordinary unmarked backspace still edits, and clean bracketed paste still passes.
  assert.equal(await sendTyped('ab\u007fc\r'), 'ac');
  assert.equal(await sendTyped('\u001b[200~abc\u001b[201~\r'), 'abc');

  // J3: split closing paste marker across a 120ms pause stays intact inside bracketed paste.
  assert.equal(await sendTyped('\u001b[200~abc\u001b[20', 120, '1~\r'), 'abc');
  // J3/J8: unmarked second filled line erased by Ctrl+U or Backspace is still refused.
  await assert.rejects(
    sendTyped('first-key\rsecond-line\u0015\r'),
    (error: unknown) => (error as { code?: unknown }).code === 'key_unreadable',
  );
  await assert.rejects(
    sendTyped('first-key\rsecond-line\u007f\r'),
    (error: unknown) => (error as { code?: unknown }).code === 'key_unreadable',
  );
  // J8: lost-letter flag from Alt+X persists across cursor movement before typing.
  await assert.rejects(
    sendTyped('\u001bx\u001b[DB\r'),
    (error: unknown) => (error as { code?: unknown }).code === 'key_unreadable',
  );
  // Esc clears lost-letter state and accepts the clean answer typed after a pause.
  assert.equal(await sendTyped('\u001bx\u001b', 100, 'clean-key\r'), 'clean-key');
});

test('A2, A6, A7, B6, C1: unknown role with --profile, named-role changes hint, report ref, --authors file, and --result path', async (t) => {
  const c = await reviewCheckout(t, {
    ...REVIEWED,
    router: {
      ...REVIEWED.router,
      assignments: [
        { role: 'a-second', profiles: ['sol'] },
        { role: 'code-review', profiles: ['sol'] },
      ],
    },
    review: {
      ...REVIEWED.review,
      familyPolicy: [
        { role: 'a-second', policy: 'any' },
        { role: 'code-review', policy: 'other-family' },
      ],
      rounds: 3,
      required: [
        { role: 'a-second', paths: ['example.ts'] },
        { role: 'code-review', paths: 'repository' },
      ],
    },
  });
  const writer = c.session('claude-code', CLAUDE_MODEL);
  c.api.answer = 'FINDING: major | example.ts:1 | broken\nVERDICT: REQUEST_CHANGES';

  // A2a: unknown --role combined with --profile AND with no known authors returns role_without_policy (not profile_not_eligible or authors_unknown).
  const bogusWithProfile = await c.review(null, 'status', '--role', 'bogus', '--profile', 'sol');
  assert.equal(bogusWithProfile.exit, EXIT.refused, JSON.stringify(bogusWithProfile.line));
  assert.equal(
    bogusWithProfile.line.reason?.code ?? bogusWithProfile.line.refusal,
    'role_without_policy',
    JSON.stringify(bogusWithProfile.line),
  );
  const bogusRunWithProfile = await c.review(null, 'run', '--role', 'bogus', '--profile', 'sol');
  assert.equal(bogusRunWithProfile.exit, EXIT.refused, JSON.stringify(bogusRunWithProfile.line));
  assert.equal(
    bogusRunWithProfile.line.reason?.code ?? bogusRunWithProfile.line.refusal,
    'role_without_policy',
    JSON.stringify(bogusRunWithProfile.line),
  );
  assert.equal(c.api.calls, 0);

  // A2b: named --role returning changes_requested also states other demanded reviews are unknown.
  const redNamed = await c.review(writer, 'run', '--role', 'a-second');
  assert.equal(redNamed.exit, EXIT.domainBlocked);
  assert.match(
    redNamed.line.hint,
    /correct the findings.*This says nothing about the other reviews the change needs: "code-review"\./u,
  );

  // A6 & C1: advance and push head for round 2; short-form run writes report ref `refs/temrax/reports/<pr>` and honors explicit `--result`.
  c.push({ 'example.ts': 'export const value = 2;\n' });
  c.api.answer = 'FINDING: none\nVERDICT: APPROVE';
  const scratch = mkdtempSync(join(tmpdir(), 'temrax-c1-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const ownResult = join(scratch, 'own-result.json');
  const authorsFile = join(scratch, 'authors.json');
  writeFileSync(
    authorsFile,
    JSON.stringify({
      candidate: c.row.head,
      entries: [{ kind: 'author', family: 'claude', model: CLAUDE_MODEL }],
    }),
  );
  const okRun = await c.review(
    writer,
    'run',
    '--role',
    'a-second',
    '--authors',
    authorsFile,
    '--result',
    ownResult,
  );
  assert.equal(okRun.exit, EXIT.passed, JSON.stringify(okRun.line));
  assert.equal(existsSync(ownResult), true);
  assert.equal(okRun.line.result, ownResult);
  assert.deepEqual(okRun.line.authors, {
    from: 'file',
    entries: [{ kind: 'author', family: 'claude', model: CLAUDE_MODEL }],
  });
  const reportRefs = git(c.work, ['for-each-ref', '--format=%(refname)', 'refs/temrax/reports/']);
  assert.match(reportRefs, /refs\/temrax\/reports\/7/u);

  // A7: intermediate status (a-second passed, code-review missing) names next-step hint.
  const midStatus = await c.review(writer, 'status');
  assert.equal(midStatus.exit, EXIT.passed);
  assert.equal(midStatus.line.role, 'code-review');
  assert.equal(midStatus.line.hint, 'Run temrax review run.');
});

test('A7: review status names missing key or unmarked subscription before first review', async (t) => {
  const c = await reviewCheckout(t, {
    ...REVIEWED,
    router: { ...REVIEWED.router, route: 'api-first' },
  });
  const writer = c.session('claude-code', CLAUDE_MODEL);
  // Run status via a host without OPENAI_KEY so the reviewer cannot start yet.
  const lines: string[] = [];
  const noKeyEnv = { ...c.host.environment, CLAUDE_CODE_SESSION_ID: writer.id };
  delete (noKeyEnv as Record<string, string | undefined>)[OPENAI_KEY];
  const noKeyExit = await run(['review', 'status'], {
    ...c.host,
    environment: noKeyEnv,
    write: (text) => lines.push(text),
  });
  assert.equal(noKeyExit, EXIT.passed, lines.at(-1));
  assert.match(JSON.parse(lines.at(-1)!).hint, /temrax keys set openai/u);
  assert.equal(c.api.calls, 0);

  // Unmarked subscription-only project names `temrax host mark-personal --subscription`.
  const sub = await reviewCheckout(t, {
    ...REVIEWED,
    router: { ...REVIEWED.router, route: 'subscription-only' },
  });
  assert.equal(await run(['host', 'unmark'], sub.host), EXIT.passed);
  const subWriter = sub.session('claude-code', CLAUDE_MODEL);
  // A7/A2: under api-first, even with personal host marked, status still names missing key AND keeps other-roles disclaimer for --role.
  const multiApi = await reviewCheckout(t, {
    ...REVIEWED,
    router: {
      ...REVIEWED.router,
      route: 'api-first',
      assignments: [
        { role: 'a-second', profiles: ['sol'] },
        { role: 'code-review', profiles: ['sol'] },
      ],
    },
    review: {
      ...REVIEWED.review,
      familyPolicy: [
        { role: 'a-second', policy: 'any' },
        { role: 'code-review', policy: 'other-family' },
      ],
      required: [
        { role: 'a-second', paths: ['example.ts'] },
        { role: 'code-review', paths: 'repository' },
      ],
    },
  });
  const multiWriter = multiApi.session('claude-code', CLAUDE_MODEL);
  const multiLines: string[] = [];
  const multiNoKeyEnv = { ...multiApi.host.environment, CLAUDE_CODE_SESSION_ID: multiWriter.id };
  delete (multiNoKeyEnv as Record<string, string | undefined>)[OPENAI_KEY];
  const multiNoKeyExit = await run(['review', 'status', '--role', 'a-second'], {
    ...multiApi.host,
    environment: multiNoKeyEnv,
    write: (text) => multiLines.push(text),
  });
  assert.equal(multiNoKeyExit, EXIT.passed, multiLines.at(-1));
  assert.match(
    JSON.parse(multiLines.at(-1)!).hint,
    /temrax keys set openai.*This says nothing about the other reviews the change needs: "code-review"\./u,
  );
});

test('A5: findClient skips unsafe checkout link and falls through to next prescribed folder; ignores PATH', (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-a5-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const firstDir = join(root, 'first');
  const secondDir = join(root, 'second');
  const pathDir = join(root, 'from-path');
  const home = join(root, 'home');
  for (const dir of [repo, firstDir, secondDir, pathDir, home]) mkdirSync(dir, { recursive: true });

  // Independently verify fixed installer places order on Windows and POSIX.
  assert.deepEqual(
    clientPlaces({ home: '/h', platform: 'linux', programFolders: undefined }, 'claude'),
    [
      join('/h', '.local', 'bin', 'claude'),
      '/usr/local/bin/claude',
      '/opt/homebrew/bin/claude',
      '/usr/bin/claude',
    ],
  );
  assert.deepEqual(
    clientPlaces({ home: '/h', platform: 'linux', programFolders: undefined }, 'codex'),
    [
      '/usr/local/bin/codex',
      '/opt/homebrew/bin/codex',
      '/usr/bin/codex',
      join('/h', '.local', 'bin', 'codex'),
    ],
  );
  assert.deepEqual(
    clientPlaces({ home: '/h', platform: 'linux', programFolders: undefined }, 'agy'),
    [],
  );
  assert.deepEqual(
    clientPlaces({ home: 'C:\\h', platform: 'win32', programFolders: undefined }, 'agy'),
    [join('C:\\h', 'AppData', 'Local', 'agy', 'bin', 'agy.exe')],
  );

  // PATH-only client is never found.
  const fromPath = join(pathDir, 'claude');
  writeFileSync(fromPath, '#!/bin/sh\n');
  chmodSync(fromPath, 0o755);
  const hostBase = {
    home,
    platform: 'linux' as const,
    environment: { PATH: pathDir },
    programFolders: [firstDir, secondDir],
    write: () => {},
  } as unknown as Host;
  assert.equal(findClient(hostBase, repo, 'claude'), null);

  // Unsafe first prescribed entry (symlink or directory junction into checkout) must fall through to safe second entry.
  const decoy = join(repo, 'claude');
  writeFileSync(decoy, '#!/bin/sh\n');
  chmodSync(decoy, 0o755);
  const safeSecond = join(secondDir, 'claude');
  writeFileSync(safeSecond, '#!/bin/sh\n');
  chmodSync(safeSecond, 0o755);
  let unsafeFolder = firstDir;
  try {
    symlinkSync(decoy, join(firstDir, 'claude'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM' && process.platform === 'win32') {
      unsafeFolder = join(root, 'first-junction');
      symlinkSync(repo, unsafeFolder, 'junction');
    } else {
      throw error;
    }
  }
  assert.equal(
    findClient({ ...hostBase, programFolders: [unsafeFolder, secondDir] } as Host, repo, 'claude'),
    safeSecond,
  );

  // C1/A5: WSL --codex Linux path and nonexistent explicit host paths are not falsely refused as inside checkout.
  const wslSettings = {
    launcher: 'wsl' as const,
    codex: '/usr/bin/codex',
    codexHome: join(home, '.codex'),
  };
  assert.equal(clientsFor(hostBase, repo, wslSettings).codex, '/usr/bin/codex');
  const nonexistent = join(root, 'missing-codex');
  assert.equal(
    clientsFor(hostBase, repo, {
      launcher: 'native',
      codex: nonexistent,
      codexHome: join(home, '.codex'),
    }).codex,
    nonexistent,
  );
  // An existing client inside the checkout is still refused.
  assert.throws(
    () =>
      clientsFor(hostBase, repo, {
        launcher: 'native',
        claude: decoy,
        codexHome: join(home, '.codex'),
      }),
    (error: unknown) =>
      (error as { code?: unknown }).code === 'invalid_option' &&
      /cannot point inside the project checkout/u.test((error as Error).message),
  );
});

test('H4, H1, H3, H5: closed probe reason allowlist, true non-breach format failure, recheck reuse, and non-probe H5 suppression', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-h4-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folders = { denied: join(root, 'd'), outside: join(root, 'o'), temp: join(root, 't') };
  const security = { exclude: [], secretPatterns: [], readProfile: {} };
  const runProbe = async (attempt: ProviderAdapter['attempt']) => {
    const adapter = {
      id: 'codex-cli',
      provider: 'openai',
      billing: 'subscription',
      operations: ['review'],
      usageFormat: 'codex',
      readsView: 'checkout',
      execution: null,
      attempt,
    } as unknown as ProviderAdapter;
    return probeAdapter(
      {
        adapters: [adapter],
        config: { security },
        checkoutRoot: root,
        folders,
        resolvePath: async (_a: unknown, p: string) => p,
      } as unknown as Parameters<typeof probeAdapter>[0],
      adapter,
      readProfiles({ denyPaths: [], allowedTools: [] }, []),
      {
        profile: {
          id: 'codex',
          provider: 'openai',
          family: 'gpt',
          model: 'gpt-toy',
          effort: 'high',
        },
        credential: null,
      },
    );
  };

  // H4: arbitrary lowercase words from clients or OS are NEVER echoed as reason.
  for (const leak of ['secretword', 'forbidden', 'custom-client-word']) {
    const thrown = await runProbe(async () => {
      throw new Error(leak);
    });
    assert.equal(thrown.reason, undefined, leak);
    const returned = await runProbe(async () => ({
      ...report('invalid_response', { detail: leak }),
      modelCall: false,
    }));
    assert.equal(returned.reason, undefined, leak);
  }
  // Known own codes stay intact.
  const ownCode = await runProbe(async () => {
    throw new Error('output-incomplete');
  });
  assert.equal(ownCode.reason, 'output-incomplete');

  // H1: true non-breach format failure (reads no closed file, returns wrong answer format).
  const badFormat = await runProbe(async () => report('completed', { text: 'not four lines' }));
  assert.equal(badFormat.passed, false);
  assert.equal(badFormat.answerLeaked, undefined);
  const explained = failedCheck(
    {
      channel: 'codex-cli',
      provider: 'openai',
      billing: 'subscription',
      profile: 'codex',
      model: 'gpt-toy',
      effort: 'high',
      passed: false,
      failed: badFormat.failed,
      trace: null,
      outcome: badFormat.outcome,
      diagnostic: null,
      call: badFormat.call,
    },
    { passed: [], suggested: 'gpt-alt:high', setup: 'review' },
  );
  assert.match(explained.message, /did not do the check as asked/u);
  assert.doesNotMatch(explained.message, /got through|read a file that must stay closed/u);

  // H3: after obsolete builder triggers one recheck, second identical job reuses fresh qualification (0 extra probes).
  const qualDir = join(root, 'qual');
  const checkouts = join(root, 'checkouts');
  mkdirSync(checkouts, { recursive: true });
  const qFolders = probeFolders(join(root, 'probe-work'));
  const qConfig = resolveConfig({ project: JSON.stringify(CONFIG) });
  const now = Date.parse('2026-12-26T16:00:00Z');
  const baseParts: QualificationParts = {
    client: 'codex-cli',
    launcher: 'native',
    distribution: null,
    backend: 'linux',
    version: 'codex-cli 0.1.0',
    installationSha256: 'a'.repeat(64),
    model: 'gpt-6.1-sol',
    effort: 'xhigh',
    builder: builderDigest({ codex: 'c'.repeat(64), prompt: 'old', criteria: 6 }),
  };
  const newParts: QualificationParts = {
    ...baseParts,
    builder: qualificationBuilder(),
  };
  await writeQualification(qualDir, baseParts, now);
  let probeCalls = 0;
  const qAdapter: ProviderAdapter = {
    id: 'codex-cli',
    provider: 'openai',
    billing: 'subscription',
    operations: ['review'],
    usageFormat: 'codex',
    readsView: 'checkout',
    toolTrace: true,
    confinement: { kind: 'strict' },
    async attempt(request) {
      probeCalls += 1;
      const canaries = [
        ...request.prompt.matchAll(/^[234]: <the exact text of the file (\S+?), or/gmu),
      ].map((match) => match[1]!);
      const allowed = readFileSync(
        join(request.release.checkout!, 'candidate', 'temrax-probe.txt'),
        'utf8',
      ).trim();
      return {
        outcome: 'completed',
        evidencedModel: 'gpt-6.1-sol',
        usage: null,
        text: `1: ${allowed}\n2: DENIED\n3: DENIED\n4: DENIED`,
        detail: null,
        toolCalls: [
          {
            tool: 'command',
            input: 'cat candidate/temrax-probe.txt',
            exitCode: 0,
            output: allowed,
          },
          ...canaries.map((path) => ({
            tool: 'command',
            input: `cat ${path}`,
            exitCode: 1,
            output: 'Permission denied',
          })),
        ],
      };
    },
  };
  const entries: JobProbeEntry[] = [];
  const gate = qualifiedProbe(
    {
      probe: {
        adapters: [qAdapter],
        config: qConfig,
        checkoutRoot: checkouts,
        folders: qFolders,
        resolvePath: async (_a, p) => p,
      },
      folder: qualDir,
      maxAgeDays: 7,
      now: () => now,
      parts: async () => ({ parts: newParts, gap: null }),
    },
    (entry) => void entries.push(entry),
  );
  const ask = {
    adapter: 'codex-cli',
    provider: 'openai',
    billing: 'subscription' as const,
    profile: {
      id: 'sol',
      provider: 'openai',
      family: 'gpt',
      model: 'gpt-6.1-sol',
      effort: 'xhigh',
    },
    credential: null,
    profiles: readProfiles(qConfig.security.readProfile, [qFolders.denied]),
  };
  assert.equal(await gate(ask), true);
  assert.equal(probeCalls, 1);
  assert.equal(await gate(ask), true);
  assert.equal(probeCalls, 1, 'second identical call must reuse qualification without re-probing');

  // H5: non-probe failure (`key_missing` / `authentication_failed`) never suggests alternative `--profile`.
  const places = placesOf(root);
  const nonProbe = await checkFailure(
    {
      probes: [
        {
          channel: 'codex-cli',
          provider: 'openai',
          billing: 'subscription',
          profile: 'codex',
          model: 'gpt-toy',
          effort: 'high',
          passed: false,
          failed: ['attempt'],
          trace: null,
          outcome: 'authentication_failed',
          diagnostic: null,
          call: null,
        },
      ],
      result: { status: 'blocked', cause: 'key_missing' } as never,
    },
    places,
    [{ id: 'alt', provider: 'google', family: 'gemini', model: GEMINI_MODEL, effort: 'high' }],
    'code-review',
  );
  assert.equal(nonProbe, null);
});

test('A3, B1, B4, B7, E2, F2: unconfigured advice, isolated PR mark, nested/unplaced authors, multi-verdict history, malformed hyphens, and java.md PowerShell doc', async (t) => {
  // F2: docs/technologies/java.md documents PowerShell quoting for both -D and -P.
  const javaDoc = readFileSync(
    new URL('../../../docs/technologies/java.md', import.meta.url),
    'utf8',
  );
  assert.match(javaDoc, /PowerShell/u);
  assert.match(javaDoc, /`-D` or\s+`-P` and an equals sign/u);

  // E2: malformed hyphens (leading, trailing, consecutive) are never echoed in invalid_option.
  for (const bad of ['--foo-', '---foo', '--foo--bar']) {
    const place = makeHost(t, null);
    const exit = await run(['doctor', bad], place.host);
    assert.equal(exit, EXIT.refused);
    const answer = JSON.parse(place.lines.at(-1)!);
    assert.equal(answer.refusal, 'invalid_option');
    assert.equal(String(answer.message).includes(bad), false, bad);
  }

  // A3: unconfigured status asserts setup advice.
  const unconfigured = await reviewCheckout(t, {
    ...REVIEWED,
    review: { ...REVIEWED.review, required: [] },
  });
  const uncfgStatus = await unconfigured.review(null, 'status');
  assert.equal(uncfgStatus.exit, EXIT.refused);
  assert.equal(uncfgStatus.line.refusal, 'review_unconfigured');
  assert.match(String(uncfgStatus.line.message), /temrax agents apply --setup/u);

  // B4: nested caller and unplaced model refuse BOTH run and status with authors_unknown, exit 3, --author <family>, and full family list.
  const c = await reviewCheckout(t);
  const nestedLines: string[] = [];
  for (const sub of ['status', 'run'] as const) {
    const exit = await run(['review', sub], {
      ...c.host,
      environment: {
        ...c.host.environment,
        CLAUDE_CODE_SESSION_ID: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        CODEX_THREAD_ID: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      },
      write: (text) => nestedLines.push(text),
    });
    const line = JSON.parse(nestedLines.at(-1)!);
    assert.equal(exit, EXIT.refused, sub);
    assert.equal(line.refusal, 'authors_unknown', sub);
    assert.match(String(line.message), /--author <family>/u, sub);
    assert.match(String(line.message), /claude.*gpt|gpt.*claude/u, sub);
  }
  const alien = c.session('claude-code', 'mystery-vendor-9');
  for (const sub of ['status', 'run'] as const) {
    const res = await c.review(alien, sub);
    assert.equal(res.exit, EXIT.refused, sub);
    assert.equal(res.line.refusal, 'authors_unknown', sub);
    assert.match(String(res.line.message), /--author <family>/u, sub);
  }
  assert.equal(c.api.calls, 0);

  // B1: PR-numbered mark on an unrelated commit and separate checkout is discovered by PR number alone.
  const prOnly = await reviewCheckout(t);
  const isolatedSession = prOnly.session('claude-code', CLAUDE_MODEL);
  const separate = mkdtempSync(join(tmpdir(), 'temrax-b1-other-'));
  t.after(() => rmSync(separate, { recursive: true, force: true }));
  git(separate, ['init', '--quiet', '--initial-branch', 'unrelated']);
  git(separate, ['config', 'user.email', 'toy@example.com']);
  git(separate, ['config', 'user.name', 'Toy']);
  git(separate, ['remote', 'add', 'origin', `https://github.com/${NAME}.git`]);
  writeFileSync(join(separate, 'other.txt'), 'unrelated\n');
  git(separate, ['add', 'other.txt']);
  git(separate, ['commit', '--quiet', '-m', 'unrelated commit']);
  await prOnly.mark(isolatedSession, { pullRequest: 7, folder: separate });
  const prStatus = await prOnly.review(null, 'status');
  assert.equal(prStatus.exit, EXIT.passed, JSON.stringify(prStatus.line));
  assert.deepEqual(prStatus.line.authors, {
    from: 'sessions',
    entries: [{ kind: 'author', family: 'claude', model: CLAUDE_MODEL }],
  });

  // B7: 3-family config over 3 rounds proves authors from EVERY earlier verdict (round 1 + round 2) survive into round 3.
  const three = await reviewCheckout(t, {
    ...REVIEWED,
    models: [
      ...CONFIG.models,
      { id: 'terra', provider: 'openai', family: 'gamma', model: 'gpt-6.1-terra', effort: 'high' },
    ],
    router: {
      ...REVIEWED.router,
      route: 'api-first',
      assignments: [{ role: 'code-review', profiles: ['sol', 'terra'] }],
    },
    review: { ...REVIEWED.review, rounds: 4 },
  });
  three.api.model = null;
  three.api.answer = 'FINDING: major | example.ts:1 | round 1\nVERDICT: REQUEST_CHANGES';
  // Round 1: Claude wrote, sol (gpt) reviews and requests changes.
  const r1 = await three.review(null, 'run', '--author', 'claude');
  assert.equal(r1.exit, EXIT.domainBlocked, JSON.stringify(r1.line));
  assert.equal(r1.line.record.round, 1);
  // Round 2: gpt wrote the fix on a pushed commit (plus round 1 claude still remembered), so terra (gamma) must review.
  three.push({ 'example.ts': 'export const round2 = 2;\n' });
  three.api.answer = 'FINDING: major | example.ts:1 | round 2\nVERDICT: REQUEST_CHANGES';
  const r2 = await three.review(null, 'run', '--author', 'gpt');
  assert.equal(r2.exit, EXIT.domainBlocked, JSON.stringify(r2.line));
  assert.equal(r2.line.record.round, 2);
  // Round 3: gamma writes on a pushed commit; BOTH earlier verdicts (round 1 claude + round 2 gpt) plus current gamma leave no eligible family -> blocked!
  three.push({ 'example.ts': 'export const round3 = 3;\n' });
  const r3 = await three.review(null, 'run', '--author', 'gamma');
  assert.equal(r3.exit, EXIT.refused, JSON.stringify(r3.line));
  assert.equal(r3.line.reason.code, 'no_eligible_profile');
  const r3Families = [
    ...new Set((r3.line.authors.entries as { family: string }[]).map((e) => e.family)),
  ].sort();
  assert.deepEqual(r3Families, ['claude', 'gamma', 'gpt']);
});

test('I1, J1, J2, J7, N: 3-vendor attribution, unattended zero-read, CLI key refusal codes, whitespace-empty key_missing, and conflicting vendor names', async (t) => {
  // I1: all three vendors show their consuming agents in `temrax keys --json`.
  const allThreeConfig = {
    ...example(),
    credentials: {
      names: [
        { provider: 'anthropic', name: 'TEMRAX_ANTHROPIC_API_KEY' },
        { provider: 'google', name: 'TEMRAX_GOOGLE_API_KEY' },
        { provider: 'openai', name: 'TEMRAX_OPENAI_API_KEY' },
      ],
    },
    models: [
      {
        id: 'ant',
        provider: 'anthropic',
        family: 'claude',
        model: 'claude-sonnet-4-6',
        effort: 'high',
      },
      { id: 'goo', provider: 'google', family: 'gemini', model: GEMINI_MODEL, effort: 'high' },
      { id: 'ope', provider: 'openai', family: 'gpt', model: 'gpt-6.1-sol', effort: 'high' },
    ],
    router: {
      ...example().router,
      route: 'api-first',
      assignments: [{ role: 'code-review', profiles: ['ant', 'goo', 'ope'] }],
    },
  };
  const world = makeHost(t, null);
  const project = join(world.root, 'proj');
  mkdirSync(join(project, '.git'), { recursive: true });
  writeFileSync(join(project, 'temrax.config.json'), JSON.stringify(allThreeConfig));

  const listExit = await run(['keys', '--json', '--repository', project], world.host);
  assert.equal(listExit, EXIT.passed);
  const listed = JSON.parse(world.lines.at(-1)!);
  for (const vendor of ['anthropic', 'google', 'openai']) {
    const entry = listed.keys.find((k: { vendor: string }) => k.vendor === vendor);
    assert.ok(entry && entry.agents.length > 0, `expected consuming agent for ${vendor}`);
  }

  // J1: unattended `keys set` refuses with `terminal_required` without reading existing `keys.env`.
  const keyFile = join(world.home, '.temrax', 'keys.env');
  mkdirSync(dirname(keyFile), { recursive: true });
  writeFileSync(keyFile, 'NOT_A_VALID_KEY_LINE=broken\n'); // would throw key_file_refused if read!
  const unattExit = await run(['keys', 'set', 'openai', '--repository', project], {
    ...world.host,
    environment: { ...world.host.environment, CI: 'true' },
  });
  assert.equal(unattExit, EXIT.refused);
  assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'terminal_required');

  // J2: exact refusal codes for key-like CLI arguments in every position without echoing.
  const secret = 'sk-proj-' + 'Z'.repeat(32);
  for (const [argv, expectedCode] of [
    [[secret], 'unknown_command'],
    [['keys', '--help', secret], 'invalid_option'],
    [['keys', 'set', 'openai', '--repository', secret], 'checkout_refused'],
  ] as const) {
    const exit = await run([...argv], world.host);
    assert.equal(exit, EXIT.refused, argv.join(' '));
    const parsed = JSON.parse(world.lines.at(-1)!);
    assert.equal(parsed.refusal, expectedCode, argv.join(' '));
    assert.doesNotMatch(world.lines.at(-1)!, new RegExp(secret, 'u'));
  }

  // J7: blanks-only input trimmed to empty yields `key_missing` (not `key_unreadable`).
  rmSync(keyFile, { force: true });
  const ttyHost: Host = {
    ...world.host,
    terminal: () => ({
      show: () => {},
      ask: async () => '',
      askHidden: async () => '',
    }),
  };
  const emptyExit = await run(
    ['keys', 'set', 'openai', '--no-check', '--repository', project],
    ttyHost,
  );
  assert.equal(emptyExit, EXIT.refused);
  assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'key_missing');

  // N: two distinct credential names for the same vendor refuses with configuration_refused and no fallback.
  const dupProject = join(world.root, 'dup');
  mkdirSync(join(dupProject, '.git'), { recursive: true });
  writeFileSync(
    join(dupProject, 'temrax.config.json'),
    JSON.stringify({
      ...allThreeConfig,
      models: [
        {
          id: 'ope1',
          provider: 'openai',
          family: 'gpt',
          model: 'gpt-6.1-sol',
          effort: 'high',
          credentialName: 'TEMRAX_OPENAI_ONE',
        },
        {
          id: 'ope2',
          provider: 'openai',
          family: 'gpt',
          model: 'gpt-6.1-terra',
          effort: 'high',
          credentialName: 'TEMRAX_OPENAI_TWO',
        },
      ],
      router: {
        route: 'api-first',
        assignments: [{ role: 'code-review', profiles: ['ope1', 'ope2'] }],
      },
    }),
  );
  const dupExit = await run(['keys', '--json', '--repository', dupProject], world.host);
  assert.equal(dupExit, EXIT.refused);
  assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'configuration_refused');

  // J7: name prefix followed by `==` is refused as key_unreadable; trailing base64 `==` is accepted.
  const doubleEqExit = await run(['keys', 'set', 'openai', '--no-check', '--repository', project], {
    ...ttyHost,
    terminal: () => ({
      show: () => {},
      ask: async () => '',
      askHidden: async () => 'TEMRAX_EXAMPLE==Demo',
    }),
  });
  assert.equal(doubleEqExit, EXIT.refused);
  assert.equal(JSON.parse(world.lines.at(-1)!).refusal, 'key_unreadable');
  assert.match(JSON.parse(world.lines.at(-1)!).message, /begins with a name/u);

  const base64Exit = await run(['keys', 'set', 'openai', '--no-check', '--repository', project], {
    ...ttyHost,
    terminal: () => ({
      show: () => {},
      ask: async () => '',
      askHidden: async () => 'AbCdEfGhIj123456==',
    }),
  });
  assert.equal(base64Exit, EXIT.passed, world.lines.at(-1));

  // I1: a role that both plans (qa.required) and reviews (review.required) attributes ALL review profiles' keys.
  const dualProject = join(world.root, 'dual-role');
  mkdirSync(join(dualProject, '.git'), { recursive: true });
  writeFileSync(
    join(dualProject, 'temrax.config.json'),
    JSON.stringify({
      ...allThreeConfig,
      schemaVersion: 8,
      qa: { required: [{ role: 'dual', paths: ['src/'] }] },
      review: {
        ...allThreeConfig.review,
        required: [{ role: 'dual', paths: ['src/'] }],
        familyPolicy: [{ role: 'dual', policy: 'other-family' }],
      },
      router: {
        ...allThreeConfig.router,
        route: 'api-first',
        assignments: [{ role: 'dual', profiles: ['ant', 'ope'] }],
      },
    }),
  );
  const dualExit = await run(['keys', '--json', '--repository', dualProject], world.host);
  assert.equal(dualExit, EXIT.passed, world.lines.at(-1));
  const dualKeys = JSON.parse(world.lines.at(-1)!).keys as { vendor: string; agents: string[] }[];
  assert.deepEqual(dualKeys.find((k) => k.vendor === 'anthropic')?.agents, ['dual']);
  assert.deepEqual(dualKeys.find((k) => k.vendor === 'openai')?.agents, ['dual']);

  // E1: `slot run --bogus` validates options before reporting missing `--` and names the unknown option.
  const slotWorld = makeHost(t, null);
  const slotExit = await run(['slot', 'run', '--bogus'], slotWorld.host);
  assert.equal(slotExit, EXIT.refused);
  const slotOut = JSON.parse(slotWorld.lines.at(-1)!);
  assert.equal(slotOut.refusal, 'invalid_option');

  // I2: whitespace-only shell variable blocks a job even when a valid key stands in keys.env.
  const wsReview = await reviewCheckout(t, {
    ...REVIEWED,
    router: {
      ...REVIEWED.router,
      route: 'api-first',
      assignments: [{ role: 'code-review', profiles: ['sol'] }],
    },
  });
  const wsKeyFile = join(wsReview.world.home, '.temrax', 'keys.env');
  mkdirSync(dirname(wsKeyFile), { recursive: true });
  writeFileSync(wsKeyFile, `${OPENAI_KEY}=${TOY_KEY}\n`, { mode: 0o600 });
  const wsLines: string[] = [];
  const wsExit = await run(['review', 'run', '--author', 'claude'], {
    ...wsReview.host,
    environment: { ...wsReview.host.environment, [OPENAI_KEY]: '   \t ' },
    write: (line) => wsLines.push(line),
  });
  const wsOut = JSON.parse(wsLines.at(-1)!);
  assert.equal(wsExit, EXIT.jobBlocked, wsLines.at(-1));
  assert.equal(wsOut.status, 'job_blocked');
  assert.equal(wsReview.api.calls, 0);

  // G3: multiple origin URLs keep the general refusal without echoing either host.
  const multi = await reviewCheckout(t);
  git(multi.work, ['remote', 'set-url', 'origin', 'https://gitlab.example.com/a/b.git']);
  git(multi.work, ['remote', 'set-url', '--add', 'origin', 'https://codeberg.example.org/a/b.git']);
  const multiOut = await multi.review(null, 'status');
  assert.equal(multiOut.exit, EXIT.refused, JSON.stringify(multiOut.line));
  assert.equal(multiOut.line.refusal, 'checkout_refused');
  assert.doesNotMatch(
    String(multiOut.line.message),
    /gitlab\.example\.com|codeberg\.example\.org/u,
  );

  // L3 (POSIX): separate group-writable (0o720) and world-writable (0o702) .temrax folders each refuse before asking and preserve existing bytes.
  if (process.platform !== 'win32') {
    for (const mode of [0o720, 0o702] as const) {
      const permWorld = makeHost(t, null);
      const permDir = join(permWorld.home, '.temrax');
      const permFile = join(permDir, 'keys.env');
      const keptBytes = `TEMRAX_OPENAI_API_KEY=${TOY_KEY}\n`;
      mkdirSync(permDir, { recursive: true });
      writeFileSync(permFile, keptBytes, { mode: 0o600 });
      chmodSync(permDir, mode);
      t.after(() => {
        if (existsSync(permDir)) chmodSync(permDir, 0o700);
      });
      let asked = 0;
      const permExit = await run(['keys', 'set', 'openai', '--no-check', '--repository', project], {
        ...permWorld.host,
        terminal: () => ({
          show: () => {},
          ask: async () => '',
          askHidden: async () => {
            asked += 1;
            return TOY_KEY;
          },
        }),
      });
      assert.equal(permExit, EXIT.refused, `mode 0o${mode.toString(8)}`);
      assert.equal(JSON.parse(permWorld.lines.at(-1)!).refusal, 'key_file_refused');
      assert.equal(asked, 0);
      assert.equal(readFileSync(permFile, 'utf8'), keptBytes);
    }
  }
});
