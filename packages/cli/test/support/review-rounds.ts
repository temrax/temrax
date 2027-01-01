// The world of review-rounds.test.ts and review-rounds-permission.test.ts. This oracle observes
// actual Git commits, records, terminal prompts and provider starts. No planner, budget or review
// key function computes the expected values.
import assert from 'node:assert/strict';
import type { TestContext } from 'node:test';
import { json } from '../../../router/test/support/openai.ts';
import teamProject from '../../../core/test/fixtures/team-project.json' with { type: 'json' };
import { ok, pullAnswer, platform } from '../../../vcs-github/test/support/world.ts';
import { run } from '../../src/cli.ts';
import type { Host } from '../../src/host.ts';
import { EXIT } from '../../src/outcome.ts';
import { CONFIG, git, onPlatform } from './review-platform.ts';

export const file = 'packages/a/src/x.ts';
export const other = 'packages/a/src/z.ts';
export const dependency = 'packages/b/src/y.ts';
export const edit = (n: number) => ({
  [file]: "import { y } from '../../b/src/y.ts';\nexport const x = y + " + n + ';\n',
});
export const author = ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid'];
export const ref = 'refs/temrax/review-rounds';

export function setup(t: TestContext, team = false, rounds = 2, shortCheck = false) {
  const config = {
    ...CONFIG,
    ...(team ? teamProject : {}),
    mergeGovernance: { ...CONFIG.mergeGovernance, approvers: ['toy-owner'] },
    review: {
      ...CONFIG.review,
      rounds,
      shortCheck,
      required: [{ role: 'code-review', paths: [file, other, dependency] }],
    },
  };
  const p = onPlatform(t, config);
  const state = {
    number: 7,
    login: 'other',
    reply: 'toy-owner' as string | null,
    asked: 0,
    calls: 0,
    fail: false,
    invalidPrompt: false,
    shown: '',
    expectClaim: false,
    role: false,
    delta: file,
  };
  const read = (...args: string[]) => git(p.world.repository, args);
  const records = () =>
    read('for-each-ref', ref) === ''
      ? []
      : read('ls-tree', '--name-only', ref)
          .split('\n')
          .map((name) => JSON.parse(read('show', ref + ':' + name)));
  const github = platform({
    read: () =>
      ok(
        pullAnswer({
          number: state.number,
          headRefOid: p.head,
          baseRef: { target: { oid: p.tip } },
        }),
      ),
  });
  const host: Host = {
    ...p.host,
    terminal: () => ({
      show: (text) => {
        state.shown = text;
      },
      ask: async () => {
        assert.ok(state.shown.includes(state.delta));
        state.asked++;
        return state.reply;
      },
    }),
    github: () => ({
      run: async (args, input, limit) =>
        args.some((field) => field.includes('viewer'))
          ? {
              exit: 0,
              stdout: Buffer.from(JSON.stringify({ data: { viewer: { login: state.login } } })),
            }
          : github.runner.run(args, input, limit),
    }),
    transport: async (url, init) => {
      state.calls++;
      if (state.expectClaim) assert.equal(records().filter((r) => r.claim !== null).length, 1);
      if (state.fail && url.endsWith('/responses'))
        return json({ error: { type: 'server_error', message: 'Unavailable' } }, 503);
      return p.host.transport!(url, init);
    },
  };
  const invoke = async (
    action: 'authorize' | 'run' | 'status',
    code: number,
    extra: string[] = [],
    surface: Host = host,
  ) => {
    const args = p.args(action === 'run' ? 'run' : 'status', [
      ...(team ? ['--ci', 'github-actions'] : []),
      ...(state.role ? ['--operation', 'role'] : []),
      ...extra,
    ]);
    if (state.invalidPrompt && action === 'run')
      args[args.indexOf('--prompt-file') + 1] = p.world.file(
        'bad-request.txt',
        'diff --git a/x b/x\n',
      );
    args[1] = action;
    args[args.indexOf('--pull-request') + 1] = String(state.number);
    const exit = await run(args, surface);
    assert.equal(exit, code, JSON.stringify(p.last()));
    return p.last();
  };
  const check = async (jobs: number, round: number) => {
    const answer = await invoke('run', EXIT.passed);
    assert.equal(answer.status, 'written');
    assert.equal(answer.record.round, round);
    assert.equal(p.api.requests, jobs);
  };
  const exhausted = async () => {
    const starts = state.calls;
    assert.equal((await invoke('run', EXIT.domainBlocked)).reason.code, 'rounds_exhausted');
    assert.equal(state.calls, starts);
  };
  p.tip = p.commitOn(p.world.base, {
    [file]: 'export const x = 0;\n',
    [other]: 'export const z = 0;\n',
    [dependency]: 'export const y = 0;\n',
  });
  p.head = p.commitOn(p.tip, edit(1));
  return { p, state, read, records, invoke, check, exhausted, host, config };
}
