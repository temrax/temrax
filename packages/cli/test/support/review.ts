// `temrax review` end to end on the native launcher: a pull request in the bare repository of the
// local VCS adapter, a base configuration that sets up only review, the real supervisor and an
// invented Claude CLI. No network, no listening port; every file below the test's own folder.
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { parseGovernanceRecord } from '@temrax/schema/governance';
import type { GovernanceRecords } from '@temrax/schema/governance';
import { createLocalVcs } from '@temrax/vcs-local';
import type { Host } from '../../src/host.ts';
import { json, message, reasoning, response } from '../../../router/test/support/openai.ts';
import { claudeStub } from './stub-cli.ts';
import type { Stub } from './stub-cli.ts';
import { gitPath, KEY_NAME, makeWorld, MODEL, RELEASE } from './world.ts';
import type { World } from './world.ts';

export const PROMPT = 'Review the change to example.ts and answer with a verdict line.';
export const PULL = 7;
export const NAME = 'example-org/example-repo';
// A priced model of the bundled catalog: under a job budget the router starts no API attempt for a
// model it cannot price.
const API_MODEL = 'gpt-6.1-sol';
const OPENAI_KEY = 'TEMRAX_EXAMPLE_OPENAI_KEY';

// The world's host with an invented OpenAI key and a stub of the Responses API transport that
// answers every response request with `answer()`; no network.
export function apiHost(world: Pick<World, 'host'>, answer: () => string): Host {
  return {
    ...world.host,
    environment: { ...world.host.environment, [OPENAI_KEY]: 'invented-openai-value-never-real' },
    transport: async (url, init) => {
      const body =
        typeof init.body === 'string' ? (JSON.parse(init.body) as Record<string, unknown>) : {};
      if (url.endsWith('/responses/input_tokens'))
        return json({ object: 'response.input_tokens', input_tokens: 1000 });
      if (url.endsWith('/responses'))
        return json(
          response(API_MODEL, [reasoning, message(answer())], {
            tools: body.tools as readonly unknown[],
            effort: 'high',
          }),
        );
      return json({ error: { code: 'not_found' } }, 404);
    },
  };
}

// A version-6 configuration that sets up only review: router, models, credentials, the data
// release of both providers, review and the verdict's effect level; no verify, stack, observation or
// procedure section.
export function reviewOnly(effectLevel: 'observing' | 'required') {
  return {
    schemaVersion: 6,
    router: {
      route: 'api-first',
      assignments: [
        { role: 'code-review', profiles: ['claude-review'] },
        // A role call runs only through the Responses API.
        { role: 'qa-check', profiles: ['sol'] },
        { role: 'qa-other', profiles: ['sol'] },
      ],
      maxBudgetUsd: 2,
      timeoutMs: 120000,
    },
    models: [
      {
        id: 'claude-review',
        provider: 'anthropic',
        family: 'claude',
        model: MODEL,
        effort: 'high',
      },
      // The authors' family and model: a declared author needs a profile of its family.
      {
        id: 'gpt-author',
        provider: 'openai',
        family: 'gpt',
        model: 'gpt-example-1',
        effort: 'high',
      },
      {
        id: 'sol',
        provider: 'openai',
        family: 'gpt',
        model: API_MODEL,
        effort: 'high',
      },
    ],
    credentials: {
      names: [
        { provider: 'anthropic', name: KEY_NAME },
        { provider: 'openai', name: OPENAI_KEY },
      ],
    },
    security: { providerData: RELEASE },
    review: {
      familyPolicy: [
        { role: 'code-review', policy: 'other-family' },
        { role: 'qa-check', policy: 'any' },
        { role: 'qa-other', policy: 'any' },
      ],
      rounds: 2,
    },
    mergeGovernance: { verdict: { effectLevel } },
  };
}

interface Pull {
  readonly world: World;
  readonly stub: Stub;
  readonly bare: string;
  head: string;
  git(args: string[], input?: string): string;
  // Commits a change of example.ts in the working repository and moves the pull request to it.
  moveHead(text: string): Promise<string>;
  args(subcommand: 'run' | 'status', extra?: readonly string[]): string[];
  lastLine(): Record<string, unknown>;
}

export async function setup(
  t: TestContext,
  answer: string,
  options: {
    readonly effectLevel?: 'observing' | 'required';
    readonly config?: unknown;
    // The providers of the world's personal-host mark, or null for none; both by default.
    readonly personal?: readonly string[] | null;
  } = {},
): Promise<Pull> {
  const world = makeWorld(t, {
    config: options.config ?? reviewOnly(options.effectLevel ?? 'required'),
    ...(options.personal === undefined ? {} : { personal: options.personal }),
  });
  const stub = claudeStub(join(world.root, 'claude'), { billing: 'subscription', answer });
  const bare = join(world.root, 'pulls.git');
  const vcs = await createLocalVcs(bare);
  const env = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  };
  const work = (args: string[]) =>
    execFileSync(gitPath(), ['-C', world.repository, ...args], { encoding: 'utf8', env }).trim();
  const git = (args: string[], input?: string) =>
    execFileSync(gitPath(), ['--git-dir', bare, ...args], { encoding: 'utf8', env, input });
  work([
    'push',
    '--quiet',
    bare,
    `${world.base}:refs/heads/main`,
    `${world.candidate}:refs/heads/topic`,
  ]);
  await vcs.openDraft({ id: PULL, base: world.base, head: world.candidate });
  const pull: Pull = {
    world,
    stub,
    bare,
    head: world.candidate,
    git,
    async moveHead(text) {
      writeFileSync(join(world.repository, 'example.ts'), text);
      work(['add', '--all']);
      work([
        '-c',
        'user.name=Example Author',
        '-c',
        'user.email=author@example.invalid',
        'commit',
        '--quiet',
        '--message',
        'fix',
      ]);
      const head = work(['rev-parse', 'HEAD']);
      work(['push', '--quiet', bare, `${head}:refs/heads/topic`]);
      // The local adapter has no move of a request's head: the record is written as a platform's
      // would read after a push.
      const record = { version: 1, id: PULL, base: world.base, head, state: 'draft' };
      const blob = git(['hash-object', '-w', '--stdin'], JSON.stringify(record) + '\n').trim();
      const tree = git(['mktree'], `100644 blob ${blob}\tpr.json\n`).trim();
      git(['update-ref', `refs/temrax/pulls/${PULL}`, tree]);
      pull.head = head;
      return head;
    },
    args(subcommand, extra = []) {
      const common = [
        'review',
        subcommand,
        '--repository',
        bare,
        '--pull-request',
        String(PULL),
        '--repository-name',
        NAME,
        '--git',
        gitPath(),
        // The code review role, unless the case names another.
        ...(extra.includes('--role') ? [] : ['--role', 'code-review']),
      ];
      if (subcommand === 'status') return [...common, ...extra];
      const round = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
      return [
        ...common,
        '--authors',
        world.file(
          `authors-${round}.json`,
          JSON.stringify({
            candidate: pull.head,
            entries: [{ kind: 'author', family: 'gpt', model: 'gpt-example-1' }],
          }),
        ),
        '--prompt-file',
        world.file(`prompt-${round}.txt`, PROMPT),
        '--result',
        join(world.root, `result-${round}.json`),
        ...(extra.includes('--route') ? [] : ['--route', 'subscription-only']),
        '--claude',
        stub.executable,
        ...extra,
      ];
    },
    lastLine: () => JSON.parse(world.lines.at(-1)!) as Record<string, unknown>,
  };
  return pull;
}

export const reviewCalls = (stub: Stub) =>
  stub.calls().filter((call) => call.input.includes(PROMPT));

// The records of a store ref, each read by its version-1 reader.
export function stored<K extends 'verdict' | 'role-result'>(
  pull: Pull,
  ref: string,
  kind: K,
): GovernanceRecords[K][] {
  if (pull.git(['for-each-ref', ref]).trim() === '') return [];
  return pull
    .git(['ls-tree', '--name-only', ref])
    .trim()
    .split('\n')
    .map((name) => parseGovernanceRecord(pull.git(['show', `${ref}:${name}`]), kind));
}

export function reportOf(pull: Pull, digest: string): string {
  return pull.git(['show', `refs/temrax/reports/${PULL}:${digest}.md`]);
}
