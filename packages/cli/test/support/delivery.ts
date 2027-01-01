import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { adapter } from './queue-world.ts';
import type { TestContext } from 'node:test';
import { stackRequestDigest } from '@temrax/schema/stack-protocol';
import { stepIdentity } from '@temrax/schema/verify';
import type { Execution } from '@temrax/supervisor/execution';
import { run } from '../../src/cli.ts';
import { project } from '../../src/deliver.ts';
import type { Host } from '../../src/host.ts';
import { VERIFIED_PROJECT } from './claim-7.ts';
import { gateWorld, git, NAME, PULL } from './gate-world.ts';
import { FAILED, makeRepository, PASSED, TOOL, type Files } from './test-command.ts';
import { gitPath, makeHost } from './world.ts';
import {
  defaultBranchAnswer,
  MISSING_REPOSITORY,
  enqueueAnswer,
  landingAnswer,
  ok,
  platform,
  pullAnswer,
} from '../../../vcs-github/test/support/world.ts';

/**
 * A project that is neither Node nor Python: a tool of its own writes a report for each of two
 * commands. Every start of a command leaves a line in a file outside the checkout.
 */
const commandProject = (failing = false, caches = false): Files => ({
  '.gitignore': caches ? '.temrax/\ntarget/\nbuild/\n' : '.temrax/\n',
  'tool.mjs': caches
    ? TOOL +
      `
import { existsSync } from 'node:fs';
const previous = existsSync('target/shared') ? readFileSync('target/shared', 'utf8') : 'empty';
appendFileSync('../observed', file + ' saw ' + previous + '\\n');
mkdirSync('target', { recursive: true });
mkdirSync('build', { recursive: true });
writeFileSync(file === 'unit.json' ? 'target/unit' : 'build/slow', 'one');
writeFileSync('target/shared', file);
if (existsSync('build/bad')) process.exitCode = 1;
`
    : TOOL,
  ...Object.fromEntries(
    ['unit', 'slow'].map((name) => [
      `${name}.json`,
      JSON.stringify({
        write: { [`{reports}/${name}.xml`]: failing && name === 'slow' ? FAILED : PASSED },
        witness: '../starts',
        exit: failing && name === 'slow' ? 1 : 0,
        ...(failing && name === 'slow' ? { print: 'PRINTED-MARK' } : {}),
      }),
    ]),
  ),
});

/** The configuration `temrax init` writes for a project whose test command the caller names. */
async function setUp(
  t: TestContext,
  files: Files,
  mode: 'command' | 'scoped' | 'shared',
): Promise<string> {
  const { root, host, lines } = makeHost(t);
  const folder = makeRepository(root, files);
  const command = ['unit', 'slow'].flatMap((name) => [
    ...['--test-command', `node tool.mjs ${name}.json {reports}`],
    ...['--test-reports', `{reports}/${name}.xml`],
  ]);
  assert.equal(await run(['init', '--repository', folder, ...command], host), 0, lines.at(-1));
  const config = JSON.parse(readFileSync(join(folder, 'temrax.config.json'), 'utf8'));
  if (mode !== 'command') {
    const [unit, slow] = config.evidence.stack.commands;
    unit.paths = ['src/', 'ui/'];
    slow.paths = mode === 'shared' ? ['slow/', 'src/'] : ['slow/'];
  }
  // This project wants no collection after a delivery.
  return JSON.stringify({ ...config, observation: { collectAfterDelivery: false } }, null, 2);
}

export async function setup(
  t: TestContext,
  mode:
    | 'pass'
    | 'python'
    | 'command'
    | 'cached-command'
    | 'scoped'
    | 'shared'
    | 'failing-command'
    | 'red'
    | 'flaky'
    | 'reviewed'
    | 'unread'
    | 'untested'
    | 'observing'
    | 'moved'
    | 'counted' = 'pass',
  /** Whether main has a merge queue, or the default branch name. */
  queueOrMain: boolean | string = false,
  given?: { configText: string; files: Files },
  githubHost = 'github.com',
) {
  const queue = typeof queueOrMain === 'boolean' ? queueOrMain : false;
  const main = typeof queueOrMain === 'string' ? queueOrMain : 'main';
  const own =
    mode === 'command' ||
    mode === 'failing-command' ||
    mode === 'cached-command' ||
    mode === 'scoped' ||
    mode === 'shared';
  const world = await gateWorld(t, {
    ...(given
      ? { configText: given.configText }
      : own
        ? {
            configText: await setUp(
              t,
              commandProject(),
              mode === 'scoped' || mode === 'shared' ? mode : 'command',
            ),
          }
        : {}),
    config: {
      ...(githubHost === 'github.com' ? {} : { version: 10 }),
      required: mode === 'reviewed' ? [{ role: 'review', paths: ['src/'] }] : [],
      gateEffect: 'required',
      extra: {
        ...(githubHost === 'github.com' ? {} : { githubHost }),
        evidence: {
          ...(mode === 'python' ? { stack: { adapter: 'python' } } : {}),
          verify: { effectLevel: mode === 'observing' ? 'observing' : 'required' },
        },
      },
    },
    ...(mode === 'python'
      ? {
          delivery: {
            'tests/test_number.py':
              'import pytest\n\ndef test_rounding():\n    assert 0.3 == pytest.approx(0.1 + 0.2)\n',
          },
        }
      : {}),
    files: given
      ? given.files
      : own
        ? commandProject(mode === 'failing-command', mode === 'cached-command')
        : mode === 'python'
          ? {
              '.gitignore': '.temrax/\n__pycache__/\n.pytest_cache/\n',
              'pyproject.toml': '[project]\nname = "example"\nversion = "0.0.0"\n',
            }
          : {
              ...VERIFIED_PROJECT,
              ...(mode === 'unread' || mode === 'untested'
                ? {
                    'package.json': JSON.stringify({
                      scripts: { test: mode === 'unread' ? 'mocha' : undefined },
                    }),
                  }
                : {}),
              ...(mode === 'counted'
                ? {
                    '.gitignore': '.temrax/\nnode_modules/\n',
                    'list.mjs':
                      "import {readdirSync} from 'node:fs'; console.log(JSON.stringify(readdirSync('test')));\n",
                    // Vitest writes its JSON results next to the JUnit report.
                    'runner.mjs':
                      "import {spawnSync} from 'node:child_process';import {writeFileSync} from 'node:fs';\n" +
                      "const [junit,json]=process.argv.slice(2).map((arg)=>arg.slice(arg.indexOf('=')+1));\n" +
                      "writeFileSync(json,'{}');\n" +
                      "process.exitCode=spawnSync(process.execPath,['--test','--test-reporter=junit','--test-reporter-destination='+junit,'test/a.test.mjs'],{stdio:'inherit'}).status;\n",
                  }
                : {}),
              'test/a.test.mjs':
                "import test from 'node:test';\n" +
                (mode === 'counted'
                  ? "import {appendFileSync,mkdirSync,writeFileSync} from 'node:fs';appendFileSync(new URL('../../starts',import.meta.url),'S');\n" +
                    // Vitest rewrites an ignored cache like this one on every run.
                    "const cache=new URL('../node_modules/.vite/',import.meta.url);mkdirSync(cache,{recursive:true});writeFileSync(new URL('results.json',cache),String(process.hrtime.bigint()));\n"
                  : '') +
                (mode === 'red'
                  ? "test('fails',()=>{throw Error('failed')});"
                  : mode === 'flaky'
                    ? "import {existsSync,writeFileSync} from 'node:fs';const once=new URL('../../once',import.meta.url);\n" +
                      "test('fails once',()=>{if(existsSync(once))return;writeFileSync(once,'');throw Error('failed')});"
                    : "test('passes',()=>{});"),
            },
  });
  const { work, head, base } = world;
  git(work, ['branch', '-m', 'feature/first']);
  git(work, ['remote', 'add', 'origin', 'https://' + githubHost + '/' + NAME + '.git']);
  if (githubHost !== 'github.com') {
    git(work, ['update-ref', 'refs/remotes/origin/' + main, base]);
    git(work, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/' + main]);
  }
  const row = {
    number: PULL,
    source: NAME,
    target: NAME,
    branch: 'feature/first',
    state: 'open',
    draft: false,
    head,
    base,
    ref: main,
  };
  // What GitHub reports as the default branch of the repository; a test may switch it.
  // When `tip` is set separately from `row.base`, the fixture reproduces GitHub leaving a PR's
  // `.base.sha` / `baseRefOid` at an older commit after the default branch moved.
  /** `rules` and `merges` are what GitHub shows of the branch and of the ways to merge. */
  /** `name` is what the repository is called now, and `missing` that this account does not see it. */
  const remote: {
    main: string;
    tip?: string;
    rules?: object;
    merges?: object;
    name?: string;
    missing?: boolean;
    checks?: { readonly exit: number | null; readonly stdout: string };
  } = { main };
  let lastMerge = '';
  let advanced = false;
  let hook: (() => void) | undefined;
  let landingHook: (() => void) | undefined;
  const service = platform({
    read: () => {
      hook?.();
      const tip = remote.tip ?? row.base;
      return ok(
        pullAnswer(
          {
            headRefOid: row.head,
            baseRefName: row.ref,
            baseRefOid: row.base,
            baseRef: { target: { oid: mode === 'moved' ? 'd'.repeat(40) : tip } },
          },
          { ...(queue ? {} : { mergeQueue: null }), defaultBranchRef: { name: remote.main } },
        ),
      );
    },
    ...(queue && { enqueue: () => ok(enqueueAnswer()) }),
    landing: () => {
      landingHook?.();
      const after = advanced;
      if (after) advanced = false;
      const tip = remote.tip ?? row.base;
      const result = landingAnswer(tip, row.head, after, row.ref, remote.name ?? NAME);
      result.data.repository.defaultBranchRef.name = remote.main;
      Object.assign(result.data.repository.defaultBranchRef, remote.rules);
      Object.assign(result.data.repository, remote.merges);
      result.data.repository.pullRequest.baseRefOid = row.base;
      if (queue) Object.assign(result.data.repository.pullRequest, { isMergeQueueEnabled: true });
      if (tip !== base && git(work, ['merge-base', tip, row.head]) !== tip) {
        const tree = git(work, ['merge-tree', '--write-tree', tip, row.head]);
        const oid = git(work, [
          'commit-tree',
          tree,
          '-p',
          tip,
          '-p',
          row.head,
          '-m',
          'Predicted landing',
        ]);
        const { pullRequest, defaultBranchRef } = result.data.repository;
        if (after) {
          defaultBranchRef.target.oid = lastMerge;
          pullRequest.mergeCommit = { oid: lastMerge };
        } else {
          lastMerge = oid;
          Object.assign(pullRequest, {
            potentialMergeCommit: {
              oid,
              tree: { oid: tree },
              parents: { totalCount: 2, nodes: [{ oid: tip }, { oid: row.head }] },
            },
          });
        }
      }
      return ok(JSON.stringify(result));
    },
    advance: () => {
      advanced = true;
      return ok(JSON.stringify({ data: { updateRefs: { clientMutationId: null } } }));
    },
    defaultBranch: () =>
      remote.missing
        ? { exit: 1, stdout: MISSING_REPOSITORY }
        : ok(defaultBranchAnswer(remote.main, remote.tip ?? row.base, remote.name ?? NAME)),
    ...(true && { checks: () => remote.checks ?? { exit: 1, stdout: '' } }),
  });
  let listings = 0;
  // The counted step writes two reports, as Vitest's does. The Node stack answers only for the
  // step it built, so its requests and answers exchange the two identities.
  let built = { id: '' };
  let counted = '';
  const nodeStack: Execution = async (request) => {
    const input = JSON.stringify(
      JSON.parse(request.input, (_key, value) => {
        if (value === counted) return built.id;
        return value?.id === built.id ? built : value;
      }),
    );
    const result = await adapter({ ...request, input });
    const stdout = result.stdout
      .replace(stackRequestDigest(input), stackRequestDigest(request.input))
      .replaceAll(built.id, counted);
    return { ...result, stdout };
  };
  const hostFor = (rows: unknown, closedRows: unknown = [], onClosed?: () => void): Host => {
    let openEmpty = false;
    return {
      ...world.host,
      execution: (slot) => {
        if (mode === 'counted' && basename(slot) === 'listing') {
          const execute = world.host.execution(slot);
          return async (request) => {
            listings++;
            return execute(request);
          };
        }
        if (mode !== 'counted' || basename(slot) !== 'adapter') return world.host.execution(slot);
        return async (request) => {
          const { operation, input } = JSON.parse(request.input);
          if (operation === 'inventory' || operation === 'evidence') return nodeStack(request);
          const result = await adapter(request);
          // The fixture has a trusted adapter that knows this one file cannot
          // affect tests. Real Node and Python stacks conservatively select all.
          // The Node runner has no listing. Give the counted fixture a real
          // listing command so a premature inventory lookup is observable.
          if (operation === 'steps') {
            const reply = JSON.parse(result.stdout);
            assert.equal(reply.outcome, 'answered');
            for (const entry of reply.output.steps) {
              const junit = entry.report.path;
              const json = junit.replace(/\.xml$/, '.results.json');
              const args = [
                'runner.mjs',
                '--outputFile.junit=' + junit,
                '--outputFile.json=' + json,
              ];
              built = { ...entry.step, id: stepIdentity(entry.step) };
              entry.step = {
                ...entry.step,
                runner: 'vitest',
                outputs: [json, junit].sort(),
                command: { ...entry.step.command, args },
              };
              counted = stepIdentity(entry.step);
              entry.listing = {
                tool: 'node',
                cwd: '.',
                stdout: true,
                report: entry.report.path.replace(/\.xml$/, '.list.json'),
                args: ['list.mjs'],
              };
            }
            return { ...result, stdout: JSON.stringify(reply) };
          }
          if (
            operation === 'affected' &&
            input.changed.length === 1 &&
            input.changed[0] === 'docs/other.md'
          ) {
            const reply = JSON.parse(result.stdout);
            assert.equal(reply.outcome, 'answered');
            return {
              ...result,
              stdout: JSON.stringify({ ...reply, output: { tests: [], groups: [], unknown: [] } }),
            };
          }
          return result;
        };
      },
      github: () => ({
        run: async (args, input, limit) => {
          if (args[0] === 'api' && args[1] === '--hostname') {
            assert.equal(args[2], githubHost);
            if (
              args[3] ===
              'repos/' + NAME + '/pulls?state=open&per_page=10&head=example-org%3Afeature%2Ffirst'
            ) {
              openEmpty = Array.isArray(rows) && rows.length === 0;
              return { exit: 0, stdout: Buffer.from(JSON.stringify(rows)) };
            }
            if (
              args[3] ===
              'repos/' + NAME + '/pulls?state=closed&per_page=10&head=example-org%3Afeature%2Ffirst'
            ) {
              assert.equal(
                openEmpty,
                true,
                'closed pull requests may be queried only after an empty open-PR lookup',
              );
              onClosed?.();
              return { exit: 0, stdout: Buffer.from(JSON.stringify(closedRows)) };
            }
            assert.fail('unexpected GitHub API call: ' + args[3]);
          }
          return service.runner.run(args, input, limit);
        },
      }),
    };
  };
  const target = await project(world.host, work, gitPath());
  return {
    world,
    service,
    target,
    row,
    remote,
    hostFor,
    listings: () => listings,
    onRead(fn?: () => void) {
      hook = fn;
    },
    onLanding(fn?: () => void) {
      landingHook = fn;
    },
  };
}

// Count actual records independently of the lookup and journal pointers.
export function greenDigests(home: string) {
  return readdirSync(join(home, '.temrax', 'state', 'verify', 'evidence'), {
    recursive: true,
    withFileTypes: true,
  })
    .filter(
      (entry) =>
        entry.isFile() &&
        readFileSync(join(entry.parentPath, entry.name)).includes('"kind":"green-record"'),
    )
    .map((entry) => entry.name);
}
