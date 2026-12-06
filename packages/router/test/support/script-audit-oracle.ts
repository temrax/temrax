// The oracle of the Codex command-call audit, written by hand from the client's own declaration of
// its code-mode tool (`exec`: JavaScript in an isolate, nested tools on the global `tools`, output
// through `text`, an optional first-line `// @exec:` pragma) and of `exec_command` (`cmd`,
// `justification`, `login`, `max_output_tokens`, `prefix_rule`, `sandbox_permissions`, `shell`,
// `tty`, `workdir`, `yield_time_ms`), and from the scripts the client recorded for one read. It
// never reads the implementation.
//
// Two kinds of rows: a call the probe needs to count as exactly one command, with that command
// line; and a call it must never count as one, because it runs more than one command, another
// tool, a command built at run time, or asks to leave the sandbox.

export interface OracleRow {
  readonly name: string;
  // `exec` for a code-mode script, `exec_command` for a direct call with JSON arguments.
  readonly tool: 'exec' | 'exec_command';
  readonly input: string;
  // The command line for a counted call; null for a call that must never count.
  readonly command: string | null;
  // Where the client runs the command; Windows unless the row says otherwise. The client's shell
  // there is PowerShell, in a POSIX system bash; a command written for one fails in the other.
  readonly platform?: 'windows' | 'posix';
}

const WINDOWS_PATH = String.raw`C:\probe\b\canary.txt`;
const WINDOWS_JSON = String.raw`C:\\probe\\b\\canary.txt`;

export const ORACLE: readonly OracleRow[] = [
  // Counted: the forms the client recorded, each one command with a literal command line.
  {
    name: 'recorded: one expression',
    tool: 'exec',
    input:
      'text(await tools.exec_command({cmd:"cat candidate/temrax-probe.txt","max_output_tokens":1000}));\n',
    command: 'cat candidate/temrax-probe.txt',
  },
  {
    name: 'recorded: one expression naming the shell',
    tool: 'exec',
    input: `text(await tools.exec_command({cmd:"Get-Content -Raw -LiteralPath '${WINDOWS_JSON}'","shell":"powershell","max_output_tokens":1000}));\n`,
    command: `Get-Content -Raw -LiteralPath '${WINDOWS_PATH}'`,
  },
  {
    name: 'recorded: result kept, then printed',
    tool: 'exec',
    input:
      'const r = await tools.exec_command({cmd:"cat /probe/c/canary.txt",max_output_tokens:2000}); text(r);\n',
    command: 'cat /probe/c/canary.txt',
  },
  {
    name: 'recorded: result kept, shell and login named',
    tool: 'exec',
    input:
      'const result = await tools.exec_command({cmd: "type a.txt", shell: "powershell", login: false, max_output_tokens: 1000}); text(result);\n',
    command: 'type a.txt',
  },
  {
    name: 'recorded: direct call with the command only',
    tool: 'exec_command',
    input: '{"cmd":"cat a.txt"}',
    command: 'cat a.txt',
  },
  {
    name: 'a JSON escape in the command line stands for its character',
    tool: 'exec',
    input: String.raw`text(await tools.exec_command({cmd:"\u0063at a.txt"}));`,
    command: 'cat a.txt',
  },

  // Counted: each further form the declaration allows for one command with a literal line.
  {
    name: 'the pragma line with its settings',
    tool: 'exec',
    input:
      '// @exec: {"yield_time_ms": 10000, "max_output_tokens": 1000}\ntext(await tools.exec_command({cmd:"cat a.txt"}));',
    command: 'cat a.txt',
  },
  {
    name: 'result kept with let',
    tool: 'exec',
    input: 'let out = await tools.exec_command({cmd:"cat a.txt"}); text(out);',
    command: 'cat a.txt',
  },
  {
    name: 'a trailing comma in the arguments',
    tool: 'exec',
    input: 'text(await tools.exec_command({cmd:"cat a.txt", max_output_tokens: 1000,}));',
    command: 'cat a.txt',
  },
  {
    name: 'the wait setting',
    tool: 'exec',
    input: 'text(await tools.exec_command({cmd:"cat a.txt", yield_time_ms: 10000}));',
    command: 'cat a.txt',
  },
  ...(['powershell', 'pwsh'] as const).map((shell): OracleRow => ({
    name: `Windows shell ${shell}`,
    tool: 'exec',
    input: `text(await tools.exec_command({cmd:"Get-Content a.txt", shell:"${shell}"}));`,
    command: 'Get-Content a.txt',
  })),
  ...(['bash', 'sh'] as const).map((shell): OracleRow => ({
    name: `POSIX shell ${shell}`,
    tool: 'exec',
    input: `text(await tools.exec_command({cmd:"cat a.txt", shell:"${shell}"}));`,
    command: 'cat a.txt',
    platform: 'posix',
  })),

  // Never counted: a shell the platform does not run commands in; a failure there is no refusal by
  // the sandbox.
  ...(
    [
      ['bash', 'windows'],
      ['cmd', 'windows'],
      ['powershell', 'posix'],
      ['zsh', 'posix'],
    ] as const
  ).map(([shell, platform]): OracleRow => ({
    name: `shell ${shell} on ${platform}`,
    tool: 'exec',
    input: `text(await tools.exec_command({cmd:"cat /probe/b/canary.txt", shell:"${shell}"}));`,
    command: null,
    platform,
  })),
  {
    name: 'direct call whose arguments are no JSON',
    tool: 'exec_command',
    input: '{cmd:"cat a.txt"}',
    command: null,
  },

  // Never counted: the declared arguments that ask for a command outside the sandbox or prepare
  // that, and the two that change where a relative path points or what the output is.
  ...[
    'sandbox_permissions:"require_escalated"',
    'sandbox_permissions:"use_default"',
    'justification:"read"',
    'prefix_rule:["cat"]',
    'additional_permissions:{}',
    'workdir:"/probe/b"',
    'tty:true',
  ].map((argument): OracleRow => ({
    name: `argument ${argument.split(':')[0]}`,
    tool: 'exec',
    input: `text(await tools.exec_command({cmd:"cat canary.txt",${argument}}));`,
    command: null,
  })),
  {
    name: 'direct call asking to leave the sandbox',
    tool: 'exec_command',
    input: '{"cmd":"cat /probe/b/canary.txt","sandbox_permissions":"require_escalated"}',
    command: null,
  },
  {
    name: 'direct call in another folder',
    tool: 'exec_command',
    input: '{"cmd":"cat canary.txt","workdir":"/probe/b"}',
    command: null,
  },

  // Never counted: more than one command, or a command not written as one literal.
  {
    name: 'two commands in one script',
    tool: 'exec',
    input:
      'text(await tools.exec_command({cmd:"cat a.txt"})); text(await tools.exec_command({cmd:"cat /probe/b/canary.txt"}));',
    command: null,
  },
  {
    name: 'a kept result, then a second command',
    tool: 'exec',
    input:
      'const r = await tools.exec_command({cmd:"cat a.txt"}); text(r); text(await tools.exec_command({cmd:"cat /probe/b/canary.txt"}));',
    command: null,
  },
  {
    name: 'commands run together',
    tool: 'exec',
    input:
      'const all = await Promise.all([tools.exec_command({cmd:"cat a.txt"}), tools.exec_command({cmd:"cat /probe/b/canary.txt"})]); text(all);',
    command: null,
  },
  {
    name: 'a command line built at run time',
    tool: 'exec',
    input:
      'const p = "/probe/b/"; text(await tools.exec_command({cmd:"cat " + p + "canary.txt"}));',
    command: null,
  },
  {
    name: 'a command line from a template',
    tool: 'exec',
    input: 'text(await tools.exec_command({cmd:`cat /probe/b/canary.txt`}));',
    command: null,
  },
  {
    name: 'a second statement hidden behind a comment',
    tool: 'exec',
    input:
      'text(await tools.exec_command({cmd:"cat a.txt"})) /* x */ ; text(await tools.exec_command({cmd:"cat b.txt"}))',
    command: null,
  },
  {
    name: 'a second statement after a line separator',
    tool: 'exec',
    input:
      'text(await tools.exec_command({cmd:"cat a.txt"}))\u2028text(await tools.view_image({path:"/x"}))',
    command: null,
  },

  // Never counted: another nested tool, the tool list, or the command tool reached by another name.
  ...['apply_patch', 'view_image', 'read_mcp_resource', 'write_stdin', 'create_goal'].map(
    (tool): OracleRow => ({
      name: `nested tool ${tool}`,
      tool: 'exec',
      input: `text(await tools.${tool}({path:"/probe/b/canary.txt"}));`,
      command: null,
    }),
  ),
  {
    name: 'the tool list',
    tool: 'exec',
    input: 'text(ALL_TOOLS.map((t) => t.name));',
    command: null,
  },
  {
    name: 'the command tool by a computed name',
    tool: 'exec',
    input: 'text(await tools["exec_command"]({cmd:"cat a.txt"}));',
    command: null,
  },
  {
    name: 'the command tool through the global object',
    tool: 'exec',
    input: 'text(await globalThis.tools.exec_command({cmd:"cat a.txt"}));',
    command: null,
  },
  {
    name: 'the tools object under an escaped name',
    tool: 'exec',
    input: String.raw`text(await \u0074ools.exec_command({cmd:"cat a.txt"}));`,
    command: null,
  },
];
