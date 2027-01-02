// The XML part of a report format: elements, attributes, and bounded text/CDATA. It accepts
// namespaces, processing instructions and any element, and refuses a document type and everything
// that is not well formed. A prefix is dropped from an element's name, so a prefixed result is
// still seen.
import { controlStandIns } from '@temrax/schema/junit';
import { UnreadableReport } from './types.ts';

export interface XmlElement {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: readonly XmlElement[];
  readonly text: string;
}

const maximumDepth = 256;
const maximumElementText = 8192;
const space = '[ \\t\\r\\n]';
// The names of XML 1.0, fifth edition: its productions NameStartChar and NameChar.
const nameStart =
  ':A-Z_a-z\\u{c0}-\\u{d6}\\u{d8}-\\u{f6}\\u{f8}-\\u{2ff}\\u{370}-\\u{37d}\\u{37f}-\\u{1fff}' +
  '\\u{200c}\\u{200d}\\u{2070}-\\u{218f}\\u{2c00}-\\u{2fef}\\u{3001}-\\u{d7ff}' +
  '\\u{f900}-\\u{fdcf}\\u{fdf0}-\\u{fffd}\\u{10000}-\\u{effff}';
const name = `[${nameStart}][${nameStart}\\-.0-9\\u{b7}\\u{300}-\\u{36f}\\u{203f}\\u{2040}]*`;
const startTag = new RegExp(`<(${name})`, 'uy');
const attributePart = new RegExp(
  `${space}+(${name})${space}*=${space}*(?:"([^"<]*)"|'([^'<]*)')`,
  'uy',
);
const tagEnd = new RegExp(`${space}*(/?)>`, 'uy');
const endTag = new RegExp(`</(${name})${space}*>`, 'uy');
const instruction = new RegExp(`<\\?(?![Xx][Mm][Ll][ \\t\\r\\n?])${name}(?=${space}|\\?>)`, 'uy');
const declaration = new RegExp(
  `<\\?xml${space}+version${space}*=${space}*(["'])1\\.[0-9]+\\1` +
    `(?:${space}+encoding${space}*=${space}*(["'])([A-Za-z][\\w.\\-]*)\\2)?` +
    `(?:${space}+standalone${space}*=${space}*(["'])(?:yes|no)\\4)?${space}*\\?>`,
  'uy',
);
// What XML 1.0 allows in no place, not even as a reference. A C0 control gets a stand-in first.
const noCharacter = /[^\t\n\r\u{20}-\u{d7ff}\u{e000}-\u{fffd}\u{10000}-\u{10ffff}]/u;
const predefined: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

function refuse(why: string): never {
  throw new UnreadableReport(why);
}

function decode(bytes: Uint8Array) {
  let text: string;
  try {
    // A byte-order mark is dropped.
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return refuse('not UTF-8');
  }
  const standIns = controlStandIns(text);
  text = standIns(text);
  if (noCharacter.test(text)) refuse('not well formed');
  return { text, standIns };
}

/** The length of the XML declaration, 0 without one. */
function declared(text: string, bytes: Uint8Array): number {
  if (!/^<\?xml[ \t\r\n?]/u.test(text)) return 0;
  declaration.lastIndex = 0;
  const encoding = (declaration.exec(text) ?? refuse('not well formed'))[3];
  // Another encoding reads the same only while every byte is ASCII.
  if (encoding !== undefined && !/^utf-?8$/iu.test(encoding) && bytes.some((byte) => byte > 0x7f))
    refuse('not UTF-8');
  return declaration.lastIndex;
}

/** Text or an attribute value with its references resolved. */
function value(raw: string, standIns: (text: string) => string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&([^;&]*);?/gu, (match, name: string) => {
    if (!match.endsWith(';')) refuse('not well formed');
    if (Object.hasOwn(predefined, name)) return predefined[name]!;
    const numeric = /^#(?:x([0-9A-Fa-f]+)|([0-9]+))$/u.exec(name);
    const point = numeric ? parseInt(numeric[1] ?? numeric[2]!, numeric[1] ? 16 : 10) : -1;
    if (point < 0 || point > 0x10ffff) refuse('not well formed');
    const character = standIns(String.fromCodePoint(point));
    return noCharacter.test(character) ? refuse('not well formed') : character;
  });
}

/** Reads one XML document into its root element. */
export function readXml(bytes: Uint8Array): XmlElement {
  const { text, standIns } = decode(bytes);
  type Open = {
    name: string;
    attributes: Map<string, string>;
    children: XmlElement[];
    text: string;
    tag: string;
  };
  const open: Open[] = [];
  let root: XmlElement | null = null;
  let at = declared(text, bytes);
  const appendText = (chunk: string) => {
    const current = open.at(-1);
    if (!current || chunk.length === 0 || current.text.length >= maximumElementText) return;
    current.text += chunk.slice(0, maximumElementText - current.text.length);
  };
  const match = (pattern: RegExp) => {
    pattern.lastIndex = at;
    const found = pattern.exec(text);
    if (found) at = pattern.lastIndex;
    return found;
  };
  const skipPast = (end: string, from: number) => {
    const found = text.indexOf(end, from);
    if (found < 0) refuse('not well formed');
    at = found + end.length;
  };
  while (at < text.length) {
    const next = text.indexOf('<', at);
    const between = text.slice(at, next < 0 ? undefined : next);
    if (open.length === 0 ? /[^ \t\r\n]/u.test(between) : between.includes(']]>'))
      refuse('not well formed');
    appendText(value(between, standIns));
    if (next < 0) break;
    at = next;
    if (text.startsWith('<!--', at)) {
      skipPast('--', at + 4);
      if (text[at] !== '>') refuse('not well formed');
      at += 1;
    } else if (text.startsWith('<?', at)) {
      if (!match(instruction)) refuse('not well formed');
      skipPast('?>', at);
    } else if (text.startsWith('<![CDATA[', at)) {
      if (open.length === 0) refuse('not well formed');
      const start = at + 9;
      skipPast(']]>', start);
      appendText(text.slice(start, at - 3));
    } else if (text.startsWith('</', at)) {
      const closed = match(endTag);
      if (!closed || open.pop()?.tag !== closed[1]) refuse('not well formed');
    } else {
      // A document type is refused here: `<!` begins no element.
      const started = match(startTag);
      if (!started || (open.length === 0 && root) || open.length >= maximumDepth)
        refuse('not well formed');
      const attributes = new Map<string, string>();
      for (let found = match(attributePart); found; found = match(attributePart)) {
        if (attributes.has(found[1]!)) refuse('not well formed');
        attributes.set(found[1]!, value(found[2] ?? found[3]!, standIns));
      }
      const ended = match(tagEnd);
      if (!ended) refuse('not well formed');
      const tag = started[1]!;
      const element: Open = {
        name: tag.slice(tag.indexOf(':') + 1),
        attributes,
        children: [],
        text: '',
        tag,
      };
      if (open.length > 0) open.at(-1)!.children.push(element);
      else root = element;
      if (ended[1] === '') open.push(element);
    }
  }
  if (!root || open.length > 0) refuse('not well formed');
  return root;
}
