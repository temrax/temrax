import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { ConfigRefusal, resolveConfig } from '@temrax/core/config';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';

const command = { name: 'tests', tool: 'node', format: 'exit-code', reports: 'stdout' };
const stack = (changes: object) =>
  JSON.stringify({
    schemaVersion: 11,
    evidence: { stack: { adapter: 'command', commands: [{ ...command, ...changes }] } },
  });
const root = 'evidence.stack.commands[0].';
const paths = ['package.json', 'src/', 'test/'];
const valid = stack({ paths });
const mode = (mode: string) => JSON.stringify({ schemaVersion: 11, operation: { mode } });
const cases: [string, string, string, string, RegExp][] = [
  [
    'unsorted paths',
    stack({ paths: ['src/', 'test/', 'package.json'] }),
    valid,
    root + 'paths',
    /sorted and without repeats.*3, 1, 2/u,
  ],
  [
    'repeated paths',
    stack({ paths: [...paths, 'test/'] }),
    valid,
    root + 'paths',
    /sorted and without repeats.*1, 2, 3/u,
  ],
  ['unknown key', stack({ pathz: paths }), valid, root + 'pathz', /unknown.*paths/u],
  ['swapped letters', stack({ pahts: paths }), valid, root + 'pahts', /unknown.*paths/u],
  ['empty paths', stack({ paths: [] }), valid, root + 'paths', /must not be empty/u],
  [
    'misspelled required key',
    valid.replace('"tool"', '"tol"'),
    valid,
    root + 'tol',
    /unknown.*tool/u,
  ],
  [
    'wrong type',
    stack({ args: 'private-text' }),
    stack({ args: ['private-text'] }),
    root + 'args',
    /array.*string of length 12/u,
  ],
  ['missing key', valid.replace('"tool":"node",', ''), valid, root + 'tool', /required/u],
  [
    'outside the enum',
    mode('private-text'),
    mode('single-user'),
    'operation.mode',
    /single-user, team.*length 12/u,
  ],
  [
    'broken JSON',
    '{\r\n  "schemaVersion": 11,\r\n}',
    '{\r\n  "schemaVersion": 11\r\n}',
    'line 3, column 1',
    /Invalid JSON/u,
  ],
  [
    'unexpected end',
    '{"schemaVersion": [',
    '{"schemaVersion":11}',
    'line 1, column 20',
    /Invalid JSON/u,
  ],
  [
    'unquoted text',
    '{\n "schemaVersion": private-text}',
    '{\n "schemaVersion": 11}',
    'line 2, column 19',
    /Invalid JSON/u,
  ],
  [
    'unquoted astral character before a trailing comma',
    '{"schemaVersion": 😀,}',
    '{"schemaVersion": 11}',
    'line 1, column 19',
    /Invalid JSON/u,
  ],
  [
    'escaped duplicate',
    valid.replace('"tool":', '"to\\u006fl":"private-text","tool":'),
    valid,
    root + 'tool',
    /duplicate key/u,
  ],
  ['wrong array item', stack({ paths: [false] }), valid, root + 'paths[0]', /string.*boolean/u],
  [
    'repeated check',
    '{"schemaVersion":11,"evidence":{"stack":{"checks":["lint","lint"]}}}',
    '{"schemaVersion":11,"evidence":{"stack":{"checks":["lint"]}}}',
    'evidence.stack.checks',
    /no repeats/u,
  ],
  [
    'duplicate in a later command',
    stack({}).replace(']}', ',{"name":"a","name":"b"}]}'),
    stack({}),
    'evidence.stack.commands[1].name',
    /duplicate key/u,
  ],
  [
    'wrong report item',
    stack({ reports: [{ files: 'report.xml', modules: false }] }),
    stack({ reports: [{ files: 'report.xml' }] }),
    root + 'reports[0].modules',
    /array.*boolean/u,
  ],
  ['missing version', '{}', '{"schemaVersion":11}', 'schemaVersion', /required/u],
  [
    'review paths',
    '{"schemaVersion":11,"review":{"required":[{"role":"review","paths":["b","a"]}]}}',
    '{"schemaVersion":11,"review":{"required":[{"role":"review","paths":["a","b"]}]}}',
    'review.required[0].paths',
    /sorted/u,
  ],
];

// These refusals precede discovery, the supervisor and any writes.
function localHost(home: string, write: Host['write']): Host {
  const unexpected = (): never => assert.fail('unexpected external call');
  return {
    platform: process.platform,
    node: process.execPath,
    home,
    environment: {},
    programFolders: [],
    write,
    output: () => {},
    execution: unexpected,
    transport: unexpected,
    wslExecution: unexpected,
    wslShell: unexpected,
  };
}

for (const [name, project, corrected, place, rule] of cases) {
  test(name + ' in init and doctor, with a valid correction', async (t) => {
    assert.doesNotThrow(() => resolveConfig({ project: corrected }));
    const directory = mkdtempSync(join(tmpdir(), 'temrax-config-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const file = join(directory, 'temrax.config.json');
    writeFileSync(file, project);
    const lines: string[] = [];
    const host = localHost(directory, (line) => lines.push(line));
    const code = place.startsWith('line ') ? 'invalid_json' : 'invalid_document';
    for (const [command, option, refusal] of [
      ['init', '--repository', 'init_conflict'],
      ['doctor', '--config-dir', 'config_refused'],
    ] as const) {
      assert.equal(await run([command, option, directory], host), EXIT.refused);
      const line = lines.at(-1)!;
      const answer = JSON.parse(line);
      assert.deepEqual(
        [answer.command, answer.exit, answer.refusal, answer.place],
        [command, 3, refusal, place],
      );
      assert.ok(answer.message.includes(code));
      assert.ok(answer.message.includes(place));
      assert.match(answer.message, rule);
      if (command === 'init' && code === 'invalid_document')
        assert.match(
          answer.message,
          /Correct the configuration \(invalid_document\) and retry\. Check for duplicate JSON keys\. .+/u,
        );
      else assert.doesNotMatch(line, /Check for duplicate JSON keys/u);
      assert.doesNotMatch(line, /private-text|package\.json|src\/|test\//u);
      assert.equal(readFileSync(file, 'utf8'), project);
    }
  });
}

test('only names and permitted values reach an explanation', () => {
  assert.throws(
    () => resolveConfig({ project: '{"schemaVersion":11,"teamCheck":"private-text"}' }),
    {
      code: 'team_check_unknown',
      issue: {
        place: 'teamCheck',
        message: 'teamCheck must be one of workflow-pr, workflow-queue (got string of length 12).',
      },
    },
  );
  for (const [project, place] of [
    [stack({ paths: ['z', 'private-text'] }), root + 'paths'],
    [
      stack({ reports: [{ files: 'report.xml', optional: 'private-text' }] }),
      root + 'reports[0].optional',
    ],
    [stack({ paths: 'private-text' }), root + 'paths'],
    [stack({ tool: { name: 'private-text' } }), root + 'tool'],
    [stack({ paths: ['src/'], tool: 'node', other: 'private-text' }), root + 'other'],
    [
      '{"schemaVersion":11,"execution":{"resources":[{"name":"db","provider":"private-text"}]}}',
      'execution.resources[0].provider',
    ],
  ] as const) {
    assert.throws(
      () => resolveConfig({ project }),
      (error) => {
        assert.ok(error instanceof ConfigRefusal);
        assert.equal(error.issue?.place, place);
        assert.doesNotMatch(error.message + JSON.stringify(error), /private-text/u);
        return true;
      },
    );
  }
});

test('duplicate keys that are not plain or look like secrets are masked', () => {
  for (const key of ['private.text', 'sk-' + 'x'.repeat(16)]) {
    const project = `{"schemaVersion":11,"${key}":1,"${key}":2}`;
    const place = `[key of length ${key.length}]`;
    assert.throws(() => resolveConfig({ project }), {
      code: 'invalid_document',
      issue: { place, message: place + ' is a duplicate key.' },
      message: 'invalid_document: ' + place + ' is a duplicate key.',
    });
  }
});

async function initRefusal(t: TestContext, project: string) {
  const directory = mkdtempSync(join(tmpdir(), 'temrax-config-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'temrax.config.json'), project);
  const lines: string[] = [];
  assert.equal(
    await run(
      ['init', '--repository', directory],
      localHost(directory, (line) => lines.push(line)),
    ),
    EXIT.refused,
  );
  return JSON.parse(lines[0]!);
}

test('a fault locating a syntax error keeps the refusal and the old sentence', async (t) => {
  const project = '{"schemaVersion": private-text}';
  const matchAll = String.prototype.matchAll;
  let faults = 0;
  t.mock.method(String.prototype, 'matchAll', function (this: string, pattern: RegExp) {
    if (this !== project) return matchAll.call(this, pattern);
    faults++;
    throw new RangeError('cannot locate token');
  });
  assert.throws(() => resolveConfig({ project }), {
    name: 'ConfigRefusal',
    code: 'invalid_json',
    layer: 'project',
    message: 'invalid_json',
  });
  assert.deepEqual(await initRefusal(t, project), {
    command: 'init',
    exit: 3,
    refusal: 'init_conflict',
    message:
      'cannot install without changing existing content in temrax.config.json: Correct the configuration (invalid_json) and retry.',
  });
  assert.equal(faults, 2);
});

for (const [name, project] of [
  [
    'a refusal with no matching explanation',
    '{"schemaVersion":11,"execution":{"slots":{"lanes":2,"load":1}}}',
  ],
  [
    'an ambiguous oneOf',
    '{"schemaVersion":11,"execution":{"resources":[{"name":"db","port":false}]}}',
  ],
] as const) {
  test(name + ' keeps the old sentence', async (t) => {
    assert.deepEqual(await initRefusal(t, project), {
      command: 'init',
      exit: 3,
      refusal: 'init_conflict',
      message:
        'cannot install without changing existing content in temrax.config.json: Correct the configuration (invalid_document) and retry. Check for duplicate JSON keys.',
    });
  });
}
