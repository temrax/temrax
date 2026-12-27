import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { project, workCommand } from './work.ts';
import { makeHost } from './world.ts';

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

export function command(t: TestContext, variant = '') {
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
