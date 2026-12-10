// A module reader for the queue gate wrapper's decision tables in tests: it reads imports by the
// text rules of the design note's tables instead of V8, and calls a text unparsable when it holds
// the given marker. The wrapper's own reader (scripts/queue-gate/v3/module.ts) is tested apart.
import type { ModuleRead, ModuleReader } from '../../queue-gate/v3/imports.ts';

// A static import or re-export ending in its module specifier, and a bare import.
const FROM_DECLARATION = /^(?:import|export)\s[^;]*?\sfrom\s+'([^'\n]+)';$/gmu;
const BARE_IMPORT = /^import\s+'([^'\n]+)';$/gmu;
const IMPORT_LINE = /^import\b/gmu;
const DYNAMIC = /\bimport\s*\(|\brequire\s*\(|\bcreateRequire\b/u;

/** The specifiers a text imports by the text rules, or null when it uses another form. */
export function textImports(text: string): string[] | null {
  if (DYNAMIC.test(text)) return null;
  const specifiers: string[] = [];
  const starts = new Set<number>();
  for (const pattern of [FROM_DECLARATION, BARE_IMPORT])
    for (const match of text.matchAll(pattern)) {
      specifiers.push(match[1]!);
      starts.add(match.index);
    }
  for (const match of text.matchAll(IMPORT_LINE)) if (!starts.has(match.index)) return null;
  return specifiers;
}

/** The text reader: unparsable with the marker; imports by the text rules. */
export function textModuleReader(syntaxMarker: string): ModuleReader {
  return (text): ModuleRead => ({
    parses: !text.includes(syntaxMarker),
    specifiers: textImports(text),
  });
}
