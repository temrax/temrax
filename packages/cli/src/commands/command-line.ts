/**
 * The words of a command line as a person types it, with single and double quotes; `null` when it
 * is empty, a quote is open or it needs a shell. Temrax starts one program without a shell, so an
 * operator, a variable or a substitution would silently mean something else.
 */
export function commandWords(line: string): readonly string[] | null {
  const words: string[] = [];
  const part = /\s*(?:"([^"]*)"|'([^']*)'|([^\s"']+))(\s|$)?/uy;
  let word = '';
  let end = 0;
  const text = line.trimEnd();
  for (let found = part.exec(text); found; found = part.exec(text)) {
    end = part.lastIndex;
    const [, double, single, bare] = found;
    if (bare !== undefined ? /[|&;<>$`()]/u.test(bare) : /[$`]/u.test(double ?? '')) return null;
    word += double ?? single ?? bare;
    if (found[4] === undefined && end < text.length) continue;
    words.push(word);
    word = '';
  }
  return words.length > 0 && end === text.length ? words : null;
}
