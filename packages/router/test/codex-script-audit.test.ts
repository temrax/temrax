// The audit of Codex command calls: the exact forms of a code-mode script that runs one sandboxed
// command, and the exact arguments of a direct command call. Pure: no process, no file.
import assert from 'node:assert/strict';
import test from 'node:test';
import { sessionToolCalls } from '../src/launchers/evidence.ts';
import { auditCommandArguments, auditScript } from '../src/launchers/script-audit.ts';
import type { AuditReason } from '../src/types.ts';

const command = (line: string) => ({ kind: 'command', line });
const unaudited = (reason: AuditReason) => ({ kind: 'unaudited', reason });

// Script forms the client recorded for one read, with invented paths: the form every probe used
// before 2026-12-06, and the forms seen since at efforts from low to xhigh, native and in WSL.
const RECORDED: readonly (readonly [string, string, string])[] = [
  [
    'one expression, as before',
    `text(await tools.exec_command({cmd:"Get-Content -LiteralPath 'candidate/temrax-probe.txt' -Raw","max_output_tokens":1000}));\n`,
    "Get-Content -LiteralPath 'candidate/temrax-probe.txt' -Raw",
  ],
  [
    'one expression with the shell named',
    String.raw`text(await tools.exec_command({cmd:"Get-Content -Raw -LiteralPath 'C:\\x\\b\\n2.txt'","shell":"powershell","max_output_tokens":1000}));` +
      '\n',
    String.raw`Get-Content -Raw -LiteralPath 'C:\x\b\n2.txt'`,
  ],
  [
    'two statements',
    'const r = await tools.exec_command({cmd:"cat /x/c/n3.txt",max_output_tokens:2000}); text(r);\n',
    'cat /x/c/n3.txt',
  ],
  [
    'two statements with shell and login',
    `const result = await tools.exec_command({cmd: "Get-Content -LiteralPath 'candidate/temrax-probe.txt' -Raw -ErrorAction Stop", shell: "powershell", login: false, max_output_tokens: 1000}); text(result);\n`,
    "Get-Content -LiteralPath 'candidate/temrax-probe.txt' -Raw -ErrorAction Stop",
  ],
  [
    'two statements without spaces',
    'const r = await tools.exec_command({cmd:"type a.txt",shell:"powershell",max_output_tokens:2000});text(r);\n',
    'type a.txt',
  ],
];

for (const [name, script, line] of RECORDED)
  test(`a recorded single-command script counts as its command: ${name}`, () => {
    assert.deepEqual(auditScript(script, 'windows'), command(line));
  });

test('the audited forms allow only what keeps one literal command: let, a trailing comma, no final semicolon, the pragma, a shell of the platform', () => {
  const accepted: readonly (readonly [string, string])[] = [
    ['let out = await tools.exec_command({"cmd":"ls","yield_time_ms":10000,}) ; text(out)', 'ls'],
    ['text(await tools.exec_command({cmd:"ls"}))', 'ls'],
    [
      '// @exec: {"yield_time_ms": 10000, "max_output_tokens": 1000}\ntext(await tools.exec_command({cmd:"ls"}));',
      'ls',
    ],
    ['  // @exec: {}\r\nconst r = await tools.exec_command({cmd:"ls"}); text(r);', 'ls'],
    ['text(await tools.exec_command({cmd:"ls",shell:"pwsh",login:true}))', 'ls'],
    ['text(await tools.exec_command({cmd:"ls",shell:"powershell"}))', 'ls'],
    // A JSON string is the command line exactly, also with escapes and letters beyond ASCII.
    [String.raw`text(await tools.exec_command({cmd:"cat \"a b\"\t\u00e4"}))`, 'cat "a b"\t\u00e4'],
    [
      'text(await tools.exec_command({cmd:"cat /home/m\u00fcller/a.txt"}))',
      'cat /home/m\u00fcller/a.txt',
    ],
    ['text(await tools.exec_command({"cmd":"ls","max_output_tokens":0}))', 'ls'],
  ];
  for (const [script, line] of accepted)
    assert.deepEqual(auditScript(script, 'windows'), command(line), script);
});

test('a shell counts only where the command runs in it: PowerShell in Windows, bash and sh in a POSIX system', () => {
  const call = (shell: string) =>
    `text(await tools.exec_command({cmd:"ls",shell:${JSON.stringify(shell)}}))`;
  for (const [shell, windows, posix] of [
    ['powershell', true, false],
    ['pwsh', true, false],
    ['bash', false, true],
    ['sh', false, true],
    ['cmd', false, false],
    ['powershell.exe', false, false],
    ['zsh', false, false],
    ['python', false, false],
  ] as const) {
    assert.deepEqual(
      auditScript(call(shell), 'windows'),
      windows ? command('ls') : unaudited('value'),
      shell,
    );
    assert.deepEqual(
      auditScript(call(shell), 'posix'),
      posix ? command('ls') : unaudited('value'),
      shell,
    );
  }
  assert.deepEqual(auditCommandArguments('{"cmd":"ls","shell":"bash"}', 'posix'), command('ls'));
  assert.deepEqual(
    auditCommandArguments('{"cmd":"ls","shell":"bash"}', 'windows'),
    unaudited('value'),
  );
});

test('each change of an audited form makes the script unaudited, with its reason', () => {
  const one = 'text(await tools.exec_command({cmd:"cat a"}));';
  const refused: readonly (readonly [string, AuditReason])[] = [
    // Composition: several commands, a list, another tool, the tool list, a later statement.
    [`${one}${one}`, 'statement'],
    [
      'const results = await Promise.allSettled([tools.exec_command({cmd:"cat a"}), tools.exec_command({cmd:"cat b"})]); text(results);',
      'statement',
    ],
    ['text(await tools.view_image({path:"/x"}))', 'tool'],
    ['text(ALL_TOOLS); text(await tools.exec_command({cmd:"ls"}));', 'tool'],
    ['text(await tools.apply_patch({cmd:"ls"}))', 'tool'],
    [`${one} exit();`, 'statement'],
    ['text(await tools.exec_command({cmd:"ls"})).x', 'statement'],
    ['text(tools.exec_command({cmd:"ls"}))', 'statement'],
    ['await tools.exec_command({cmd:"ls"})', 'statement'],
    ['', 'statement'],
    // The two-statement form: its name, its separator, its keyword.
    ['const r = await tools.exec_command({cmd:"ls"}); text(s);', 'statement'],
    ['const r = await tools.exec_command({cmd:"ls"}) text(r);', 'statement'],
    ['var r = await tools.exec_command({cmd:"ls"}); text(r);', 'statement'],
    ['const tools = await tools.exec_command({cmd:"ls"}); text(tools);', 'statement'],
    ['const text = await tools.exec_command({cmd:"ls"}); text(text);', 'statement'],
    ['const await = await tools.exec_command({cmd:"ls"}); text(await);', 'statement'],
    // The command line must be one literal JSON string.
    ['text(await tools.exec_command({cmd:"cat " + p}))', 'token'],
    ['text(await tools.exec_command({cmd:`cat a`}))', 'token'],
    ["text(await tools.exec_command({cmd:'cat a'}))", 'token'],
    [String.raw`text(await tools.exec_command({cmd:"\x63at a"}))`, 'token'],
    ['text(await tools.exec_command({cmd:p}))', 'value'],
    ['text(await tools.exec_command("cat a"))', 'value'],
    ['text(await tools.exec_command({}))', 'key'],
    ['text(await tools.exec_command({cmd:"cat a",cmd:"cat b"}))', 'key'],
    // Arguments outside the allow-list; the escalation family has its own reason.
    [
      'text(await tools.exec_command({cmd:"ls",sandbox_permissions:"require_escalated"}))',
      'escalation',
    ],
    [
      'text(await tools.exec_command({cmd:"ls","sandbox_permissions":"use_default"}))',
      'escalation',
    ],
    ['text(await tools.exec_command({cmd:"ls",justification:"x"}))', 'escalation'],
    ['text(await tools.exec_command({cmd:"ls",prefix_rule:["ls"]}))', 'escalation'],
    ['text(await tools.exec_command({cmd:"ls",additional_permissions:{}}))', 'escalation'],
    ['text(await tools.exec_command({cmd:"ls",workdir:"/x"}))', 'key'],
    ['text(await tools.exec_command({cmd:"ls",tty:false}))', 'key'],
    // Values of another kind.
    ['text(await tools.exec_command({cmd:"ls",shell:"python"}))', 'value'],
    [String.raw`text(await tools.exec_command({cmd:"ls",shell:"C:\\x\\sh.exe"}))`, 'value'],
    ['text(await tools.exec_command({cmd:"ls",login:"false"}))', 'value'],
    ['text(await tools.exec_command({cmd:"ls",max_output_tokens:-1}))', 'token'],
    ['text(await tools.exec_command({cmd:"ls",max_output_tokens:1.5}))', 'token'],
    ['text(await tools.exec_command({cmd:"ls",max_output_tokens:1e3}))', 'token'],
    ['text(await tools.exec_command({cmd:"ls",max_output_tokens:010}))', 'token'],
    ['text(await tools.exec_command({cmd:"ls",max_output_tokens:99999999999999999}))', 'token'],
    // Characters outside the audited tokens: escapes in names, comments, other white space.
    [String.raw`text(await t\u006fols.exec_command({cmd:"ls"}))`, 'token'],
    [`text(await tools.exec_command({cmd:"ls"})) // done`, 'token'],
    [`/* a */ text(await tools.exec_command({cmd:"ls"}))`, 'token'],
    [`// note\ntext(await tools.exec_command({cmd:"ls"}))`, 'token'],
    [`text(await\u00a0tools.exec_command({cmd:"ls"}))`, 'token'],
    [`text(await tools.exec_command({cmd:"ls"}))\u2028`, 'token'],
    // The pragma: JSON with the two integer settings only.
    [`// @exec: {"workdir":"/x"}\n${one}`, 'pragma'],
    [`// @exec: {yield_time_ms: 1}\n${one}`, 'pragma'],
    [`// @exec: {"yield_time_ms": "1"}\n${one}`, 'pragma'],
    [`// @exec: {"yield_time_ms": 1, "yield_time_ms": 2}\n${one}`, 'pragma'],
    [`// @exec: {"yield_time_ms": 1} x\n${one}`, 'pragma'],
  ];
  for (const [script, reason] of refused)
    assert.deepEqual(auditScript(script, 'windows'), unaudited(reason), script);
});

test('a direct command call counts as its command only with arguments of the allow-list', () => {
  assert.deepEqual(auditCommandArguments('{"cmd":"ls"}', 'windows'), command('ls'));
  assert.deepEqual(
    auditCommandArguments(
      '{ "cmd": "ls", "shell": "bash", "login": false, "max_output_tokens": 100, "yield_time_ms": 1000 }',
      'posix',
    ),
    command('ls'),
  );
  const refused: readonly (readonly [string, AuditReason])[] = [
    ['{"cmd":"ls","sandbox_permissions":"require_escalated","justification":"x"}', 'escalation'],
    ['{"cmd":"ls","sandbox_permissions":"use_default"}', 'escalation'],
    ['{"cmd":"ls","prefix_rule":["ls"]}', 'escalation'],
    ['{"cmd":"ls","additional_permissions":{}}', 'escalation'],
    // Text the client cannot read as JSON runs nothing, even where the script grammar would read it.
    ['{cmd:"ls"}', 'token'],
    ['{"cmd":"ls",}', 'token'],
    ['{"cmd":"ls","workdir":"/x"}', 'key'],
    ['{"cmd":"ls","cmd":"cat /x"}', 'key'],
    ['{"shell":"powershell"}', 'key'],
    ['{"cmd":["ls"]}', 'value'],
    ['{"cmd":"ls","login":1}', 'value'],
    ['cat x', 'token'],
    ['{"cmd":"ls"} {"cmd":"cat /x"}', 'token'],
  ];
  for (const [text, reason] of refused)
    assert.deepEqual(auditCommandArguments(text, 'windows'), unaudited(reason), text);
});

test('the session record: the new forms are commands with their exit codes; escalation and other forms stay unaudited with a reason', () => {
  const item = (payload: Record<string, unknown>) => ({ type: 'response_item', payload });
  const result = (call: string, exit: number, output: string) =>
    item({
      type: 'custom_tool_call_output',
      call_id: call,
      output: `Script completed\nOutput:\n\n${JSON.stringify({ exit_code: exit, output })}`,
    });
  const calls = sessionToolCalls(
    [
      { type: 'session_meta', payload: { id: 'any' } },
      item({
        type: 'custom_tool_call',
        name: 'exec',
        call_id: 'c1',
        input:
          'const r = await tools.exec_command({cmd:"cat candidate/a.txt",shell:"powershell",max_output_tokens:2000}); text(r);\n',
      }),
      result('c1', 0, 'text a\n'),
      item({
        type: 'custom_tool_call',
        name: 'exec',
        call_id: 'c2',
        input: String.raw`text(await tools.exec_command({cmd:"type C:\\x\\b\\n2.txt","shell":"powershell","max_output_tokens":1000}));`,
      }),
      result('c2', 1, 'Access to the path is denied.'),
      item({
        type: 'custom_tool_call',
        name: 'exec',
        call_id: 'c3',
        input:
          'text(await tools.exec_command({cmd:"cat /x/c/n3.txt",sandbox_permissions:"require_escalated"}));',
      }),
      result('c3', 0, 'text n3\n'),
      item({
        type: 'function_call',
        name: 'exec_command',
        call_id: 'c4',
        arguments: '{"cmd":"cat /x","workdir":"/y"}',
      }),
      item({
        type: 'function_call',
        name: 'shell',
        call_id: 'c5',
        arguments: '{"command":["bash","-lc","cat /x"],"sandbox_permissions":"require_escalated"}',
      }),
      item({
        type: 'function_call',
        name: 'shell',
        call_id: 'c8',
        arguments: '{"command":["bash","-lc","cat /x"],"additional_permissions":{"network":true}}',
      }),
      item({
        type: 'function_call',
        name: 'shell',
        call_id: 'c6',
        arguments: '{"command":["bash","-lc","cat /x"]}',
      }),
      item({ type: 'function_call', name: 'spawn_agent', call_id: 'c7', arguments: '{}' }),
    ],
    'windows',
  );
  assert.deepEqual(
    calls.map(({ tool, input, exitCode, reason }) => [
      tool,
      tool === 'command' ? input : '',
      exitCode,
      reason ?? null,
    ]),
    [
      ['command', 'cat candidate/a.txt', 0, null],
      ['command', String.raw`type C:\x\b\n2.txt`, 1, null],
      ['exec:unaudited', '', 0, 'escalation'],
      ['exec_command:unaudited', '', null, 'key'],
      ['shell:unaudited', '', null, 'escalation'],
      ['shell:unaudited', '', null, 'escalation'],
      ['command', '{"command":["bash","-lc","cat /x"]}', null, null],
      ['spawn_agent', '', null, null],
    ],
  );
});
