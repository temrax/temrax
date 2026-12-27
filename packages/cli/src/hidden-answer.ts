// The interface of the older module takes every key as text when TERM is "dumb", Backspace included.
import { createInterface } from 'node:readline/promises';
import { PassThrough, Writable } from 'node:stream';
import { CliRefusal } from './outcome.ts';

const isWindows = process.platform === 'win32';
// A paste can arrive in pieces, for example over SSH. After a line, silence of this length ends it.
const PASTE_MS = 300;
// A letter that comes later than this behind Esc is a letter. Sooner, the two are one key with Alt.
const ESCAPE_MS = 50;
// Asks a terminal to put marks around a paste, so that also a longer pause does not end it. A console
// of Windows hands a paste over at once.
const MARKS = isWindows ? { on: '', off: '' } : { on: '\u001b[?2004h', off: '\u001b[?2004l' };
const PASTE_BEGIN = '\u001b[200~';
const PASTE_FINISH = '\u001b[201~';

interface Key {
  readonly name?: string;
  readonly sequence?: string;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly shift?: boolean;
}

const KEYS = new Set(['backspace', 'delete', 'left', 'right', 'home', 'end']);
const PASTE = new Set(['paste-start', 'paste-end']);
/** A letter together with Alt, which is lost. */
const LOST = /^\u001b+\P{Cc}$/u;

/**
 * Whether the key does what it does in every shell. Another one can correct more there than here, for
 * example Ctrl+Backspace, Ctrl+Z or Ctrl+A in PowerShell, and nobody sees the difference.
 */
function isPlain(text: string | undefined, { name = '', ctrl, meta, shift }: Key): boolean {
  if (ctrl || meta) return false;
  if (PASTE.has(name)) return true;
  // A console of Windows sends this sign for Ctrl+Backspace.
  if (KEYS.has(name)) return !shift && !(isWindows && text === '\b');
  return text !== undefined && !/[^\P{Cc}\t]/u.test(text);
}

/** Trailing strict prefix of `marker` at the end of `text`, to carry across chunk boundaries. */
function trailingPrefix(text: string, marker: string): number {
  for (let length = Math.min(text.length, marker.length - 1); length > 0; length -= 1)
    if (marker.startsWith(text.slice(text.length - length))) return length;
  return 0;
}

/**
 * Asks for a secret at a terminal. What is typed or pasted appears nowhere, not even as a dot for
 * each character. All pasted lines are taken, so that none of them reaches the shell afterwards.
 * `null`: cancelled, or the end of input. An answer that may not be what the person meant is refused.
 */
export function hiddenAnswer(
  input: NodeJS.ReadableStream,
  show: (text: string) => void,
  question: string,
): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const tty = input as NodeJS.ReadableStream & {
      isTTY?: boolean;
      setRawMode?: (mode: boolean) => unknown;
    };
    const filtered = new PassThrough() as PassThrough & {
      isTTY?: boolean;
      setRawMode?: (mode: boolean) => unknown;
    };
    if (tty.isTTY) filtered.isTTY = true;
    if (typeof tty.setRawMode === 'function')
      filtered.setRawMode = (mode: boolean) => tty.setRawMode!(mode);
    // Filter control or editing bytes inside a bracketed paste before readline can apply them.
    let inBracket = false;
    let carry = '';
    let pasteUnclear = false;
    let carryTimer: NodeJS.Timeout | undefined;
    const flushCarry = () => {
      clearTimeout(carryTimer);
      carryTimer = undefined;
      if (carry.length === 0) return;
      const pending = carry;
      carry = '';
      if (inBracket) {
        let out = '';
        for (const ch of pending) {
          const code = ch.charCodeAt(0);
          if ((code < 0x20 && ch !== '\t' && ch !== '\r' && ch !== '\n') || code === 0x7f)
            pasteUnclear = true;
          else out += ch;
        }
        if (out.length > 0) filtered.write(out);
      } else {
        filtered.write(pending);
      }
    };
    const drainChunk = (chunk: Buffer | string) => {
      clearTimeout(carryTimer);
      carryTimer = undefined;
      let data = carry + (typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      carry = '';
      let out = '';
      while (data.length > 0) {
        if (!inBracket) {
          const at = data.indexOf(PASTE_BEGIN);
          if (at >= 0) {
            out += data.slice(0, at + PASTE_BEGIN.length);
            data = data.slice(at + PASTE_BEGIN.length);
            inBracket = true;
          } else {
            const keep = trailingPrefix(data, PASTE_BEGIN);
            out += data.slice(0, data.length - keep);
            carry = data.slice(data.length - keep);
            break;
          }
        } else {
          const at = data.indexOf(PASTE_FINISH);
          const body =
            at >= 0
              ? data.slice(0, at)
              : data.slice(0, data.length - trailingPrefix(data, PASTE_FINISH));
          const remainder =
            at >= 0 ? data.slice(at + PASTE_FINISH.length) : data.slice(body.length);
          for (const ch of body) {
            const code = ch.charCodeAt(0);
            if ((code < 0x20 && ch !== '\t' && ch !== '\r' && ch !== '\n') || code === 0x7f)
              pasteUnclear = true;
            else out += ch;
          }
          if (at >= 0) {
            out += PASTE_FINISH;
            data = remainder;
            inBracket = false;
          } else {
            carry = remainder;
            break;
          }
        }
      }
      if (out.length > 0) filtered.write(out);
      if (!inBracket && carry.length > 0) carryTimer = setTimeout(flushCarry, 10);
    };
    const onEnd = () => {
      flushCarry();
      filtered.end();
    };
    input.on('data', drainChunk);
    input.on('end', onEnd);

    // The interface switches the echo of the terminal off, before the question appears, and repeats
    // each key press on its output, which leads nowhere.
    const output = new Writable({ write: (_chunk, _encoding, done) => done() });
    const reader = createInterface({
      input: filtered,
      output,
      terminal: true,
      historySize: 0,
      escapeCodeTimeout: ESCAPE_MS,
    });
    const lines: string[] = [];
    let cancelled = false;
    let isPasting = false;
    let isUnclear = false;
    let lostLetter = false;
    let secondLineStarted = false;
    let hasReturn = false;
    let hasPasteEnd = false;
    let end: NodeJS.Timeout | undefined;
    const hasAnswerLine = () => lines.some((line) => line.trim() !== '');
    const pressed = (text: string | undefined, key: Key = {}) => {
      if (PASTE.has(key.name ?? '')) {
        isPasting = key.name === 'paste-start';
        if (key.name === 'paste-end') hasPasteEnd = true;
      }
      if (key.name === 'return' && !isPasting && hasAnswerLine()) hasReturn = true;
      clearTimeout(end);
      if (lines.length > 0 && !isPasting) end = setTimeout(() => reader.close(), PASTE_MS);
      if (hasAnswerLine()) {
        if (reader.line !== '') secondLineStarted = true;
        if (
          secondLineStarted &&
          key.name !== 'return' &&
          key.name !== 'enter' &&
          !PASTE.has(key.name ?? '') &&
          (!isPlain(text, key) || KEYS.has(key.name ?? ''))
        )
          isUnclear = true;
        return;
      }
      // Esc takes back the whole line, as in PowerShell and in cmd.
      if (key.name === 'escape') {
        lostLetter = false;
        for (const name of ['e', 'u']) reader.write(null, { ctrl: true, name });
      }
      if (LOST.test(key.sequence ?? '')) lostLetter = true;
      // An empty line is what everybody thinks it is, but for a letter that was lost.
      isUnclear =
        (lostLetter && (LOST.test(key.sequence ?? '') || reader.line !== '')) ||
        (reader.line !== '' && (isUnclear || !isPlain(text, key)));
    };
    // Behind the listener of the interface, so that a line counts already.
    filtered.on('keypress', pressed);
    reader.on('line', (line) => lines.push(line));
    // Suspended, the question would come back deaf, and the shell would get the answer.
    reader.on('SIGTSTP', () => {});
    reader.once('SIGINT', () => {
      cancelled = true;
      reader.close();
    });
    reader.once('close', () => {
      clearTimeout(end);
      clearTimeout(carryTimer);
      input.off('data', drainChunk);
      input.off('end', onEnd);
      input.pause();
      filtered.off('keypress', pressed);
      filtered.end();
      show(`${MARKS.off}\n`);
      if (cancelled || lines.length === 0) resolve(null);
      else if (isUnclear || pasteUnclear)
        reject(
          new CliRefusal(
            'key_unreadable',
            'Something you pressed, such as Ctrl+Backspace or Ctrl+Z, can correct more in your shell than here, so this may not be the answer you meant. No key was stored. Run the command again: Backspace takes back one character, Esc all of it.',
          ),
        );
      else {
        const answer = [...lines, reader.line].join('\n').trim();
        // An unmarked bare LF (`\n`) without Enter (`\r`) or paste marks can be the first piece
        // of a delayed multiline paste; never accept one line without explicit completion.
        if (answer !== '' && !answer.includes('\n') && !hasReturn && !hasPasteEnd)
          reject(
            new CliRefusal(
              'key_unreadable',
              'That ended with a pasted line break without Enter, so more lines may still follow. No key was stored. Paste one line and press Enter.',
            ),
          );
        else resolve(answer);
      }
    });
    show(MARKS.on + question);
  });
}
