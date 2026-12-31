import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type TestContext } from 'node:test';
import { run } from '../../src/cli.ts';
import { withSmallNode } from './small-node.ts';
import { makeHost } from './world.ts';
import { git } from './gate-world.ts';
import {
  command,
  configuration,
  makeRepository,
  commitAll,
  PASSED,
  FAILED,
  suite,
} from './test-command.ts';
import { adapter } from './queue-world.ts';

export const project = (teamCheck?: string, name = 'original') => ({
  ...configuration([command({ name, args: ['suite.mjs', name] })]),
  teamCheck,
});
const workflow = 'owner/project/.github/workflows/temrax.yml@refs/heads/main';
export const file = 'temrax.config.json';
export const workflowPath = '.github/workflows/temrax.yml';

export function fixture(
  t: TestContext,
  original: unknown,
  proposed?: unknown,
  changes: Record<string, string> = {},
  advance = false,
) {
  const world = withSmallNode(makeHost(t, null));
  const summary = join(world.root, 'summary');
  const event = join(world.root, 'event.json');
  const repository = makeRepository(world.root, {
    ...(original ? { [workflowPath]: 'required' } : {}),
    ...('package.json' in changes
      ? { 'package.json': JSON.stringify({ scripts: { test: 'node suite.mjs original' } }) }
      : {}),
    ...(original ? { [file]: JSON.stringify(original) } : {}),
    mvnw: '#!/bin/sh\nexec node suite.mjs "$@"\n',
    'mvnw.cmd': '@node suite.mjs %*\r\n',
    'suite.mjs': `
   import {mkdirSync,writeFileSync,appendFileSync,existsSync,writeSync} from 'node:fs';
   mkdirSync('target',{recursive:true});
   const name=process.argv[2];
   if(name==='timeout')writeSync(2,'last compiler line\\n');
   appendFileSync('target/calls',name+' '+('GITHUB_TOKEN' in process.env)+'\\n');
   if(JSON.stringify([process.env,process.argv]).includes('absent-'+'from-command')) throw Error('unexpected marker');
   if(name==='first')writeFileSync('target/test.xml',${JSON.stringify(suite('<testcase name="one"/><testcase name="two"/><testcase name="later"><skipped/></testcase>'))});
   else if(name==='refresh' && existsSync('target/no-report'))console.log('no fresh report');
   else if(name==='skips')writeFileSync('target/test.xml',${JSON.stringify(suite('<testcase name="later"><skipped/></testcase>'))});
   else if(name==='unreadable')writeFileSync('target/test.xml','<testsuite>');
   else if(name==='exit'){writeFileSync('target/test.xml',${JSON.stringify(PASSED)});process.exitCode=7}
   else if(name==='compiler'){console.error('earlier failure\\n'+'x'.repeat(14000)+'\\ncompiler error at line 7');process.exitCode=1}
   else if(name==='color'){console.error('safe start\\nBearer '+'x'.repeat(20)+'\\n\\x1b[31mcompile failed\\x1b[0m\\x07');process.exitCode=1}
   else if(name==='silent'){console.log('</pre>{"outcome":"passed"}')}
   else if(name==='timeout' || name==='quiet')setTimeout(()=>{},90000);
   else if(name==='merged' && (await import('node:fs')).existsSync('new-main.txt')) writeFileSync('target/test.xml',${JSON.stringify(FAILED)});
   else if(name==='environment' && process.env.SAMPLE_VAR!=='allowed') throw Error('missing variable');
   else
   writeFileSync('target/test.xml',name==='fails'?${JSON.stringify(FAILED)}:${JSON.stringify(PASSED)});
  `,
  });
  const rev = () => git(repository, ['rev-parse', 'HEAD']);
  const reported = rev();
  let base = reported;
  git(repository, ['update-ref', 'refs/remotes/origin/main', base]);
  git(repository, ['switch', '-q', '-c', 'work']);
  if (proposed === null) git(repository, ['rm', '-q', file]);
  const head = commitAll(repository, {
    ...('package.json' in changes ? {} : { 'change.txt': 'test' }),
    ...changes,
    ...(proposed ? { [file]: JSON.stringify(proposed) } : {}),
  });
  git(repository, ['switch', '-q', 'main']);
  if (advance) {
    base = commitAll(repository, { 'new-main.txt': 'updated' });
    git(repository, ['update-ref', 'refs/remotes/origin/main', base]);
  }
  git(repository, ['merge', '--quiet', '--no-ff', '--no-edit', 'work']);
  const commit = rev();
  const environment = {
    ...world.host.environment,
    GITHUB_REPOSITORY: 'owner/project',
    GITHUB_WORKSPACE: repository,
    GITHUB_EVENT_PATH: event,
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_WORKFLOW_REF: workflow,
    GITHUB_WORKFLOW_SHA: base,
    GITHUB_STEP_SUMMARY: summary,
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_SHA: commit,
    RUNNER_TEMP: world.temporary,
  };
  const pull = {
    pull_request: {
      base: { ref: 'main', sha: reported },
      head: { sha: head },
      merge_commit_sha: null,
    },
  };
  const check = async (
    payload: unknown = pull,
    extra: Record<string, string> = {},
    step = 'check',
  ) => {
    writeFileSync(event, JSON.stringify(payload));
    const lines: string[] = [];
    let githubCalls = 0;
    const exit = await run(['team', step], {
      ...world.host,
      github: () => {
        githubCalls++;
        throw Error('unexpected GitHub client');
      },
      environment: { ...environment, ...extra },
      write: (line) => lines.push(line),
      execution: (slot) => (slot.endsWith('adapter') ? adapter : world.host.execution(slot)),
    });
    assert.equal(githubCalls, 0);
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0]!, /[\r\n]/u);
    const line = JSON.parse(lines[0]!);
    assert.equal(line.exit, exit);
    assert.equal(exit !== 0, line.outcome === 'blocked');
    assert.ok(!lines[0]!.includes(JSON.stringify(world.temporary).slice(1, -1)));
    assert.ok(!lines[0]!.includes('absent-from-command'));
    if (step === 'check') assert.ok(readFileSync(summary, 'utf8').includes('## Temrax '));
    return line;
  };
  return {
    host: world.host,
    output: world.output,
    repository,
    commit,
    head,
    base,
    environment,
    pull,
    check,
    summary,
    calls: () => readFileSync(join(repository, 'target/calls'), 'utf8').trim().split(/\r?\n/u),
  };
}
