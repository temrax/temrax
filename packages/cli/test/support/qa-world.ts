import assert from 'node:assert/strict';
import { readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import type { TestContext } from 'node:test';
import { gitGovernanceStore } from '@temrax/verify';
import teamProject from '../../../core/test/fixtures/team-project.json' with { type: 'json' };
import { run } from '../../src/cli.ts';
import {
  defaultBranchAnswer,
  landingAnswer,
  ok,
  platform,
  pullAnswer,
} from '../../../vcs-github/test/support/world.ts';
import { VERIFIED_PROJECT } from './claim-7.ts';
import { gateWorld, git, NAME, PULL } from './gate-world.ts';
import { reviewOnly } from './review.ts';
import { claudeStub } from './stub-cli.ts';
import { typedIn } from './typed-in.ts';
import { gitPath, KEY_NAME } from './world.ts';

export const title = 'V9.9 TITLE-MARK';
export const answer = 'finished\nPLAN-MARK\nCheck the negative example.';
export const major =
  'An obligation of the QA plan without a check that fails when the obligation breaks is a major finding.';
export const deviation = 'A test that deviates from the QA plan is a finding.';

export function withProtectedImport(t: TestContext, concept = false) {
  return setup(
    t,
    concept,
    2,
    ['src/'],
    undefined,
    undefined,
    false,
    false,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    ['src/direct.ts'],
  );
}

export function withDirectCaller(t: TestContext, scope: 'reviewed' | 'qa-only', concept = false) {
  const reviewPaths = scope === 'reviewed' ? ['src/new.ts'] : [];
  return setup(
    t,
    concept,
    2,
    ['src/'],
    undefined,
    undefined,
    false,
    false,
    undefined,
    false,
    undefined,
    undefined,
    undefined,
    reviewPaths,
    true,
  );
}

export async function setup(
  t: TestContext,
  concept = false,
  rounds = 2,
  paths: string[] | null = ['src/'],
  budget?: 'warn' | 'default' | 'stop',
  reviewer?: { readonly sides: readonly string[]; readonly exclude?: readonly string[] },
  inventory = false,
  omissions = false,
  unlimited?: 'subscription-only' | 'api-first',
  unassigned = false,
  /** With `unlimited`: the amount that the user wrote, if any. */
  amount?: number,
  /** Secret patterns of the project's own, as its configuration names them. */
  secretPatterns?: readonly string[],
  defaultBranch = 'main',
  reviewPaths: readonly string[] = inventory ? ['src/'] : [],
  productOnly = false,
  githubHost?: string,
  team = false,
) {
  const template = reviewOnly('required');
  if (reviewer) {
    template.router.assignments[0]!.profiles = ['sol'];
  }
  const config = {
    ...template,
    schemaVersion: githubHost ? 10 : budget ? 9 : 8,
    ...(githubHost ? { githubHost } : {}),
    ...(team ? { operation: teamProject.operation, delivery: teamProject.delivery } : {}),
    security: {
      ...(omissions ? { exclude: ['hidden.ts', 'private'] } : {}),
      ...(secretPatterns ? { secretPatterns } : {}),
      providerData: template.security.providerData.map((rule) =>
        rule.provider === 'openai' && reviewer ? { ...rule, ...reviewer } : rule,
      ),
    },
    router: {
      ...template.router,
      route: budget ? 'api-first' : 'subscription-only',
      ...(budget ? { maxBudgetUsd: 0.00001 } : {}),
      // As a user writes it who never heard of the field.
      ...(unlimited ? { route: unlimited, maxBudgetUsd: amount } : {}),
      ...(budget && budget !== 'default' ? { budgetPolicy: budget } : {}),
      assignments: [
        ...template.router.assignments,
        ...(unassigned ? [] : [{ role: 'qa', profiles: ['claude-review'] }]),
      ],
    },
    review: {
      ...template.review,
      rounds,
      required: reviewPaths.length ? [{ role: 'code-review', paths: reviewPaths }] : [],
    },
    mergeGovernance: {
      ...template.mergeGovernance,
      ...(team ? teamProject.mergeGovernance : {}),
      gate: { effectLevel: 'required' },
    },
    evidence: { verify: { effectLevel: 'required' } },
    ...(paths ? { qa: { required: [{ role: 'qa', paths }] } } : {}),
  };
  const w = await gateWorld(t, {
    config: { version: githubHost ? 10 : budget ? 9 : 8, extra: config },
    files: {
      ...VERIFIED_PROJECT,
      '.gitignore': '.temrax/*\n!.temrax/test-concept.md\n',
      'src/a.ts': 'BASE-A',
      'docs/note.md': 'BASE-N',
      ...(omissions
        ? { 'src/hidden.ts': 'OMITTED-FILE', 'src/private/child.ts': 'OMITTED-CHILD' }
        : {}),
      ...(inventory ? { 'src/mode.ts': 'same', 'src/removed.ts': 'gone' } : {}),
      ...(concept ? { '.temrax/test-concept.md': 'CONCEPT-BASE' } : {}),
    },
    delivery:
      reviewer || productOnly
        ? { 'src/new.ts': 'CAND-2' }
        : {
            'src/a.ts': 'CAND-1',
            'src/new.ts': 'CAND-2',
            '.temrax/test-concept.md': 'CAND-3',
            'temrax.config.json': JSON.stringify({
              ...config,
              qa: { required: [{ role: 'qa', paths: ['cand-4/'] }] },
            }),
          },
  });
  const { work, world } = w;
  const local = (...args: string[]) => git(work, args);
  local('branch', '-m', 'feature');
  local('remote', 'add', 'origin', 'https://' + (githubHost ?? 'github.com') + '/' + NAME + '.git');
  if (githubHost) {
    local('update-ref', 'refs/remotes/origin/' + defaultBranch, w.base);
    local('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/' + defaultBranch);
  }
  const row = {
    number: PULL,
    target: NAME,
    source: NAME,
    branch: 'feature',
    state: 'open',
    draft: true,
    head: w.head,
    base: w.base,
    ref: defaultBranch,
  };
  const order = { title, body: 'BODY-MARK' };
  const service = platform({
    read: () =>
      ok(
        pullAnswer(
          {
            headRefOid: row.head,
            baseRefName: row.ref,
            baseRef: { target: { oid: row.base } },
          },
          { mergeQueue: null, defaultBranchRef: { name: defaultBranch } },
        ),
      ),
    landing: (n) => ok(JSON.stringify(landingAnswer(row.base, row.head, n === 2, row.ref, NAME))),
    advance: () => ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } })),
    defaultBranch: () => ok(defaultBranchAnswer(defaultBranch, row.base, NAME)),
  });
  const requests: (readonly string[])[] = [];
  const host: typeof w.host = {
    ...w.host,
    ...(budget || unlimited === 'api-first'
      ? { environment: { ...w.host.environment, [KEY_NAME]: 'invented-test-value' } }
      : {}),
    github: () => ({
      run: async (args, input, limit) => {
        requests.push(args);
        if (args[3]?.startsWith('repos/' + NAME + '/pulls?'))
          return { exit: 0, stdout: Buffer.from(JSON.stringify([row])) };
        if (args[3] === 'repos/' + NAME + '/pulls/7')
          return { exit: 0, stdout: Buffer.from(JSON.stringify(order)) };
        if (team && args.some((arg) => arg.includes('viewer { login }')))
          return {
            exit: 0,
            stdout: Buffer.from(JSON.stringify({ data: { viewer: { login: 'toy-owner' } } })),
          };
        return service.runner.run(args, input, limit);
      },
    }),
  };
  const capture = join(world.root, 'capture.json');
  const inspect = world.file(
    'inspect.cjs',
    [
      "const fs=require('node:fs');",
      "const paths=fs.readdirSync('.',{recursive:true}).filter(p=>fs.statSync(p).isFile());",
      "fs.writeFileSync(process.argv[2],JSON.stringify(paths.map(p=>[p,fs.readFileSync(p,'utf8')])));",
    ].join('\n'),
  );
  const stub = claudeStub(join(world.home, '.local', 'bin'), {
    billing: budget || unlimited === 'api-first' ? 'api' : 'subscription',
    answer,
    during: { script: inspect, args: [capture] },
  });
  // As for flag-free init, the platform is invented and needs no installed gh.
  typedIn(t, work);
  const last = () => JSON.parse(world.lines.at(-1)!);
  const invokeOn = async (seams: Partial<typeof w.host>, ...args: string[]) => {
    const exit = await run(args, { ...host, ...seams });
    return { exit, line: last() };
  };
  const invoke = (...args: string[]) => invokeOn({}, ...args);
  const store = gitGovernanceStore({ repository: work, git: gitPath() }, 'role-result');
  const records = async () =>
    [...(await store.list())]
      .sort((a, b) => b.record.binding.assignment.round - a.record.binding.assignment.round)
      .map((item) => item.record);
  const common = [
    '--vcs',
    'github',
    '--gh',
    process.execPath,
    '--repository',
    work,
    '--repository-name',
    NAME,
    '--pull-request',
    String(PULL),
    '--git',
    gitPath(),
  ];
  async function judge(...codes: string[]) {
    const { line } = await invoke('gate', '--preliminary', ...common);
    assert.ok(line.reasons, JSON.stringify(line));
    assert.deepEqual(
      line.reasons.map((r: { role: string; code: string }) => [r.role, r.code]),
      codes.map((code) => ['qa', code]),
    );
  }
  async function reviewCall(prompt: string, response: string) {
    const authors = world.file(
      'authors.json',
      JSON.stringify({
        candidate: row.head,
        entries: [{ kind: 'author', family: 'gpt', model: 'gpt-example-1' }],
      }),
    );
    stub.behave({ billing: budget ? 'api' : 'subscription', answer: response });
    const start = stub.calls().length;
    const { exit, line } = await invoke(
      'review',
      'run',
      ...common,
      '--role',
      'code-review',
      '--authors',
      authors,
      '--prompt-file',
      world.file('prompt.txt', prompt),
      '--result',
      join(world.root, 'result.json'),
      '--claude',
      stub.executable,
    );
    const calls = stub
      .calls()
      .slice(start)
      .filter((call) => call.input.includes(prompt));
    assert.equal(calls.length, 1, JSON.stringify(line));
    return { exit, line, input: calls[0]!.input };
  }
  function snapshot() {
    const files = readdirSync(work, { recursive: true, encoding: 'utf8' })
      .filter((name) => name.split(sep)[0] !== '.git' && statSync(join(work, name)).isFile())
      .sort();
    return {
      head: local('rev-parse', 'HEAD'),
      files: files.map((name) => [name, readFileSync(join(work, name))]),
    };
  }
  function commit(name: string, text: string) {
    writeFileSync(join(work, name), text);
    local('add', name);
    local('commit', '-qm', 'Next');
    return local('rev-parse', 'HEAD');
  }
  return {
    config,
    store,
    common,
    bare: w.bare,
    requests,
    platformCalls: () => requests.length,
    row,
    order,
    work,
    host,
    service,
    world,
    stub,
    capture,
    local,
    commit,
    invoke,
    invokeOn,
    judge,
    reviewCall,
    review: async (prompt: string) => (await reviewCall(prompt, 'VERDICT: APPROVE')).input,
    last,
    snapshot,
    records,
    calls: () => stub.calls().filter((call) => call.input.includes('TITLE-MARK')),
    respond: (answer: string) => stub.behave({ billing: 'subscription', answer }),
    async finish() {
      const { exit, line } = await invoke('qa');
      assert.equal(exit, 0, JSON.stringify(line));
      assert.equal((await records())[0]?.state, 'finished');
    },
  };
}
