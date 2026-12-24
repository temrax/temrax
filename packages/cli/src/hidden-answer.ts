import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';

// A paste can arrive in pieces, for example over SSH. After a line, silence of this length ends it.
const PASTE_MS = 300;
// Asks a terminal to put marks around a paste, so that also a longer pause does not end it. A console
// of Windows hands a paste over at once.
const MARKS =
  process.platform === 'win32'
    ? { on: '', off: '' }
    : { on: '\u001b[?2004h', off: '\u001b[?2004l' };

/**
 * Asks for a secret at a terminal. What is typed or pasted appears nowhere, not even as a dot for
 * each character. All pasted lines are taken, so that none of them reaches the shell afterwards.
 * `null`: cancelled, or the end of input.
 */
export function hiddenAnswer(
  input: NodeJS.ReadableStream,
  show: (text: string) => void,
  question: string,
): Promise<string | null> {
  return new Promise((resolve) => {
    // The interface switches the echo of the terminal off, before the question appears, and repeats
    // each key press on its output, which leads nowhere.
    const output = new Writable({ write: (_chunk, _encoding, done) => done() });
    const reader = createInterface({ input, output, terminal: true, historySize: 0 });
    const lines: string[] = [];
    let cancelled = false;
    let isPasting = false;
    let end: NodeJS.Timeout | undefined;
    const pressed = (_text: string | undefined, key?: { readonly name?: string }) => {
      if (key?.name === 'paste-start') isPasting = true;
      if (key?.name === 'paste-end') isPasting = false;
      clearTimeout(end);
      if (lines.length > 0 && !isPasting) end = setTimeout(() => reader.close(), PASTE_MS);
    };
    // Behind the listener of the interface, so that a line counts already.
    input.on('keypress', pressed);
    reader.on('line', (line) => lines.push(line));
    // Suspended, the question would come back deaf, and the shell would get the answer.
    reader.on('SIGTSTP', () => {});
    reader.once('SIGINT', () => {
      cancelled = true;
      reader.close();
    });
    reader.once('close', () => {
      clearTimeout(end);
      input.off('keypress', pressed);
      show(`${MARKS.off}\n`);
      resolve(cancelled || lines.length === 0 ? null : [...lines, reader.line].join('\n').trim());
    });
    show(MARKS.on + question);
  });
}
