// The XML part of a report format: elements with their attributes, no text. It accepts namespaces,
// processing instructions and any element, and refuses a document type and everything that is not
// well formed. A prefix is dropped from an element's name, so a prefixed result is still seen.
import { UnreadableReport } from './types.ts';

export interface XmlElement {
  readonly name: string;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: readonly XmlElement[];
}

const maximumDepth = 256;
const startTag = /<([^\s<>/=!?'"&]+)/uy;
const attributePart = /\s+([^\s<>/=!?'"&]+)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/uy;
const tagEnd = /\s*(\/?)>/uy;
const endTag = /<\/([^\s<>/=!?'"&]+)\s*>/uy;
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

function decode(bytes: Uint8Array): string {
  let text: string;
  try {
    // A byte-order mark is dropped.
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return refuse('not UTF-8');
  }
  const encoding = /^<\?xml[^>]*?\sencoding\s*=\s*["']([^"']*)["']/u.exec(text)?.[1];
  if (
    encoding !== undefined &&
    !/^utf-?8$/iu.test(encoding) &&
    // Another encoding reads the same only while every byte is ASCII.
    bytes.some((byte) => byte > 0x7f)
  )
    refuse('not UTF-8');
  return text;
}

function value(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&([^;&]*);?/gu, (match, name: string) => {
    if (!match.endsWith(';')) refuse('not well formed');
    if (Object.hasOwn(predefined, name)) return predefined[name]!;
    const numeric = /^#(?:x([0-9A-Fa-f]{1,6})|([0-9]{1,7}))$/u.exec(name);
    const point = numeric ? parseInt(numeric[1] ?? numeric[2]!, numeric[1] ? 16 : 10) : -1;
    if (point < 0 || point > 0x10ffff) refuse('not well formed');
    return String.fromCodePoint(point);
  });
}

/** Reads one XML document into its root element. */
export function readXml(bytes: Uint8Array): XmlElement {
  const text = decode(bytes);
  type Open = {
    name: string;
    attributes: Map<string, string>;
    children: XmlElement[];
    tag: string;
  };
  const open: Open[] = [];
  let root: XmlElement | null = null;
  let at = 0;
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
    if (open.length === 0 && text.slice(at, next < 0 ? undefined : next).trim() !== '')
      refuse('not well formed');
    if (next < 0) break;
    at = next;
    if (text.startsWith('<!--', at)) skipPast('-->', at + 4);
    else if (text.startsWith('<?', at)) skipPast('?>', at + 2);
    else if (text.startsWith('<![CDATA[', at)) {
      if (open.length === 0) refuse('not well formed');
      skipPast(']]>', at + 9);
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
        attributes.set(found[1]!, value(found[2] ?? found[3]!));
      }
      const ended = match(tagEnd);
      if (!ended) refuse('not well formed');
      const tag = started[1]!;
      const element = { name: tag.slice(tag.indexOf(':') + 1), attributes, children: [], tag };
      if (open.length > 0) open.at(-1)!.children.push(element);
      else root = element;
      if (ended[1] === '') open.push(element);
    }
  }
  if (!root || open.length > 0) refuse('not well formed');
  return root;
}
