import { HookBlocked } from '../.githooks/lib/process.ts';

const TEXT_ATTRIBUTES = new Set(['href', 'src', 'alt', 'title']);
const VOID = new Set(['area', 'br', 'col', 'hr', 'img', 'input', 'source', 'wbr']);
const BLOCK = new Set(
  'address article aside blockquote br caption dd details div dl dt figcaption figure h1 h2 h3 h4 h5 h6 hr li ol p pre section summary table td th tr ul'.split(
    ' ',
  ),
);
const INLINE = new Set(
  'a abbr b bdi bdo cite code del dfn em g g-emoji i ins kbd label mark path picture q rp rt ruby s samp small span strike strong sub sup svg time tt u var'.split(
    ' ',
  ),
);
const OTHER = new Set(['thead', 'tbody', 'tfoot', 'colgroup']);
const ESCAPES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
]);
const INVISIBLE = /[\u00AD\u180E\u200B-\u200F\u2060-\u2064\uFEFF]/g;

function unexpected(): never {
  throw new HookBlocked('unexpected Markdown render response');
}

function decode(value: string): string {
  // Match the serialized reference once. An escaped ampersand can introduce literal text.
  return value.replace(
    /&(?:#(x[\da-fA-F]+|\d+)|([A-Za-z][A-Za-z0-9]*));|&(?=#)/g,
    (_match, numeric: string | undefined, named: string | undefined) => {
      if (named) return ESCAPES.get(named) ?? unexpected();
      if (!numeric) return unexpected();
      const point = numeric.startsWith('x') ? parseInt(numeric.slice(1), 16) : Number(numeric);
      if (point === 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff)) unexpected();
      return String.fromCodePoint(point);
    },
  );
}

/** Read a serialized HTML fragment from the renderer, consuming every byte or refusing it. */
export function renderedText(html: string, source: string): string {
  const tokens = /([^<]+)|<!--((?:(?!--)[\s\S])*)-->|<\/([A-Za-z][\w-]*)\s*>|<([A-Za-z][\w-]*)/gy;
  const attribute = /\s+([A-Za-z_:][\w:.-]*)(?:="([^"]*)"|='([^']*)')?/gy;
  const endTag = /\s*(\/?)>/gy;
  const stack: string[] = [];
  const values: string[] = [];
  const visible: string[] = [];
  let sawElement = false;
  let offset = 0;
  while (offset < html.length) {
    tokens.lastIndex = offset;
    const token = tokens.exec(html);
    if (!token) unexpected();
    offset = tokens.lastIndex;
    const [, text, comment, closing, opening] = token;
    if (text !== undefined) {
      if (stack.length === 0 && text.trim()) unexpected();
      const value = decode(text);
      visible.push(value);
      values.push(value);
      continue;
    }
    if (comment !== undefined) continue;
    const tag = (closing ?? opening ?? '').toLowerCase();
    if (BLOCK.has(tag)) visible.push('\n');
    if (closing) {
      if (stack.pop() !== tag) unexpected();
      continue;
    }
    if (!BLOCK.has(tag) && !INLINE.has(tag) && !VOID.has(tag) && !OTHER.has(tag)) unexpected();
    sawElement = true;
    const names = new Set<string>();
    attribute.lastIndex = offset;
    let match;
    while ((match = attribute.exec(html))) {
      const name = (match[1] ?? '').toLowerCase();
      if (names.has(name)) unexpected();
      names.add(name);
      const value = decode(match[2] ?? match[3] ?? '');
      if (TEXT_ATTRIBUTES.has(name)) values.push(value);
      offset = attribute.lastIndex;
    }
    endTag.lastIndex = offset;
    const end = endTag.exec(html);
    if (!end) unexpected();
    offset = endTag.lastIndex;
    if (!VOID.has(tag)) {
      if (!end[1]) stack.push(tag);
      else if (!['path', 'g', 'svg'].includes(tag)) unexpected();
    }
  }
  if (stack.length || (!sawElement && source.trim())) unexpected();
  return [visible.join(''), ...values].join('\n').replace(INVISIBLE, '');
}

export function renderBody(response: string): string {
  const boundary = /\r?\n\r?\n/.exec(response);
  if (!boundary) unexpected();
  const headers = response.slice(0, boundary.index).split(/\r?\n/);
  if (!/^HTTP\/[\d.]+ 200(?: |$)/.test(headers.shift() ?? '')) unexpected();
  const types = headers.filter((header) => /^content-type:/i.test(header));
  if (types.length !== 1 || !/^content-type:\s*text\/html(?:\s*;.*)?$/i.test(types[0] ?? ''))
    unexpected();
  return response.slice(boundary.index + boundary[0].length);
}
