// `temrax keys`: a value comes only from a person at a terminal, goes only to its vendor and into
// the key file, and stands nowhere else. The vendor is a stand-in and every value is invented.
import assert from 'node:assert/strict';
import fs, {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseEnv } from 'node:util';
import { run } from '../src/cli.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { example, verifyOnly } from './support/agents-world.ts';
import { MAIN, observed, PATTERN } from './support/observed.ts';
import { makeHost, makeWorld } from './support/world.ts';

// Joined here, so that no check takes the invented value for a real one.
const KEY_VALUE = ['walrus', 'Kq7', 'pudding', 'Zv3', 'lantern', 'tail9'].join('-');
const ANOTHER = 'Otter5Wb.kettle_Hx8';

const OPENAI = 'TEMRAX_OPENAI_API_KEY';
const ANTHROPIC = 'TEMRAX_ANTHROPIC_API_KEY';
const GOOGLE = 'TEMRAX_GOOGLE_API_KEY';

/** The manual's project, paid by API key. */
function paidByKey(names: readonly object[] = [{ provider: 'openai', name: OPENAI }]) {
  const file = example();
  file.router.route = 'api-first';
  file.credentials = { names };
  return file;
}

/** The same with one name for the vendor, and one that its models name for themselves. */
function ofModel(credentialName: string) {
  const file = paidByKey([{ provider: 'openai', name: 'TEMRAX_PROJECT_KEY' }]);
  const models = file.models.map((model: { provider: string }) =>
    model.provider === 'openai' ? { ...model, credentialName } : model,
  );
  return { ...file, models };
}

/** Each part of a value that would tell something about it, also as other text forms carry it. */
function tracesOf(value: string): readonly string[] {
  const bytes = Buffer.from(value);
  const windows = Array.from({ length: value.length - 7 }, (_, at) => value.slice(at, at + 8));
  // Base64 differs with the place of the value in its text. The ends carry signs beside it.
  const coded = [0, 1, 2].map((at) => bytes.subarray(at).toString('base64').slice(0, -4));
  return [
    ...windows,
    ...coded,
    bytes.toString('hex'),
    Buffer.from(value, 'utf16le').toString('latin1'),
  ];
}
const isIn = (text: string, value: string) => tracesOf(value).some((trace) => text.includes(trace));

/** The files below a folder that hold a trace of the value, but for the ones named. */
const holding = (root: string, value: string, ...allowed: string[]) =>
  readdirSync(root, { recursive: true, encoding: 'utf8' })
    .map((name) => join(root, name))
    .filter((path) => !allowed.includes(path) && statSync(path).isFile())
    .filter((path) => isIn(path + readFileSync(path, 'latin1'), value));

test('the search for a value finds it in every form', () => {
  const bytes = Buffer.from(KEY_VALUE);
  for (const text of [
    KEY_VALUE,
    `wrong key: ${KEY_VALUE.slice(0, 9)}***`,
    encodeURIComponent(KEY_VALUE),
    JSON.stringify({ a: [KEY_VALUE] }),
    ...['', 'x', 'xy'].map((before) => Buffer.from(before + KEY_VALUE).toString('base64')),
    bytes.toString('hex'),
    Buffer.from(KEY_VALUE, 'utf16le').toString('latin1'),
  ])
    assert.ok(isIn(text, KEY_VALUE), text);
  assert.ok(!isIn(ANOTHER, KEY_VALUE));
});

const LIST = '{"data":[],"has_more":false,"models":[]}';

/** A person at a terminal in a project, and a vendor that answers with `status`. */
function desk(t: TestContext, file: unknown = verifyOnly) {
  const world = makeHost(t, null);
  const project = join(world.root, 'project');
  mkdirSync(join(project, '.git'), { recursive: true });
  const configure = (value: unknown) =>
    writeFileSync(
      join(project, 'temrax.config.json'),
      typeof value === 'string' ? value : JSON.stringify(value),
    );
  if (file !== null) configure(file);
  const keyFile = join(world.home, '.temrax', 'keys.env');
  const asked: string[] = [];
  const sent: { url: string; headers: string }[] = [];
  const seen = {
    typed: KEY_VALUE as string | null,
    status: 200,
    /** What the vendor writes. A refused key often comes back in part. */
    answer: LIST,
    environment: {} as Record<string, string>,
    changes: {} as Partial<Host>,
    /** Happens while the question stands there, and while the vendor is asked. */
    meanwhile: async (_at: 'question' | 'vendor') => {},
  };
  /** Runs the command. A value may stand in the key file and in one header, and nowhere else. */
  const keys = async (...argv: string[]) => {
    const host: Host = {
      ...world.host,
      environment: { ...world.host.environment, ...seen.environment },
      terminal: () => ({
        show: (text) => void asked.push(text),
        ask: async () => assert.fail('a visible question'),
        askHidden: async (question) => {
          asked.push(question);
          await seen.meanwhile('question');
          return seen.typed;
        },
      }),
      transport: async (url, init) => {
        const headers = [...new Headers(init.headers)].map((pair) => pair.join(': '));
        const secret = headers.filter((line) => line.includes(seen.typed!));
        assert.equal(secret.length, 1);
        assert.ok(!isIn(url + headers.filter((line) => line !== secret[0]).join(), seen.typed!));
        sent.push({ url, headers: headers.join('\n') });
        await seen.meanwhile('vendor');
        if (seen.status === 0) throw new TypeError(`no answer for ${seen.typed}`);
        return new Response(seen.answer, { status: seen.status });
      },
      ...seen.changes,
    };
    const exit = await run(['keys', ...argv, '--repository', project], host);
    const text = world.lines.at(-1)!;
    for (const value of [KEY_VALUE, ANOTHER]) {
      assert.deepEqual(holding(world.root, value, keyFile), []);
      for (const place of [...world.lines, ...asked, ...Object.values(world.output)])
        assert.ok(!isIn(place, value), place);
    }
    return { exit, text, refusal: exit === EXIT.refused ? JSON.parse(text).refusal : null };
  };
  const stored = () => (existsSync(keyFile) ? readFileSync(keyFile, 'utf8') : null);
  return { ...world, project, configure, keyFile, asked, sent, seen, keys, stored };
}

test('each vendor is connected by one hidden answer, and the list names it without its value', async (t) => {
  const d = desk(t, paidByKey());
  const list = async () => JSON.parse((await d.keys('--json')).text).keys as object[];
  const row = (vendor: string, name: string, source: string, agents: string[] = []) => ({
    vendor,
    name,
    source,
    agents,
  });
  const empty = [
    row('anthropic', ANTHROPIC, 'not_set'),
    row('google', GOOGLE, 'not_set'),
    row('openai', OPENAI, 'not_set', ['review']),
  ];
  assert.deepEqual(await list(), empty);
  for (const [vendor, name, address] of [
    ['openai', OPENAI, 'https://api.openai.com/'],
    ['anthropic', ANTHROPIC, 'https://api.anthropic.com/'],
    ['google', GOOGLE, 'https://generativelanguage.googleapis.com/'],
  ] as const) {
    const { exit, text } = await d.keys('set', vendor);
    assert.equal(exit, EXIT.passed);
    assert.match(text, new RegExp(`^Connected: .*\\n${name} is in ~/\\.temrax/keys\\.env`, 'u'));
    assert.ok(d.sent.at(-1)!.url.startsWith(address));
  }
  assert.equal(d.sent.length, 3);
  assert.equal(d.stored(), [OPENAI, ANTHROPIC, GOOGLE].map((n) => `${n}=${KEY_VALUE}\n`).join(''));
  assert.deepEqual(
    await list(),
    empty.map((entry) => ({ ...entry, source: 'key_file' })),
  );
  // The variable of the shell comes first.
  d.seen.environment = { [OPENAI]: ANOTHER };
  const { text } = await d.keys();
  assert.match(text, /OpenAI +TEMRAX_OPENAI_API_KEY +set in your shell +used by review/u);
  assert.match(
    text,
    /Google +TEMRAX_GOOGLE_API_KEY +set in ~\/\.temrax\/keys\.env +used by no agent/u,
  );
  assert.match(
    (await d.keys('set', 'openai')).text,
    /TEMRAX_OPENAI_API_KEY of your shell comes first/u,
  );
});

test('nothing that is said depends on the value', async (t) => {
  const texts = [KEY_VALUE, ANOTHER].map(async (value) => {
    const d = desk(t, paidByKey());
    d.seen.typed = value;
    const said = [];
    for (const status of [401, 500, 200]) {
      d.seen.status = status;
      d.seen.answer =
        status === 200 ? LIST : `wrong key: ${value.slice(0, 4)}***${value.slice(-4)}`;
      said.push((await d.keys('set', 'openai')).text);
    }
    said.push((await d.keys()).text, (await d.keys('--json')).text, ...d.asked);
    return said;
  });
  assert.deepEqual(await texts[0], await texts[1]);
});

test('the list says where a job would take the key from', async (t) => {
  const d = desk(t, paidByKey());
  for (const [shell, file, source] of [
    [undefined, null, 'not_set'],
    [undefined, '', 'not_set'],
    [undefined, '"  "', 'not_set'],
    [undefined, ANOTHER, 'key_file'],
    ['', ANOTHER, 'key_file'],
    [KEY_VALUE, ANOTHER, 'environment'],
    [KEY_VALUE, null, 'environment'],
    // A job stops with a variable of blanks, whatever the file holds.
    ['  ', ANOTHER, 'not_set'],
  ] as const) {
    d.seen.environment = {
      ...(shell === undefined ? {} : { [OPENAI]: shell }),
      // No other variable counts.
      OPENAI_API_KEY: KEY_VALUE,
    };
    writeFileSync(d.keyFile, file === null ? 'TEMRAX_OTHER=x\n' : `${OPENAI}=${file}\n`);
    const { text } = await d.keys('--json');
    assert.equal(JSON.parse(text).keys[2].source, source, JSON.stringify([shell, file]));
    assert.doesNotMatch(text, /TEMRAX_OTHER/u);
  }
});

test('a stored key reaches no record, report or page of the project', async (t) => {
  const world = makeWorld(t);
  const project = observed(world, { schemaVersion: 2 });
  const host: Host = {
    ...world.host,
    terminal: () => ({
      show: () => {},
      ask: async () => null,
      askHidden: async () => KEY_VALUE,
    }),
  };
  const at = ['--repository', project.repository];
  const store = [...at, '--root', project.store, '--main', MAIN, '--delivery-pattern', PATTERN];
  for (const argv of [
    ['keys', 'set', 'openai', '--no-check', ...at],
    ['keys', ...at],
    ['agents', '--all', ...at],
    ['observe', ...store],
    ['ui', '--no-open', ...store],
  ])
    assert.ok((await run(argv, host)) < EXIT.refused, `${argv[0]}: ${world.lines.at(-1)}`);
  const keyFile = join(world.home, '.temrax', 'keys.env');
  assert.ok(isIn(readFileSync(keyFile, 'utf8'), KEY_VALUE));
  assert.deepEqual(holding(world.root, KEY_VALUE, keyFile), []);
  for (const text of [...world.lines, ...Object.values(world.output)])
    assert.ok(!isIn(text, KEY_VALUE), text);
});

test('only a person at a terminal can give a key, and nothing else is asked, sent or stored', async (t) => {
  const d = desk(t);
  const untouched = () => assert.deepEqual([d.asked, d.sent, d.stored()], [[], [], null]);
  for (const [changes, environment] of [
    [{ terminal: () => null }, {}],
    [{ terminal: undefined }, {}],
    [{}, { CI: 'true' }],
    [{}, { GITHUB_ACTIONS: 'true' }],
    // An agent can have a terminal too.
    [{}, { CLAUDE_CODE_SESSION_ID: '00000000' }],
    [{}, { CODEX_THREAD_ID: '00000000' }],
    [{}, { ANTIGRAVITY_CONVERSATION_ID: '00000000' }],
    // A worker of Temrax, whose client leaves no name of its own.
    [{}, { ROUTED_BY_TEMRAX: '1' }],
  ] as const) {
    d.seen.changes = changes as Partial<Host>;
    d.seen.environment = { ...environment, [OPENAI]: KEY_VALUE, OPENAI_API_KEY: KEY_VALUE };
    const { refusal, text } = await d.keys('set', 'openai');
    assert.equal(refusal, 'terminal_required');
    assert.match(text, /A person has to type this key: run temrax keys set openai in a terminal/u);
    untouched();
  }
  d.seen.changes = {};
  d.seen.environment = {};
  // The key in any place of the command line.
  for (const argv of [
    ['set', KEY_VALUE],
    ['set', 'openai', KEY_VALUE],
    ['set', 'openai', '--no-check', KEY_VALUE],
    ['set', 'openai', `--key=${KEY_VALUE}`],
    ['set', 'openai', '--key', KEY_VALUE],
    ['set', 'openai', `--${KEY_VALUE}`],
    ['set'],
    ['remove', KEY_VALUE],
    ['remove', 'openai', KEY_VALUE],
    ['remove', 'openai', '--no-check'],
    [KEY_VALUE],
    [`--${KEY_VALUE}`],
    ['set', 'openai', '--walruspuddinglantern'],
    ['set', '__proto__'],
    ['remove', 'some'],
    ['remove', 'openai', 'google'],
    ['--json', KEY_VALUE],
  ]) {
    const { exit, text } = await d.keys(...argv);
    assert.equal(exit, EXIT.refused, argv.join(' '));
    assert.doesNotMatch(text, /walrus|proto|some/u);
    if (argv.length > 1 || argv[0] !== 'set')
      assert.match(text, /withdraw that key at its vendor/u, argv.join(' '));
    untouched();
  }
  // A wish for help or the place of the project does not change that.
  const fails = async () => assert.fail('a question');
  const host: Host = {
    ...d.host,
    terminal: () => ({ show: () => {}, ask: fails, askHidden: fails }),
  };
  for (const argv of [
    ['set', 'openai', KEY_VALUE, '--help'],
    [KEY_VALUE, '--help'],
    ['set', 'openai', '--repository', KEY_VALUE],
    ['set', 'openai', '--repository', join(d.root, 'nowhere')],
    ['--repository', KEY_VALUE],
  ]) {
    assert.equal(await run(['keys', ...argv], host), EXIT.refused, argv.join(' '));
    assert.match(d.lines.at(-1)!, /withdraw that key at its vendor/u, argv.join(' '));
    assert.ok(!isIn(d.lines.at(-1)!, KEY_VALUE));
    untouched();
  }
});

test('what is no key is neither sent nor stored', async (t) => {
  const d = desk(t);
  for (const [typed, code] of [
    [null, 'cancelled'],
    ['', 'key_missing'],
    [`${KEY_VALUE} ${KEY_VALUE}`, 'key_unreadable'],
    [`${KEY_VALUE}\n${KEY_VALUE}`, 'key_unreadable'],
    [`${KEY_VALUE}\u200b`, 'key_unreadable'],
    // Characters that steer a terminal, inside and at the end.
    ...['\u0000', '\u0007', '\u001b', '\t', '\u007f', '\u0085'].flatMap((sign) =>
      [`walrus${sign}${KEY_VALUE}`, `${KEY_VALUE}${sign}`].map(
        (text) => [text, 'key_unreadable'] as const,
      ),
    ),
    [`"${KEY_VALUE}"`, 'key_unreadable'],
    [`${KEY_VALUE}#x`, 'key_unreadable'],
    [`${OPENAI}=${KEY_VALUE}`, 'key_unreadable'],
    [`openai_api_key=${KEY_VALUE}`, 'key_unreadable'],
    [`Authorization:${KEY_VALUE}`, 'key_unreadable'],
    [`${KEY_VALUE}\\n`, 'key_unreadable'],
    ['x'.repeat(5000), 'key_unreadable'],
  ] as const) {
    d.seen.typed = typed;
    assert.equal((await d.keys('set', 'openai')).refusal, code);
  }
  assert.deepEqual([d.sent, d.stored()], [[], null]);
  // Every sign that is taken comes back unchanged.
  for (const typed of ['09-._~+/:x==', 'ABCDEF==']) {
    d.seen.typed = typed;
    assert.equal((await d.keys('set', 'openai')).exit, EXIT.passed);
    assert.equal(parseEnv(d.stored()!)[OPENAI], typed);
  }
});

test('a refusal and a failure say the same about every answer', async (t) => {
  const d = desk(t);
  const says = async (typed: string) => {
    d.seen.typed = typed;
    const { exit, text } = await d.keys('set', 'openai');
    assert.notEqual(exit, EXIT.passed);
    return text;
  };
  const same = async (form: (value: string) => string) =>
    assert.equal(await says(form(KEY_VALUE)), await says(form(ANOTHER)));
  await same((value) => `${value} ${value}`);
  await same((value) => `${value}\n${value}`);
  await same((value) => `NAME=${value}`);
  // The vendor accepts the key, and then the file cannot be written.
  const { mock } = t.mock.method(fs, 'renameSync', () => {
    throw new Error(`no room for ${d.seen.typed}`);
  });
  syncBuiltinESMExports();
  await same((value) => value);
  mock.restore();
  syncBuiltinESMExports();
  assert.match(d.lines.at(-1)!, /key_file_unwritable/u);
  // What nobody foresaw is named by its class alone.
  d.seen.meanwhile = async () => {
    throw new TypeError(`broken by ${d.seen.typed}`);
  };
  await same((value) => value);
  assert.deepEqual(JSON.parse(d.lines.at(-1)!), {
    command: 'keys',
    exit: EXIT.failed,
    failure: 'TypeError',
  });
  assert.equal(d.stored(), null);
});

test('a key the vendor refuses is not stored; one it could not judge is, and says so', async (t) => {
  const d = desk(t);
  const before = `# mine\n${OPENAI}=former-invented-value\n`;
  const start = () => writeFileSync(d.keyFile, before);
  d.seen.answer = `wrong key: ${KEY_VALUE.slice(0, 9)}***`;
  // Nothing is stored before the vendor has answered.
  d.seen.meanwhile = async () => assert.equal(d.stored(), before);
  for (const status of [400, 401, 403]) {
    start();
    d.seen.status = status;
    const { exit, text } = await d.keys('set', 'openai');
    assert.equal(exit, EXIT.domainBlocked);
    assert.match(text, /^Not connected: OpenAI refuses this key .* No key was stored\.\n/u);
    assert.equal(d.stored(), before);
  }
  const after = `# mine\n${OPENAI}=${KEY_VALUE}\n`;
  for (const [status, says] of [
    [0, /^Not confirmed: api\.openai\.com did not answer\. The key was stored/u],
    [429, /^Not confirmed: api\.openai\.com gave no clear answer \(429\)\./u],
    [503, /^Not confirmed/u],
    // A page that is no list.
    [200, /^Not confirmed/u],
  ] as const) {
    start();
    d.seen.status = status;
    const { exit, text } = await d.keys('set', 'openai');
    assert.equal(exit, EXIT.passed);
    assert.match(text, says);
    assert.equal(d.stored(), after);
  }
  start();
  const calls = d.sent.length;
  const { exit, text } = await d.keys('set', 'openai', '--no-check');
  assert.equal(exit, EXIT.passed);
  assert.match(text, /^OpenAI was not asked about this key\./u);
  assert.deepEqual([d.stored(), d.sent.length], [after, calls]);
});

test('the name is the one of the project, and never that of another vendor', async (t) => {
  const openai = (name: string) => ({ provider: 'openai', name });
  const own = 'TEMRAX_TOY_KEY';
  for (const [what, file, name] of [
    ['no file', null, OPENAI],
    ['no name in the file', verifyOnly, OPENAI],
    ['the name of the vendor', paidByKey([openai(own)]), own],
    ['a name for another vendor', paidByKey([{ provider: 'google', name: own }]), OPENAI],
  ] as const) {
    const d = desk(t, file);
    assert.equal((await d.keys('set', 'openai')).exit, EXIT.passed, what);
    assert.equal(d.stored(), `${name}=${KEY_VALUE}\n`, what);
  }

  for (const [what, file, code] of [
    ['the usual name of another vendor', paidByKey([openai(ANTHROPIC)]), 'key_name_shared'],
    [
      'one name for two vendors',
      paidByKey([openai(own), { provider: 'google', name: own }]),
      'configuration_refused',
    ],
    [
      'the usual name of a vendor that has another one here',
      paidByKey([openai(ANTHROPIC), { provider: 'anthropic', name: own }]),
      'key_name_shared',
    ],
    ['a file that Temrax does not accept', '{', 'configuration_refused'],
    ['a name of another form', paidByKey([openai('OPENAI_API_KEY')]), 'configuration_refused'],
    // A vendor has one key name. A model can repeat it and name no other one.
    ['another name of one model', ofModel('TEMRAX_SECOND_KEY'), 'configuration_refused'],
    ['the usual name of another vendor for one model', ofModel(GOOGLE), 'configuration_refused'],
  ] as const) {
    const d = desk(t, file);
    const before = `${ANTHROPIC}=former\n${own}=former\n`;
    writeFileSync(d.keyFile, before);
    for (const action of ['set', 'remove'])
      assert.equal((await d.keys(action, 'openai')).refusal, code, what);
    // The list would show the key of one vendor as that of another.
    assert.equal((await d.keys()).refusal, code, what);
    assert.deepEqual([d.asked, d.sent, d.stored()], [[], [], before], what);
  }

  // A file that is there and cannot be read may name another key.
  const d = desk(t, null);
  mkdirSync(join(d.project, 'temrax.config.json'));
  for (const argv of [['set', 'openai'], ['remove', 'openai'], []])
    assert.equal((await d.keys(...argv)).refusal, 'configuration_refused');
  assert.deepEqual([d.asked, d.stored()], [[], null]);
});

test('a model that repeats the key name of its vendor is counted among those that use it', async (t) => {
  const d = desk(t, ofModel('TEMRAX_PROJECT_KEY'));
  const { exit, text } = await d.keys();
  assert.equal(exit, EXIT.passed, text);
  assert.match(text, /OpenAI +TEMRAX_PROJECT_KEY +not set +used by review/u);
});

test('outside a project the usual names count and no agent is named', async (t) => {
  const d = desk(t);
  const answer = async (...argv: string[]) => {
    // Without the option the current folder counts. The test itself runs in a project.
    const previous = process.cwd();
    process.chdir(d.home);
    t.after(() => process.chdir(previous));
    try {
      return [await run(['keys', ...argv], d.host), d.lines.at(-1)!] as const;
    } finally {
      process.chdir(previous);
    }
  };
  const [exit, text] = await answer();
  assert.equal(exit, EXIT.passed);
  assert.match(text, /^Anthropic +TEMRAX_ANTHROPIC_API_KEY +not set\n/u);
  assert.equal(JSON.parse((await answer('--json'))[1]).keys[0].agents, null);
  assert.match((await answer('set', '--help'))[1], /^temrax keys \[--json\]/u);
});

test('remove takes out one key and leaves the others as they are', async (t) => {
  const d = desk(t);
  const others = `# mine\r\n${ANTHROPIC}='former value'\r\nTEMRAX_TOY_KEY=x`;
  writeFileSync(d.keyFile, `${OPENAI}=former\r\n${others}`);
  const removed = await d.keys('remove', 'openai');
  assert.equal(removed.exit, EXIT.passed);
  assert.match(removed.text, /^TEMRAX_OPENAI_API_KEY is no longer in .* withdraw it at OpenAI\.$/u);
  assert.equal(d.stored(), others);
  const { mtimeMs } = statSync(d.keyFile);
  d.seen.environment = { [OPENAI]: ANOTHER };
  assert.match(
    (await d.keys('remove', 'openai')).text,
    /holds no TEMRAX_OPENAI_API_KEY\.\nThe variable TEMRAX_OPENAI_API_KEY of your shell comes first/u,
  );
  assert.equal(statSync(d.keyFile).mtimeMs, mtimeMs);
  assert.deepEqual([d.asked, d.sent], [[], []]);
});

test('a key file that a job would refuse is named before anybody types a key', async (t) => {
  const d = desk(t);
  writeFileSync(d.keyFile, 'OPENAI_API_KEY=former\n');
  for (const argv of [['set', 'openai'], ['remove', 'openai'], []]) {
    const { refusal, text } = await d.keys(...argv);
    assert.equal(refusal, 'key_file_refused');
    assert.doesNotMatch(text, /former|OPENAI_API_KEY/u);
  }
  assert.deepEqual([d.asked, d.stored()], [[], 'OPENAI_API_KEY=former\n']);
  // A job reads these, but another value would change, or a part of the old one would stay.
  for (const text of [
    `TEMRAX_OTHER="former\n${OPENAI}=former\nTEMRAX_THIRD="x"\n`,
    `${OPENAI}="former\nformer rest"\n`,
  ]) {
    writeFileSync(d.keyFile, text);
    const { refusal, text: says } = await d.keys('set', 'openai');
    assert.equal(refusal, 'key_file_refused');
    assert.doesNotMatch(says, /former/u);
    assert.deepEqual([d.asked, d.stored()], [[], text]);
  }
});

test('what other calls store while one waits for its person or its vendor stays', async (t) => {
  const d = desk(t);
  writeFileSync(d.keyFile, 'TEMRAX_GONE=x\n');
  d.seen.meanwhile = async (at) => {
    if (at === 'question') writeFileSync(d.keyFile, 'TEMRAX_ONE=x\n');
    else appendFileSync(d.keyFile, 'TEMRAX_TWO=x\n');
  };
  assert.equal((await d.keys('set', 'openai')).exit, EXIT.passed);
  assert.equal(d.stored(), `TEMRAX_ONE=x\nTEMRAX_TWO=x\n${OPENAI}=${KEY_VALUE}\n`);

  // All three vendors answer at the same moment.
  const three = desk(t);
  let release = () => {};
  const all = new Promise<void>((resolve) => (release = resolve));
  let waiting = 0;
  three.seen.meanwhile = async (at) => {
    if (at === 'vendor' && (waiting += 1) === 3) release();
    if (at === 'vendor') await all;
  };
  const vendors = ['anthropic', 'google', 'openai'];
  const answers = await Promise.all(vendors.map((vendor) => three.keys('set', vendor)));
  assert.deepEqual(
    answers.map(({ exit }) => exit),
    [0, 0, 0],
  );
  assert.deepEqual(Object.keys(parseEnv(three.stored()!)).sort(), [ANTHROPIC, GOOGLE, OPENAI]);
});
