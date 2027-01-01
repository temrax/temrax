// The key file: only the lines of one name change, it belongs to its user alone, and it is replaced
// in one step. Every value is invented.
import assert from 'node:assert/strict';
import childProcess, { execFile, execFileSync } from 'node:child_process';
import fs, {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { parseEnv, promisify } from 'node:util';
import { changeKeyFile, checkKeyFile, readKeyFile, withKey } from '../src/key-file.ts';
import { CliRefusal } from '../src/outcome.ts';
import { KEY_VALUE, makeHost } from './support/world.ts';

const NAME = 'TEMRAX_OPENAI_API_KEY';
const refusal = (code: string) => (error: unknown) => {
  assert.ok(error instanceof CliRefusal, String(error));
  assert.equal(error.code, code);
  assert.ok(!error.message.includes(KEY_VALUE) && !error.message.includes('former'), error.message);
  return true;
};

test('only the lines of the name change, whatever stands around them', () => {
  const other = `TEMRAX_ANTHROPIC_API_KEY='a b # c'  # mine`;
  for (const [before, set, removed] of [
    ['', `${NAME}=new\n`, ''],
    [`${other}\n`, `${other}\n${NAME}=new\n`, `${other}\n`],
    // No line end at the end of the file.
    [other, `${other}\n${NAME}=new\n`, other],
    [
      `# a\r\n\r\n${other}\r\n`,
      `# a\r\n\r\n${other}\r\n${NAME}=new\r\n`,
      `# a\r\n\r\n${other}\r\n`,
    ],
    // In its place, in every spelling, and each former line of the name goes.
    [`${NAME}=former\n${other}\n`, `${NAME}=new\n${other}\n`, `${other}\n`],
    [`${other}\n${NAME}=former`, `${other}\n${NAME}=new\n`, `${other}\n`],
    [
      `# a\n export ${NAME} = "former"\n${other}\n${NAME}=former2\n\n`,
      `# a\n${NAME}=new\n${other}\n\n`,
      `# a\n${other}\n\n`,
    ],
    [`\r${NAME}=former\r\n${other}\r\n`, `${NAME}=new\r\n${other}\r\n`, `${other}\r\n`],
    // Names that begin or end alike, and a comment.
    [
      `${NAME}_2=x\nTEMRAX_MY_${NAME}=y\n#${NAME}=z\n`,
      `${NAME}_2=x\nTEMRAX_MY_${NAME}=y\n#${NAME}=z\n${NAME}=new\n`,
      `${NAME}_2=x\nTEMRAX_MY_${NAME}=y\n#${NAME}=z\n`,
    ],
  ] as const) {
    assert.equal(withKey(before, NAME, 'new'), set);
    assert.equal(withKey(before, NAME, null), removed);
    assert.equal(parseEnv(set)[NAME], 'new');
  }
});

test('a file in which another value would change or an old one would stay is refused', () => {
  for (const text of [
    // The name inside the value of another one, and an old value of several lines.
    `TEMRAX_OTHER="a\n${NAME}=former\nb"\n`,
    `TEMRAX_OTHER="a\n${NAME}=former\nTEMRAX_THIRD=b"\n`,
    `${NAME}="former\nformer rest"\n`,
    `${NAME}="former\nformer rest"\n${NAME}=former\n`,
    `${NAME}="former\n\nformer rest"\n`,
    `${NAME}="former\n# former rest"\n${NAME}=former\n`,
  ])
    for (const value of ['new', null])
      assert.throws(() => withKey(text, NAME, value), refusal('key_file_refused'), text);
  // A quote without an end above would take the new line into its value.
  const open = `TEMRAX_OTHER="former\n${NAME}=former\nTEMRAX_THIRD="x"\n`;
  assert.throws(() => withKey(open, NAME, 'new'), refusal('key_file_refused'));
});

/** Who may do what with the file, as the system tells it. */
function rightsOf(file: string): string {
  if (process.platform !== 'win32') return (lstatSync(file).mode & 0o777).toString(8);
  const system = join(process.env.SystemRoot!, 'System32');
  const user = execFileSync(join(system, 'whoami.exe'), { encoding: 'utf8' }).trim();
  const list = execFileSync(join(system, 'icacls.exe'), [file], { encoding: 'utf8' })
    .replace(file, '')
    .split(/\r?\n/u)
    .filter((line) => /:\(/u.test(line))
    .map((line) => line.trim().toLowerCase());
  return list.join('|').replace(user.toLowerCase(), 'user');
}
const ALONE = process.platform === 'win32' ? 'user:(f)' : '600';

test('the file belongs to its user alone, also when it had other rights before', async (t) => {
  const { host, home } = makeHost(t);
  const folder = join(home, '.temrax');
  const file = join(folder, 'keys.env');
  // Bytes that are no UTF-8 stay too.
  const other = Buffer.from([...Buffer.from('TEMRAX_OTHER=x # '), 0xe4, 0xff, 0x0a]);
  writeFileSync(file, other);
  chmodSync(file, 0o644);
  assert.equal(await changeKeyFile(host, NAME, KEY_VALUE), true);
  assert.deepEqual(
    readFileSync(file),
    Buffer.concat([other, Buffer.from(`${NAME}=${KEY_VALUE}\n`)]),
  );
  assert.equal(rightsOf(file), ALONE);
  assert.deepEqual(
    readdirSync(folder).filter((name) => name.includes('keys')),
    ['keys.env'],
  );
  assert.equal(await changeKeyFile(host, NAME, null), true);
  assert.deepEqual(readFileSync(file), other);
  assert.equal(rightsOf(file), ALONE);
  // The folder is made when it is missing, and an empty file does not stay.
  rmSync(folder, { recursive: true });
  assert.equal(readKeyFile(host), '');
  assert.equal(await changeKeyFile(host, NAME, null), false);
  assert.equal(existsSync(folder), false);
  await changeKeyFile(host, NAME, 'x');
  assert.equal(rightsOf(file), ALONE);
  if (process.platform !== 'win32') assert.equal(lstatSync(folder).mode & 0o777, 0o700);
  await changeKeyFile(host, NAME, null);
  assert.deepEqual(readdirSync(folder), []);
});

/** Replaces a function of Node for one test, also for the modules that import it by name. */
function replaced(
  t: TestContext,
  module: object,
  name: string,
  stand: (...call: any[]) => unknown,
) {
  const mocked = t.mock.method(module as Record<string, any>, name, stand);
  syncBuiltinESMExports();
  const restore = () => {
    mocked.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(restore);
  return restore;
}

/** The tools of Windows, answered here. `each` sees every start with all that the program gets. */
const windowsTools =
  (each: (name: string, words: readonly string[], options: object) => void) =>
  (program: string, words: readonly string[], options: object) => {
    const name = basename(program.replaceAll('\\', '/'));
    each(name, words, options);
    return name === 'whoami.exe' ? '"toy\\user","S-1-5-21-1"\r\n' : '';
  };

test('the rights stand before the first byte of a key', async (t) => {
  const { host, home } = makeHost(t);
  const draft = join(home, '.temrax', '.keys.env.new');
  const seen: string[] = [];
  const write = fs.writeFileSync;
  replaced(t, fs, 'writeFileSync', (...call: Parameters<typeof write>) => {
    seen.push(`${rightsOf(draft)} ${lstatSync(draft).size}`);
    return write(...call);
  });
  await changeKeyFile(host, NAME, KEY_VALUE);
  assert.deepEqual(seen, [`${ALONE} 0`]);
});

test('no program that Temrax starts gets the key, and on Windows a held file is tried again', async (t) => {
  const { host, home, root } = makeHost(t);
  const file = join(home, '.temrax', 'keys.env');
  const started: string[] = [];
  const environment = { ...host.environment, SystemRoot: root, TEMRAX_OTHER: KEY_VALUE };
  const own = process.env[NAME];
  t.after(() => (own === undefined ? delete process.env[NAME] : (process.env[NAME] = own)));
  process.env[NAME] = KEY_VALUE;
  replaced(
    t,
    childProcess,
    'execFileSync',
    windowsTools((name, words, options) => {
      const { env } = options as { env?: object };
      assert.deepEqual(env, { SystemRoot: root }, name);
      assert.ok(!JSON.stringify([words, options]).includes(KEY_VALUE.slice(0, 8)));
      started.push(name);
    }),
  );
  let held = 2;
  const rename = fs.renameSync;
  replaced(t, fs, 'renameSync', (from: string, to: string) => {
    if ((held -= 1) >= 0) throw Object.assign(new Error('held'), { code: 'EPERM' });
    rename(from, to);
  });
  await changeKeyFile({ ...host, platform: 'win32', environment }, NAME, KEY_VALUE);
  assert.deepEqual(started, ['whoami.exe', 'icacls.exe']);
  assert.equal(held, -1);
  assert.equal(readFileSync(file, 'utf8'), `${NAME}=${KEY_VALUE}\n`);
});

test('a first call that fails takes nothing away that another one stored meanwhile', async (t) => {
  const { host, home } = makeHost(t);
  const folder = join(home, '.temrax');
  const file = join(folder, 'keys.env');
  rmSync(folder, { recursive: true });
  const mkdir = mkdirSync;
  let isStored = false;
  const failCreation = () => {
    // The competing writer publishes its own folder before this call can publish one.
    if (isStored) {
      mkdir(folder, { mode: 0o700 });
      writeFileSync(file, 'TEMRAX_OTHER=x\n');
    }
    throw new Error('folder creation failed');
  };
  if (host.platform === 'win32') {
    const run = execFileSync;
    replaced(t, childProcess, 'execFileSync', (tool: string, args: string[], options: object) => {
      if (basename(tool) === 'icacls.exe' && args[1] === '/reset') failCreation();
      return run(tool, args, options);
    });
  } else {
    replaced(t, fs, 'mkdirSync', failCreation);
  }
  const fails = () =>
    assert.rejects(changeKeyFile(host, NAME, KEY_VALUE), refusal('key_file_unwritable'));
  await fails();
  assert.equal(existsSync(folder), false);
  isStored = true;
  await fails();
  assert.deepEqual(
    [readdirSync(folder), readFileSync(file, 'utf8')],
    [['keys.env'], 'TEMRAX_OTHER=x\n'],
  );
});

test('a failed write leaves the old file and nothing beside it', async (t) => {
  const { host, home } = makeHost(t);
  const folder = join(home, '.temrax');
  const file = join(folder, 'keys.env');
  const fails = () =>
    assert.rejects(changeKeyFile(host, NAME, KEY_VALUE), refusal('key_file_unwritable'));
  if (process.platform === 'win32') {
    // The system cannot give the file or its folder rights of their own.
    const environment = { ...host.environment, SystemRoot: undefined };
    const blind = { ...host, environment };
    writeFileSync(file, 'TEMRAX_OTHER=x\n');
    await assert.rejects(changeKeyFile(blind, NAME, KEY_VALUE), refusal('key_file_unwritable'));
    assert.deepEqual(
      readdirSync(folder).filter((name) => name.includes('keys')),
      ['keys.env'],
    );
    assert.equal(readFileSync(file, 'utf8'), 'TEMRAX_OTHER=x\n');
    rmSync(folder, { recursive: true });
    await assert.rejects(changeKeyFile(blind, NAME, KEY_VALUE), refusal('key_file_unwritable'));
    assert.equal(existsSync(folder), false);
  } else if (process.getuid!() !== 0) {
    writeFileSync(file, 'TEMRAX_OTHER=x\n');
    chmodSync(folder, 0o500);
    await fails();
    assert.equal(readFileSync(file, 'utf8'), 'TEMRAX_OTHER=x\n');
    chmodSync(folder, 0o700);
    assert.equal(existsSync(join(folder, '.keys.env.new')), false);
  }
});

test('the file is replaced and not written into: an open copy keeps the old text', async (t) => {
  const { host, home, root } = makeHost(t);
  const file = join(home, '.temrax', 'keys.env');
  writeFileSync(file, 'TEMRAX_OTHER=x\n');
  const copy = join(root, 'copy.env');
  linkSync(file, copy);
  await changeKeyFile(host, NAME, KEY_VALUE);
  assert.equal(readFileSync(copy, 'utf8'), 'TEMRAX_OTHER=x\n');
});

test('what a stopped call left behind is removed, and one at work is waited for', async (t) => {
  const { host, home } = makeHost(t);
  const folder = join(home, '.temrax');
  const draft = join(folder, '.keys.env.new');
  const left = (ms: number) => {
    writeFileSync(draft, `${NAME}=former\n`);
    utimesSync(draft, new Date(Date.now() + ms), new Date(Date.now() + ms));
  };
  // Also by a call that has nothing to take out, and after the clock was set back.
  for (const ms of [-60_000, 3_600_000]) {
    left(ms);
    assert.equal(await changeKeyFile(host, NAME, null), false);
    assert.deepEqual([existsSync(draft), existsSync(join(folder, 'keys.env'))], [false, false]);
  }
  left(-60_000);
  await changeKeyFile(host, NAME, 'one');
  assert.equal(readFileSync(join(folder, 'keys.env'), 'utf8'), `${NAME}=one\n`);
  assert.equal(existsSync(draft), false);

  // Nobody waits for ever, and the turn of the other one stays.
  writeFileSync(draft, '');
  await assert.rejects(changeKeyFile(host, NAME, 'two', 200), refusal('key_file_unwritable'));
  assert.equal(existsSync(draft), true);

  writeFileSync(draft, '');
  const waits = changeKeyFile(host, NAME, 'two');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(readFileSync(join(folder, 'keys.env'), 'utf8'), `${NAME}=one\n`);
  // The other call ends with a key of its own.
  writeFileSync(join(folder, 'keys.env'), `${NAME}=one\nTEMRAX_OTHER=x\n`);
  rmSync(draft);
  await waits;
  assert.equal(readFileSync(join(folder, 'keys.env'), 'utf8'), `${NAME}=two\nTEMRAX_OTHER=x\n`);
});

test('of several calls at the same time none loses a key', async (t) => {
  const { host, home } = makeHost(t);
  const { platform, environment } = host;
  const source = new URL('../src/key-file.ts', import.meta.url).href;
  const code = `const { changeKeyFile } = await import(${JSON.stringify(source)});
    const [host, name] = JSON.parse(process.argv[1]);
    for (let turn = 1; turn <= 3; turn += 1) await changeKeyFile(host, name + turn, 'x');`;
  const names = ['A', 'B', 'C', 'D'].map((letter) => `TEMRAX_TOY_${letter}`);
  await Promise.all(
    names.map((name) =>
      promisify(execFile)(process.execPath, [
        '--input-type=module',
        '--eval',
        code,
        JSON.stringify([{ platform, environment, home }, name]),
      ]),
    ),
  );
  const file = parseEnv(readFileSync(join(home, '.temrax', 'keys.env'), 'utf8'));
  assert.deepEqual(
    Object.keys(file).sort(),
    names.flatMap((name) => [1, 2, 3].map((turn) => name + turn)),
  );
});

test('a link, a folder, other names and unreadable text are refused before anything is asked', (t) => {
  const { host, home, root } = makeHost(t);
  const folder = join(home, '.temrax');
  const file = join(folder, 'keys.env');
  const refused = () => assert.throws(() => readKeyFile(host), refusal('key_file_refused'));
  for (const [text, says] of [
    ['OPENAI_API_KEY=former\n', / in line 1\./u],
    ['# a=b\n\nTEMRAX_OTHER=x\nexport temrax_small=former\n', / in line 4\./u],
    ['\ufeffTEMRAX_OTHER=former\n', /byte order mark/u],
    [`TEMRAX_OTHER=${'x'.repeat(1024 * 1024)}\n`, /cannot be read/u],
  ] as const) {
    writeFileSync(file, text);
    refused();
    assert.throws(() => readKeyFile(host), says);
  }
  rmSync(file);
  mkdirSync(file);
  refused();
  rmSync(file, { recursive: true });
  const elsewhere = join(root, 'elsewhere');
  mkdirSync(elsewhere);
  symlinkSync(elsewhere, file, 'junction');
  refused();
  unlinkSync(file);
  if (process.platform !== 'win32') {
    writeFileSync(join(elsewhere, 'keys.env'), 'TEMRAX_OTHER=x\n');
    symlinkSync(join(elsewhere, 'keys.env'), file);
    refused();
  }
  if (process.platform !== 'win32') {
    rmSync(file);
    for (const mode of [0o770, 0o702]) {
      chmodSync(folder, mode);
      refused();
    }
    chmodSync(folder, 0o700);
    assert.equal(readKeyFile(host), '');
  }
  // The folder of the CLI itself is a link, or no folder.
  renameSync(folder, join(root, 'moved'));
  symlinkSync(join(root, 'moved'), folder, 'junction');
  refused();
  unlinkSync(folder);
  writeFileSync(folder, '');
  refused();
  // A home folder behind a link is fine.
  rmSync(folder);
  renameSync(join(root, 'moved'), folder);
  symlinkSync(home, join(root, 'linked'), 'junction');
  writeFileSync(file, 'TEMRAX_OTHER=x\n');
  assert.equal(readKeyFile({ ...host, home: join(root, 'linked') }), 'TEMRAX_OTHER=x\n');
});

test(
  'on Windows a folder that others may write and a read-only file are refused before anything is asked',
  { skip: process.platform === 'win32' ? false : 'needs access lists of Windows' },
  (t) => {
    const { host, home } = makeHost(t);
    const folder = join(home, '.temrax');
    const file = join(folder, 'keys.env');
    const refused = (says: RegExp) => {
      assert.throws(() => checkKeyFile(host, NAME), refusal('key_file_refused'));
      assert.throws(() => checkKeyFile(host, NAME), says);
    };
    writeFileSync(file, 'TEMRAX_OTHER=x\n');
    checkKeyFile(host, NAME);
    chmodSync(file, 0o444);
    refused(/is read-only/u);
    chmodSync(file, 0o644);
    // Everybody, by the identifier that is the same in every language.
    const icacls = join(process.env.SystemRoot!, 'System32', 'icacls.exe');
    execFileSync(icacls, [folder, '/grant', '*S-1-1-0:(OI)(CI)M'], { stdio: 'ignore' });
    refused(/others may write/u);
    assert.equal(readKeyFile(host), 'TEMRAX_OTHER=x\n');
  },
);

test(
  'on Windows checkKeyFile never passes exported shell keys to ACL-check children',
  { skip: process.platform === 'win32' ? false : 'needs access lists of Windows' },
  (t) => {
    const { host, home } = makeHost(t);
    const folder = join(home, '.temrax');
    writeFileSync(join(folder, 'keys.env'), 'TEMRAX_OTHER=x\n');
    const sentinel = `${KEY_VALUE}-exported-shell`;
    const previous = process.env[NAME];
    process.env[NAME] = sentinel;
    t.after(() => {
      if (previous === undefined) delete process.env[NAME];
      else process.env[NAME] = previous;
    });
    const calls: { readonly file: string; readonly env: NodeJS.ProcessEnv | undefined }[] = [];
    const original = childProcess.execFileSync;
    childProcess.execFileSync = new Proxy(original, {
      apply: (fn, self, args) => {
        const [file, , options] = args as [
          string,
          readonly string[] | undefined,
          { readonly env?: NodeJS.ProcessEnv } | undefined,
        ];
        calls.push({ file, env: options?.env });
        return Reflect.apply(fn, self, args);
      },
    });
    syncBuiltinESMExports();
    t.after(() => {
      childProcess.execFileSync = original;
      syncBuiltinESMExports();
    });

    const poisoned = { ...host, environment: { ...host.environment, [NAME]: sentinel } };
    checkKeyFile(poisoned, NAME);
    assert.ok(
      calls.some(({ file }) => file.toLowerCase().endsWith('\\cscript.exe')),
      JSON.stringify(calls.map(({ file }) => file)),
    );
    for (const { file, env } of calls) {
      assert.ok(env !== undefined, `child ${file} inherited process.env`);
      assert.deepEqual(Object.keys(env), ['SystemRoot'], file);
      assert.ok(!Object.values(env).some((v) => String(v).includes(sentinel)), file);
    }
  },
);
