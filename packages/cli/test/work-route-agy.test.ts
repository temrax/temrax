// The receiver has no router imports. Observe the arguments, the real Git ref and
// the saved public records independently of the client's success indication.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test, { after, type TestContext } from 'node:test';
import { STATE_FORMAT } from '@temrax/router';
import { parseRouterJobRecord } from '@temrax/schema/router-job-record';
import { parseWorkResult } from '@temrax/schema/work-result';
import { compiledToyOptions } from '../../supervisor/test/support/host-guard.ts';
import { project, removeWorkFixtures, workCommand } from './support/work.ts';
import { makeHost } from './support/world.ts';

after(removeWorkFixtures);

const receiver = String.raw`
const fs = require('node:fs');
const args = process.argv.slice(2);
const input = fs.readFileSync(0,'utf8');
const arg = name => args[args.indexOf(name)+1];
const settings = args.includes('--settings') && JSON.parse(fs.readFileSync(arg('--settings'),'utf8'));
fs.appendFileSync(require('node:path').join(__dirname,'calls'),JSON.stringify({args,input,settings})+'\n');
if (args[0]==='login') {console.log('Signed in (Google OAuth).');return;}
const task = JSON.parse(input).message.content.split('\n\n## Answer format')[0];
const resumed = args.includes('--conversation');
const id = resumed ? arg('--conversation') : require('node:crypto').randomUUID();
const send = event => console.log(JSON.stringify(event));
send({event:'init',conversation_id:id,init:{model:'gemini-4-neon-high',cwd:process.cwd(),permission_mode:'proceed-in-sandbox'}});
fs.writeFileSync('original',resumed?'second':'first');
const usage = resumed
  ? {input_tokens:300,cache_read_tokens:120,output_tokens:60,thinking_tokens:35,total_tokens:360}
  : {input_tokens:100,cache_read_tokens:20,output_tokens:10,thinking_tokens:5,total_tokens:110};
send({event:'step_update',step_update:{conversation_id:id,step_type:'tool',tool_name:'edit_file',state:'DONE',tool_info:{name:'edit_file'},usage}});
send({event:'result',result:{conversation_id:id,status:'SUCCESS',response:'finished',num_turns:resumed?2:1,usage,
  denied_actions: task==='deny' ? [{action:'write_file'}] : []}});
`;

function command(t: TestContext, variant = '') {
  const base = project();
  const profile = {
    ...base.models[0],
    provider: 'google',
    model: variant === 'unknown' ? 'gemini-4-carbon' : 'gemini-4-neon',
    effort: variant === 'unknown' ? 'xhigh' : 'high',
  };
  const release = { ...base.security.providerData[0], provider: 'google' };
  const { host, root } = makeHost(t, variant === 'unmarked' ? ['openai'] : ['google']);
  const deny = join(root, 'private file');
  writeFileSync(deny, 'closed');
  const c = workCommand(t, {
    ...base,
    models: [profile, base.models[1]],
    security: {
      providerData: variant === 'unreleased' ? base.security.providerData : [release],
      readProfile: {
        allowedTools: ['read', 'list', 'search'],
        denyPaths: [variant === 'pattern' ? deny + '*' : deny],
      },
    },
  });
  if (variant !== 'branch') c.f.git('branch', '-m', 'antigravity/test');
  writeFileSync(join(c.client.home, 'stub.cjs'), '#!' + process.execPath + '\n' + receiver);
  delete c.options['--codex-home'];
  if (variant === 'mixed') c.options['--agy'] = c.client.executable;
  else if (variant !== 'client') {
    delete c.options['--codex'];
    c.options['--agy'] = c.client.executable;
  }
  const invoke = (brief: string, args: Record<string, string> = {}) => c.invoke(args, brief, host);
  return { ...c, invoke, deny };
}

test('only the released client can start, even for login', compiledToyOptions(), async (t) => {
  for (const [variant, refusal] of Object.entries({
    unmarked: 'subscription_not_personal',
    unreleased: 'provider_data_unreleased',
    client: 'route_unsupported',
    branch: 'branch_invalid',
    unknown: 'invalid_request',
    pattern: 'route_unsupported',
    mixed: 'invalid_option',
  })) {
    const c = command(t, variant);
    const summary = await c.invoke('write');
    assert.equal(summary.refusal, refusal, variant + ' ' + JSON.stringify(summary));
    assert.equal(c.client.calls().length, 0, variant);
  }
});

test(
  'a soft denial overrides success and leaves the real ref untouched',
  compiledToyOptions(),
  async (t) => {
    const c = command(t);
    const summary = await c.invoke('deny');
    assert.equal(summary.cause, 'invalid_response', JSON.stringify(summary));
    assert.equal(c.f.git('rev-parse', 'HEAD'), c.f.base);
    assert.equal(readFileSync(join(c.f.tree, 'original'), 'utf8'), 'first');
    assert.deepEqual(parseWorkResult(readFileSync(summary.result, 'utf8')).attempts[0]?.usage, {
      inputTokens: 120,
      outputTokens: 10,
    });
  },
);

test(
  'a refused continuation consumes the baseline before another process can reuse it',
  compiledToyOptions(),
  async (t) => {
    const c = command(t);
    const first = await c.invoke('write');
    const saved = parseWorkResult(readFileSync(first.result, 'utf8'));
    assert.ok(saved.conversation);
    const args = { '--conversation': saved.conversation };
    const denied = await c.invoke('deny', args);
    assert.equal(denied.cause, 'invalid_response');
    assert.equal((await c.invoke('continue', args)).refusal, 'continuation_invalid');
    assert.equal(c.client.calls().length, 4);
    assert.equal(c.f.git('rev-parse', 'HEAD'), saved.binding.head);
  },
);

test(
  'the matching writer commits twice and bills only the new tokens',
  compiledToyOptions(),
  async (t) => {
    const c = command(t);
    const first = await c.invoke('write');
    assert.equal(first.exit, 0, JSON.stringify(first));
    const saved = parseWorkResult(readFileSync(first.result, 'utf8'));
    assert.ok(saved.conversation);
    assert.equal(c.f.git('show', 'HEAD:original'), 'first');
    const second = await c.invoke('continue', { '--conversation': saved.conversation });
    assert.equal(second.exit, 0, JSON.stringify(second));
    assert.equal(c.f.git('show', 'HEAD:original'), 'second');
    assert.equal(c.f.git('rev-parse', 'HEAD^^'), c.f.base);
    const attempt = parseWorkResult(readFileSync(second.result, 'utf8')).attempts[0]!;
    assert.deepEqual(attempt.usage, { inputTokens: 300, outputTokens: 50 });
    // The second turn alone has 200 fresh tokens at the upper rate, 100 cache reads and 50 output.
    assert.ok(
      Math.abs(attempt.apiEquivalentCostUsd! - (200 * 3.75 + 100 * 0.15 + 50 * 15) / 1_000_000) <
        1e-10,
    );
    assert.equal(attempt.amountPaidUsd, null);
    assert.equal(attempt.channel, 'agy-cli');
    assert.deepEqual(parseRouterJobRecord(readFileSync(second.probeRecord, 'utf8')).attempts, [
      { profile: 'first', channel: 'agy-cli', billing: 'subscription' },
    ]);
    const calls = c.client.calls();
    assert.deepEqual(
      calls.map((call) => call.args[0]),
      ['login', '-p', 'login', '-p'],
    );
    for (const call of [calls[1]!, calls[3]!]) {
      const { args } = call;
      const { content } = (JSON.parse(call.input) as { message: { content: string } }).message;
      assert.ok(content.trimEnd().endsWith(STATE_FORMAT.trimEnd()), content);
      for (const value of [
        '--sandbox',
        '--print-timeout',
        '--disable-slash-commands',
        '--settings',
      ])
        assert.ok(args.includes(value));
      assert.equal(args[args.indexOf('--model') + 1], 'gemini-4-neon-high');
      assert.equal(args[args.indexOf('--mode') + 1], 'accept-edits');
      const { settings } = call as unknown as { settings: Record<string, unknown> };
      assert.deepEqual(settings, {
        toolPermission: 'proceed-in-sandbox',
        allowNonWorkspaceAccess: false,
        enableTerminalSandbox: true,
        modelProvider: '',
        useG1Credits: false,
        permissions: {
          allow: [],
          ask: [],
          deny: [
            'read_url(*)',
            'execute_url(*)',
            'download_url(*)',
            'mcp(*)',
            'read_file(' + c.deny + ')',
          ],
        },
      });
    }
    assert.equal(calls[3]!.args[calls[3]!.args.indexOf('--conversation') + 1], saved.conversation);
  },
);
