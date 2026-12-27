// One word of a command that Temrax prints for somebody to run. It has to be the same word in PowerShell
// 5.1 and 7, cmd, bash and zsh. cmd takes single quotes for letters, so only double ones are left.

/** What no shell reads as anything else. PowerShell takes "@" at the start for a variable. */
const PLAIN = /^[\w./][\w@./+-]*$/u;

/**
 * What each of them leaves alone between double quotes. Not here, among others: "$", "`" and "%", which one
 * of them replaces, "!", which bash looks up, and the typographic quotes, which PowerShell takes for plain
 * ones. Git reads "*", "?", "[" and "\" as a pattern, ":" at the start as a rule and "-" there as an option.
 */
const QUOTED = /^(?![-:])[\p{L}\p{M}\p{N} _./+@=,;:(){}\]#~&'-]+$/u;

/** The text as one word, or `null` when no command can hold it. Then a sentence has to name it. */
export function shellWord(text: string): string | null {
  if (PLAIN.test(text)) return text;
  return QUOTED.test(text) ? `"${text}"` : null;
}
