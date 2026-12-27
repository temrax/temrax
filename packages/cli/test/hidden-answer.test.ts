// A secret typed at a terminal: nothing of it appears, and nothing of a paste is left for the shell.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { hiddenAnswer } from '../src/hidden-answer.ts';
import { KEY_VALUE } from './support/world.ts';

/** What the person sees and what the command gets for these key presses. A number is a pause. */
async function typed(...parts: (string | number)[]) {
  const events: string[] = [];
  const input = Object.assign(new PassThrough(), {
    setRawMode: (on: boolean) => void events.push(on ? 'echo off' : 'echo on'),
  });
  const answer = hiddenAnswer(input, (text) => void events.push(text), 'Key: ');
  answer.catch(() => undefined);
  for (const part of parts)
    if (typeof part === 'number') await sleep(part);
    else input.write(part);
  return { answer: await answer, events };
}

// What asks a terminal to put marks around a paste, and to stop that.
const [ON, OFF] = process.platform === 'win32' ? ['', ''] : ['\u001b[?2004h', '\u001b[?2004l'];
const PASTE = ['\u001b[200~', '\u001b[201~'] as const;

test('the answer never appears, and the echo is off before the question stands there', async () => {
  const { answer, events } = await typed(KEY_VALUE.slice(0, 7), `${KEY_VALUE.slice(7)}\r`);
  assert.equal(answer, KEY_VALUE);
  assert.deepEqual(events, ['echo off', `${ON}Key: `, 'echo on', `${OFF}\n`]);
});

/** Runs the test as at an ordinary terminal and as at one that can only print, such as the shell of Emacs. */
async function atEveryTerminal(t: TestContext, check: () => Promise<void>) {
  const { TERM } = process.env;
  t.after(() => {
    if (TERM === undefined) delete process.env.TERM;
    else process.env.TERM = TERM;
  });
  for (const name of ['xterm-256color', 'dumb']) {
    process.env.TERM = name;
    await check();
  }
}

const isWindows = process.platform === 'win32';
// Backspace, and a sign that means Ctrl+Backspace at a console of Windows and Backspace elsewhere.
const [BACK, OTHER_BACK] = ['\u007f', '\b'];
const [ESC, LEFT, RIGHT, HOME, END, DELETE] = ['', '[D', '[C', '[H', '[F', '[3~'].map(
  (code) => `\u001b${code}`,
) as [string, string, string, string, string, string];

test('corrections count, and what is pasted at once is taken whole', (t) =>
  atEveryTerminal(t, corrections));

async function corrections() {
  const cases = [
    [`ab${BACK}c\r`, 'ac'],
    [`abc${BACK.repeat(5)}d\r`, 'd'],
    [`ac${LEFT}b${RIGHT}d\r`, 'abcd'],
    [`xbc${HOME}${DELETE}a${END}d\r`, 'abcd'],
    ['wrong\u0015right\r', 'right'],
    // One word, so nothing of it is left in any shell.
    ['wrong\u0017right\r', 'right'],
    ['  spaced  \r\n', 'spaced'],
    ['\r', ''],
    [`\r\n${KEY_VALUE}\r\n`, KEY_VALUE],
    ['first\nsecond\nrest', 'first\nsecond\nrest'],
    ['\u0003', null],
    ['half\u0003', null],
    ['done\rmore\u0003', null],
    ['\u0004', null],
    // Nobody can suspend the question.
    [`\u001a${KEY_VALUE}\r`, KEY_VALUE],
    [`${PASTE[0]}${KEY_VALUE}${PASTE[1]}\r`, KEY_VALUE],
  ] as const;
  await Promise.all(
    cases.map(async ([keys, expected]) =>
      assert.equal((await typed(keys)).answer, expected, JSON.stringify(keys)),
    ),
  );
  // Esc takes back everything, also in the middle, and what comes next is whole.
  for (const before of ['wrong', `wrong${LEFT}${LEFT}`, 'wrong\u001a', ''])
    assert.equal((await typed(before + ESC, 100, `${KEY_VALUE}\r`)).answer, KEY_VALUE, before);
}

const refused = (...parts: (string | number)[]) =>
  assert.rejects(
    typed(...parts),
    ({ code, message }: { code?: string; message: string }) =>
      code === 'key_unreadable' && /No key was stored\./u.test(message) && !/wrong/u.test(message),
    JSON.stringify(parts),
  );

test('an answer is refused when a key can have corrected more in the shell of the person', (t) =>
  atEveryTerminal(t, async () => {
    // All but cancel, Backspace, Tab and the two signs of Enter.
    const control = [...'abdefgklnopqrstuvwxyz'].map((name) =>
      String.fromCharCode(name.charCodeAt(0) - 96),
    );
    // Shift, Alt, Ctrl and both with the keys that move and delete, and keys that do nothing here.
    const held = ['2', '3', '5', '6'].flatMap((how) => [
      ...[...'DCHF'].map((code) => `[1;${how}${code}`),
      `[3;${how}~`,
    ]);
    const others = ['[A', '[B', '[2~', '[5~', '[6~', 'OP', 'OR', '[18~', '[Z', 'x', BACK, '\r'];
    const keys = [
      ...control,
      ...['\u0000', '\u001c', '\u001d', '\u001e', '\u001f', '\u0085'],
      ...[...held, ...others].map((code) => ESC + code),
      ...(isWindows ? [OTHER_BACK] : []),
    ];
    // The hyphen parts two words, and the cursor stands between them.
    await Promise.all(keys.map((key) => refused(`some-wrong${LEFT.repeat(5)}${key}more\r`)));
    // It stays so after a correction that everybody knows.
    await refused(`wrong\u001a${BACK}x\r`);
    // A letter right behind Esc is lost, also at the beginning.
    await refused(`${ESC}${KEY_VALUE}\r`);
    if (!isWindows) assert.equal((await typed(`ab${OTHER_BACK}c\r`)).answer, 'ac');
    // What is cancelled is no answer, and what follows Enter changes none.
    assert.equal((await typed('wrong\u001a\u0003')).answer, null);
    assert.equal((await typed(`${KEY_VALUE}\r\u001a`)).answer, KEY_VALUE);
  }));

test('a paste that arrives in pieces is taken whole', async () => {
  const pieces = ['first-line\nsec', 'ond-', 'line-goes-', 'on\nthird\nrest'];
  const slowly = pieces.flatMap((piece) => [piece, 150]);
  assert.equal((await typed(...slowly)).answer, pieces.join(''));
  // Its marks hold over any pause, and a key of one line still waits for Enter.
  const [first, ...others] = pieces;
  const marked = [PASTE[0] + first, 700, ...others, 700, PASTE[1]];
  assert.equal((await typed(...marked)).answer, pieces.join(''));
  assert.equal((await typed(PASTE[0], KEY_VALUE, PASTE[1], 700, '\r')).answer, KEY_VALUE);
  assert.equal((await typed(`${PASTE[0]}\n${KEY_VALUE}\n${PASTE[1]}`)).answer, KEY_VALUE);
  // J3: an unmarked bare-LF line without Enter or paste marks can be the first chunk of a slow paste.
  await refused('first-line\n', 500, 'second-line\n');
  await refused(`\n${KEY_VALUE}\n`);
  // Pressing Enter after a leading empty line still accepts the trimmed key.
  assert.equal((await typed(`\n${KEY_VALUE}\r`)).answer, KEY_VALUE);
});

test('J8: unclear correction keys after a leading empty line are still refused', (t) =>
  atEveryTerminal(t, async () => {
    await refused('\nabc\u0001\r');
    await refused(`\nwrong\u001a${BACK}x\r`);
    // Valid counterpart: plain Backspace after a leading empty line still works.
    assert.equal((await typed(`\nab${BACK}c\r`)).answer, 'ac');
  }));

const MAIN = fileURLToPath(new URL('../src/main.ts', import.meta.url));
/** An environment that names neither an agent nor a CI run, with a home of its own. */
const environmentIn = (home: string) => ({
  PATH: process.env.PATH,
  ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
  [process.platform === 'win32' ? 'USERPROFILE' : 'HOME']: home,
});

test('a pipe is no terminal: the real command asks nothing and stores nothing', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'temrax-keys-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { status, stdout, stderr } = spawnSync(process.execPath, [MAIN, 'keys', 'set', 'openai'], {
    cwd: home,
    env: environmentIn(home),
    input: `${KEY_VALUE}\n`,
    encoding: 'utf8',
  });
  assert.equal(status, 3, stderr);
  assert.equal(JSON.parse(stdout).refusal, 'terminal_required');
  assert.ok(!(stdout + stderr).includes(KEY_VALUE) && !stderr.includes('API key of'));
  assert.deepEqual(readdirSync(home), []);
});

const SCRIPT = '/usr/bin/script';
const needsTerminal = {
  skip: process.platform !== 'linux' || !existsSync(SCRIPT) ? 'needs script on Linux' : false,
};

/** Runs a line of the shell at a real terminal and types there when the question stands. */
async function atTerminal(t: TestContext, line: string, ...parts: (string | number)[]) {
  const home = mkdtempSync(join(tmpdir(), 'temrax-keys-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const command = line.replace('temrax', `"${process.execPath}" "${MAIN}"`);
  const child = spawn(SCRIPT, ['--quiet', '--return', '--command', command, '/dev/null'], {
    cwd: home,
    env: { ...environmentIn(home), TERM: 'xterm', SHELL: '/bin/sh', TOY_VALUE: KEY_VALUE },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let screen = '';
  let isAsked = false;
  child.stdout.setEncoding('utf8').on('data', async (text: string) => {
    screen += text;
    if (isAsked || !screen.includes('API key of OpenAI')) return;
    isAsked = true;
    for (const part of parts)
      if (typeof part === 'number') await sleep(part);
      else child.stdin.write(part);
  });
  const code = await new Promise((resolve) => child.once('close', resolve));
  const file = join(home, '.temrax', 'keys.env');
  assert.ok(!screen.includes(KEY_VALUE.slice(0, 8)), screen);
  return { code, screen, isAsked, stored: existsSync(file) ? readFileSync(file, 'utf8') : null };
}

test(
  'at a real terminal the key reaches the key file and never the screen',
  needsTerminal,
  async (t) => {
    const line = 'temrax keys set openai --no-check';
    // Ctrl+Z comes first once: suspended, the question would leave the key to the shell.
    for (const before of ['', '\u001a']) {
      const { code, screen, stored } = await atTerminal(t, line, before, 100, `${KEY_VALUE}\r`);
      assert.equal(code, 0, screen);
      assert.match(screen, /TEMRAX_OPENAI_API_KEY is in ~\/\.temrax\/keys\.env/u);
      assert.equal(stored, `TEMRAX_OPENAI_API_KEY=${KEY_VALUE}\n`);
    }
    // A correction holds at a terminal that can only print, too, and an unclear one stores nothing.
    const plain = `TERM=dumb ${line}`;
    for (const [correction, code, stored] of [
      [BACK.repeat(5), 0, `TEMRAX_OPENAI_API_KEY=${KEY_VALUE}\n`],
      [ESC, 0, `TEMRAX_OPENAI_API_KEY=${KEY_VALUE}\n`],
      ['\u001a', 3, null],
    ] as const) {
      const at = await atTerminal(t, plain, 'wrong', 100, correction, 300, `${KEY_VALUE}\r`);
      assert.deepEqual([at.code, at.stored], [code, stored], at.screen);
    }
    // The shell reads on behind the command, and nothing of the paste is left for it.
    const slow = await atTerminal(
      t,
      `${line}; cat`,
      'one-line\r',
      150,
      `${KEY_VALUE}\r`,
      1500,
      '\u0004',
    );
    assert.match(slow.screen, /That is not one key/u);
    assert.equal(slow.stored, null);
  },
);

test(
  'a key from a pipe is refused at a real terminal too, and so is a hidden question',
  needsTerminal,
  async (t) => {
    for (const line of [
      `printf '%s\\n' "$TOY_VALUE" | temrax keys set openai --no-check`,
      // The person would not see what is asked.
      'temrax keys set openai --no-check 2>/dev/null',
    ]) {
      const { code, screen, isAsked, stored } = await atTerminal(t, line);
      assert.equal(code, 3, screen);
      assert.match(screen, /"refusal":"terminal_required"/u);
      assert.deepEqual([isAsked, stored], [false, null]);
    }
  },
);
