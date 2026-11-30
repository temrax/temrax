// Output of the hooks. A finding prints list, rule, class, place and line; never the matched text.
// A file or ref name is printed only when the raw name is clean under the search list and gitleaks;
// otherwise it is withheld as a whole.
import { scanWithGitleaks } from './gitleaks.ts';
import { scanText, type Finding, type SearchList } from './search-list.ts';

const TAG = 'temrax-hook';
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/g;
const WITHHELD = '[name withheld]';

export function say(line: string): void {
  process.stderr.write(`${TAG}: ${line}\n`);
}

/** Replaces control characters, so a printed reason cannot rewrite the terminal. */
export function printable(text: string): string {
  return text.replace(CONTROL_CHARACTERS, '?');
}

export class NamePrinter {
  private readonly decided = new Map<string, string>();
  private readonly searchList: SearchList | undefined;

  constructor(searchList: SearchList | undefined) {
    this.searchList = searchList;
  }

  printableName(name: string | undefined): string {
    if (!name) return '';
    const known = this.decided.get(name);
    if (known !== undefined) return known;
    const shown = this.isClean(name) ? printable(name) : WITHHELD;
    this.decided.set(name, shown);
    return shown;
  }

  private isClean(name: string): boolean {
    if (!this.searchList) return false;
    try {
      return (
        scanText(this.searchList, name, '').length === 0 && scanWithGitleaks(name, '').length === 0
      );
    } catch {
      return false; // when in doubt, withhold
    }
  }
}

export function formatFinding(finding: Finding, names: NamePrinter): string {
  const name = names.printableName(finding.name);
  const line = finding.line ? ` line ${finding.line}` : '';
  return `blocked: ${finding.list} ${finding.rule} [${finding.ruleClass}] in ${finding.place}${
    name ? ` ${name}` : ''
  }${line}`;
}
