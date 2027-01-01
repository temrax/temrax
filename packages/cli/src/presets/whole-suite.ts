// A printed `temrax init --test-command ...` replaces the whole setup. Whoever follows it loses every
// suite and every check that the line does not name. So a ready line is the exception: it stays only
// when all is known to be simple. Everything else gets a request for one command that runs it all.
import { isReady, printedOptions } from './index.ts';

/** What setup knows beside the text. */
export interface Found {
  /** Whether a configuration is saved, or setup writes one now. */
  readonly isSetUp: boolean;
  /** The suites that run or were found. */
  readonly suites: number;
  /** The projects of any technology, with or without tests. */
  readonly projects: number;
}

/**
 * The commands that run a whole project by their nature: a script that the user writes for it, and
 * the one test command of a tool. They hold no option, path or environment of this project.
 */
const WHOLE_PROJECT =
  /^"(?:\.\/test\.sh \{reports\}|mix test|dart run tool\/test_junit\.dart \{reports\}\/junit\.xml)"$/u;
// The preset already says that these tests stay out.
const LEAVES_OUT = /Device tests|excluding native tests/u;

const TOGETHER = 'Name one command that runs all suites and checks together';
export const ONE_COMMAND = `${TOGETHER} with --test-command and --test-reports.`;

/** Every ready line in the text, with the program and the backticks around it. */
function readyLines(text: string) {
  const found: { readonly start: number; readonly end: number; readonly command: string }[] = [];
  for (let at = text.indexOf('--test-'); at >= 0; at = text.indexOf('--test-', at)) {
    const { options, end } = printedOptions(text, at);
    if (!isReady(options)) {
      at++;
      continue;
    }
    const before = /`?(?:(?:npx )?temrax\S* init )?$/u.exec(text.slice(0, at))![0];
    const commands = options.filter(({ name }) => name === '--test-command');
    found.push({
      start: at - before.length,
      end: before.startsWith('`') && text[end] === '`' ? end + 1 : end,
      command: commands.length === 1 ? commands[0]!.value : '',
    });
    at = end;
  }
  return found;
}

const SENTENCE_END = /[.?!](?=\s|$)/u;
// What leads to the line: ", for example:", " (then run", ". Run".
const LEAD =
  /(?:,|;| \()?\s*(?:or delete temrax\.config\.json \([^)]*\) )?(?:or |and )?(?:for example:?|(?:you can instead |then )?run:?|(?:wrap [^.]*? in a script and )?pass(?: it as)?|use)\s*$/iu;
// What is left of a sentence and says nothing without the line.
const EMPTY =
  /^(?:|(?:if|for|when|otherwise)\b.*|(?:name|give|specify) (?:its|the|the unit) test command(?: directly| explicitly)?)$/isu;
// Sentences that only explain the line before them.
const ABOUT_THE_LINE =
  /^\s*(?:This runs only|This covers|Coverage flags|Otherwise give|For a (?:sub)?folder |For another generator|Add --test-)[^]*?\.(?=\s|$)/u;
// The JavaScript preset says this before a line for one folder. The request is shorter.
const EVERY_SUITE =
  /(?:; to include it, pass|\. Pass|\. Name its test command, for example) a command, report, format and folder for every suite in one setup \("\." for the root\)\. Naming only this folder can replace the root tests\./gu;

const POINTS_AT_THE_LINE =
  / (?:Name the \w+ that counts|For Flutter tests only, excluding native tests, use this setup)\.(?=\s|$)/gu;

/** The text without its ready lines and without what only speaks about them. */
export function withoutReadyLines(text: string): string {
  let rest = text;
  for (let line = readyLines(rest)[0]; line; line = readyLines(rest)[0]) {
    const from = /^(?:.*[.?!](?=\s))?/su.exec(rest.slice(0, line.start))![0].length;
    const more = SENTENCE_END.exec(rest.slice(line.end));
    const to = more ? line.end + more.index + 1 : rest.length;
    const head = rest.slice(from, line.start);
    const kept = head.replace(LEAD, '');
    const isOpened = head.slice(kept.length).trimStart().startsWith('(');
    // A tail with another line is cut in the next round.
    const tail = rest.slice(isOpened ? line.end + 1 : line.end, to);
    const isEmpty = kept === head || EMPTY.test(kept.trim());
    let after = rest.slice(to);
    while (ABOUT_THE_LINE.test(after)) after = after.replace(ABOUT_THE_LINE, '');
    rest = rest.slice(0, from) + (isEmpty ? '' : kept + tail) + after;
  }
  return rest.replace(EVERY_SUITE, '.').replace(POINTS_AT_THE_LINE, '').trim();
}

/** The one place that decides whether a ready line may be printed. */
export function wholeSuiteAdvice(text: string, found: Found): string {
  const lines = readyLines(text);
  if (lines.length === 0) return text;
  if (!found.isSetUp) {
    // Without any test there is nothing to lose, and the line is an example to fill in.
    if (found.suites === 0) return text;
    if (
      found.suites === 1 &&
      found.projects === 1 &&
      lines.length === 1 &&
      WHOLE_PROJECT.test(lines[0]!.command) &&
      !LEAVES_OUT.test(text)
    )
      return text;
  }
  const request = found.isSetUp
    ? `${TOGETHER} in "evidence.stack" of temrax.config.json, what runs today included.`
    : ONE_COMMAND;
  const rest = withoutReadyLines(text);
  return rest === '' ? request : `${rest}${/[.?!]$/u.test(rest) ? '' : '.'} ${request}`;
}
