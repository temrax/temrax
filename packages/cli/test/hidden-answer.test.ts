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

test('corrections count, and what is pasted at once is taken whole', async () => {
  for (const [keys, expected] of [
    ['ab\u007fc\r', 'ac'],
    ['  spaced  \r\n', 'spaced'],
    ['\r', ''],
    [`\n${KEY_VALUE}\n`, KEY_VALUE],
    ['first\nsecond\nrest', 'first\nsecond\nrest'],
    ['\u0003', null],
    ['half\u0003', null],
    ['done\rmore\u0003', null],
    ['\u0004', null],
    // Nobody can suspend the question.
    [`\u001a${KEY_VALUE}\r`, KEY_VALUE],
    [`${PASTE[0]}${KEY_VALUE}${PASTE[1]}\r`, KEY_VALUE],
  ] as const)
    assert.equal((await typed(keys)).answer, expected, JSON.stringify(keys));
});

test('a paste that arrives in pieces is taken whole', async () => {
  const pieces = ['first-line\nsec', 'ond-', 'line-goes-', 'on\nthird\nrest'];
  const slowly = pieces.flatMap((piece) => [piece, 150]);
  assert.equal((await typed(...slowly)).answer, pieces.join(''));
  // Its marks hold over any pause, and a key of one line still waits for Enter.
  const [first, ...others] = pieces;
  const marked = [PASTE[0] + first, 700, ...others, 700, PASTE[1]];
  assert.equal((await typed(...marked)).answer, pieces.join(''));
  assert.equal((await typed(PASTE[0], KEY_VALUE, PASTE[1], 700, '\r')).answer, KEY_VALUE);
});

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
