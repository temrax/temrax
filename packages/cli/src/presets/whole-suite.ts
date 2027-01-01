// A printed `temrax init --test-command ...` replaces the whole setup. It is right only where it runs
// every suite that Temrax runs or has found. Any other text asks for one command for all of them.

interface PrintedOption {
  readonly name: string;
  readonly value: string;
}

/** The options of `temrax init` that follow each other in a sentence from `start` on, and their end. */
export function printedOptions(text: string, start: number) {
  // The value is one word. A full stop behind a bare one belongs to the sentence.
  const option = /(--test-[a-z]+) ("(?:[^"\\]|\\.)*"|'[^']*'|\.(?= --)|[^\s"'`]*[^\s"'`.,;:)])/uy;
  const options: PrintedOption[] = [];
  let end = start;
  for (let at = start; ; at = end + 1) {
    option.lastIndex = at;
    const found = option.exec(text);
    if (!found) return { options, end };
    options.push({ name: found[1]!, value: found[2]! });
    end = option.lastIndex;
    if (text[end] !== ' ') return { options, end };
  }
}

/** Without a command in quotes the sentence speaks about the options. */
export const isReady = (options: readonly PrintedOption[]) =>
  options.some(({ name, value }) => name === '--test-command' && /^["']/u.test(value));

/** Every ready line in the text, with the program and the backticks around it. */
function readyLines(text: string) {
  const found: { readonly start: number; readonly end: number; readonly commands: number }[] = [];
  for (let at = text.indexOf('--test-'); at >= 0; at = text.indexOf('--test-', at)) {
    const { options, end } = printedOptions(text, at);
    if (!isReady(options)) {
      at++;
      continue;
    }
    const before = /`?(?:(?:npx )?temrax\S* init )?$/u.exec(text.slice(0, at))![0];
    found.push({
      start: at - before.length,
      end: before.startsWith('`') && text[end] === '`' ? end + 1 : end,
      commands: options.filter(({ name }) => name === '--test-command').length,
    });
    at = end;
  }
  return found;
}

const SENTENCE_END = /[.?!](?=\s|$)/u;
// What leads to the line: ", for example:", " (then run", ". Run".
const LEAD =
  /(?:,|;| \()?\s*(?:or |and )?(?:for example:?|(?:you can instead |then )?run|pass it as|use)\s*$/iu;
// What is left of a sentence and says nothing without the line.
const EMPTY =
  /^(?:|(?:if|for|when|otherwise)\b.*|(?:name|give|specify) (?:its|the|the unit) test command(?: directly| explicitly)?)$/isu;
// Sentences that only explain the line before them.
const ABOUT_THE_LINE =
  /^\s*(?:This runs only|This covers|Coverage flags|Land this setup|For a subfolder add|For another generator|Add --test-)[^]*?\.(?=\s|$)/u;

/** Stands before a ready line for one folder. The request says the same in fewer words. */
export const EVERY_SUITE =
  'a command, report, format and folder for every suite in one setup ("." for the root). Naming only this folder can replace the root tests.';

/** The text without its ready lines and without what only speaks about them. */
export function withoutReadyLines(text: string): string {
  // The advice for a build before "node --test" is a list of steps that end in the line.
  let rest = text.replace(
    /Add this entry to "scripts" in package\.json\.\n[^]*?"temrax-report\.xml"(?:\nLand this setup[^\n]*? script\.)?/u,
    '',
  );
  for (let line = readyLines(rest)[0]; line; line = readyLines(rest)[0]) {
    const from = /^(?:.*[.?!](?=\s))?/su.exec(rest.slice(0, line.start))![0].length;
    const more = SENTENCE_END.exec(rest.slice(line.end));
    const to = more ? line.end + more.index + 1 : rest.length;
    const head = rest.slice(from, line.start);
    const kept = head.replace(LEAD, '');
    const isOpened = head.slice(kept.length).trimStart().startsWith('(');
    const tail = rest.slice(isOpened ? line.end + 1 : line.end, to);
    // A tail with another line is cut in the next round.
    const isEmpty = kept === head || EMPTY.test(kept.trim());
    let after = rest.slice(to);
    while (ABOUT_THE_LINE.test(after)) after = after.replace(ABOUT_THE_LINE, '');
    rest = rest.slice(0, from) + (isEmpty ? '' : kept + tail) + after;
  }
  for (const lead of ['; to include it, pass ', '. Pass ', '. Name its test command, for example '])
    rest = rest.replace(lead + EVERY_SUITE, '.');
  return rest.trim();
}

export const ONE_COMMAND =
  'Name one command that runs all suites together with --test-command and --test-reports.';

/** What a new setup command would replace. */
export interface Suites {
  /** The suites that run, and those that were found beside them. */
  readonly count: number;
  /** Whether setup accepts a new command and the tests are all that it replaces. */
  readonly isReplaceable: boolean;
  /** Whether a configuration is there, or setup writes one. Then the next command goes into it. */
  readonly isSetUp: boolean;
}

/** The text as it is when its ready lines run everything, or else with a request for one command. */
export function wholeSuiteAdvice(text: string, suites: Suites): string {
  const lines = readyLines(text);
  if (
    lines.length === 0 ||
    (suites.isReplaceable &&
      (suites.count <= 1 ||
        lines.every(({ commands }) => commands > 1 && commands === suites.count)))
  )
    return text;
  const request = suites.isSetUp
    ? 'To include them, name one command that runs all suites together, with everything that Temrax runs today, in "evidence.stack" of temrax.config.json.'
    : ONE_COMMAND;
  const rest = withoutReadyLines(text);
  return rest === '' ? request : `${rest}${/[.?!]$/u.test(rest) ? '' : '.'} ${request}`;
}
