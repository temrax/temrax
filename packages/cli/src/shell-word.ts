// One word of a command that Temrax prints for somebody to run, in PowerShell and in a POSIX shell alike.

/** Letters that no shell reads as anything else. PowerShell takes "@" at the start for a variable. */
const PLAIN = /^[\w./][\w@./+-]*$/u;

/**
 * What single quotes do not hold everywhere: quotes, among them the typographic ones that PowerShell takes
 * for plain ones, and a character that ends a line. Git reads "*", "?", "[" and "\" as a pattern, ":" at the
 * start as a rule and "-" there as an option.
 */
const UNSAFE = /['"\u2018-\u201b\\*?[\p{Cc}\p{Zl}\p{Zp}]|^[-:]/u;

/** The text as one word, or `null` when no form of it is safe in both shells. */
export function shellWord(text: string): string | null {
  if (PLAIN.test(text)) return text;
  return text === '' || UNSAFE.test(text) ? null : `'${text}'`;
}
