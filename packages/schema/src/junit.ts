// The JUnit XML reader (REQ-STACK-002): the minimum test result format, read exactly. A report is
// external input from a runner. Only the subset that Node's, Vitest's and Playwright's JUnit
// reporters write is accepted: an optional XML declaration, comments, the ten JUnit elements below,
// attributes, character data, CDATA sections and the five predefined and numeric character
// references. Anything else (a document type, a processing instruction, a namespace, an unknown
// element, mixed content in a structural element, an unknown reference) refuses the whole report:
// an unreadable report is never a result.

export type JUnitRefusalCode = 'invalid_xml' | 'invalid_report';
export class JUnitRefusal extends Error {
  readonly code: JUnitRefusalCode;
  constructor(code: JUnitRefusalCode) {
    super(code);
    this.name = 'JUnitRefusal';
    this.code = code;
  }
}
/**
 * `skipped_failure`: a case marked skipped that also carries a failure, as Node writes a failing
 * `todo` test; what it counts as is the runner's reading. Any other pair of marks refuses.
 */
export type JUnitOutcome = 'passed' | 'failed' | 'errored' | 'skipped' | 'skipped_failure';
/** One `<testcase>`, with the names of its enclosing `<testsuite>` elements, outermost first. */
export interface JUnitCase {
  readonly suites: readonly string[];
  readonly name: string;
  readonly classname: string | null;
  readonly file: string | null;
  readonly outcome: JUnitOutcome;
  /** The `type` attribute of the case's `<skipped>` element, `null` without one. */
  readonly skipType: string | null;
  /** The `name` and `value` of each `<property>` of the case, in order. */
  readonly properties: readonly (readonly [string, string])[];
  /** The text of the case's `<system-out>` elements, in order. */
  readonly output: readonly string[];
}
/** The counts a reporter wrote on one `<testsuite>`, `null` where it wrote none. */
export interface JUnitCounts {
  readonly tests: number | null;
  readonly failures: number | null;
  readonly errors: number | null;
  readonly skipped: number | null;
}
export interface JUnitReport {
  /** The number of `<testsuite>` elements. */
  readonly suites: number;
  readonly cases: readonly JUnitCase[];
  /**
   * The written counts of every `<testsuite>`, in document order; checked against the cases as
   * above, and left to a runner whose reporter writes them more exactly.
   */
  readonly suiteCounts: readonly JUnitCounts[];
}

/** 32 MiB of UTF-8, the supervisor's bound on one stream. */
export const maximumJUnitBytes = 32 * 1024 * 1024;
const maximumDepth = 64;

type ElementName =
  | 'testsuites'
  | 'testsuite'
  | 'testcase'
  | 'failure'
  | 'error'
  | 'skipped'
  | 'system-out'
  | 'system-err'
  | 'properties'
  | 'property';
/** Allowed children per element; `null` marks an element whose content is text only. */
const contentRules: ReadonlyMap<ElementName, ReadonlySet<ElementName> | null> = new Map<
  ElementName,
  ReadonlySet<ElementName> | null
>([
  ['testsuites', new Set<ElementName>(['testsuite', 'testcase'])],
  [
    'testsuite',
    new Set<ElementName>(['testsuite', 'testcase', 'properties', 'system-out', 'system-err']),
  ],
  [
    'testcase',
    new Set<ElementName>(['failure', 'error', 'skipped', 'system-out', 'system-err', 'properties']),
  ],
  ['properties', new Set<ElementName>(['property'])],
  ['property', new Set<ElementName>()],
  ['failure', null],
  ['error', null],
  ['skipped', null],
  ['system-out', null],
  ['system-err', null],
]);

interface Element {
  readonly name: ElementName;
  readonly attributes: ReadonlyMap<string, string>;
  readonly children: Element[];
  text: string;
}

const namePattern = /^[A-Za-z_][A-Za-z0-9_.-]*/u;
const characterReference = /^#(?:x([0-9A-Fa-f]{1,6})|([0-9]{1,7}))$/u;
const predefined: ReadonlyMap<string, string> = new Map([
  ['lt', '<'],
  ['gt', '>'],
  ['amp', '&'],
  ['quot', '"'],
  ['apos', "'"],
]);

function refuse(code: JUnitRefusalCode): never {
  throw new JUnitRefusal(code);
}

/** XML 1.0 characters; a C0 control other than tab, line feed and carriage return is not one. */
function isXmlCharacter(point: number): boolean {
  return (
    point === 0x9 ||
    point === 0xa ||
    point === 0xd ||
    (point >= 0x20 && point <= 0xd7ff) ||
    (point >= 0xe000 && point <= 0xfffd) ||
    (point >= 0x10000 && point <= 0x10ffff)
  );
}

function decodeReferences(raw: string): string {
  if (raw.includes('<')) refuse('invalid_xml');
  return raw.replace(/&([^;&]*);?/gu, (match, reference: string) => {
    if (!match.endsWith(';')) refuse('invalid_xml');
    const named = predefined.get(reference);
    if (named !== undefined) return named;
    const numeric = characterReference.exec(reference);
    if (!numeric) refuse('invalid_xml');
    const point = numeric[1] !== undefined ? parseInt(numeric[1], 16) : Number(numeric[2]);
    if (!isXmlCharacter(point)) refuse('invalid_xml');
    return String.fromCodePoint(point);
  });
}

class Cursor {
  readonly text: string;
  position = 0;
  constructor(text: string) {
    this.text = text;
  }
  startsWith(token: string): boolean {
    return this.text.startsWith(token, this.position);
  }
  /** Moves past `token`, which must come next. */
  expect(token: string): void {
    if (!this.startsWith(token)) refuse('invalid_xml');
    this.position += token.length;
  }
  /** The text up to the next `token`, which is consumed too. */
  until(token: string): string {
    const end = this.text.indexOf(token, this.position);
    if (end < 0) refuse('invalid_xml');
    const taken = this.text.slice(this.position, end);
    this.position = end + token.length;
    return taken;
  }
  skipSpace(): boolean {
    const start = this.position;
    while (this.position < this.text.length && /[ \t\r\n]/u.test(this.text[this.position]!))
      this.position += 1;
    return this.position > start;
  }
  name(): string {
    const found = namePattern.exec(this.text.slice(this.position, this.position + 256));
    if (!found) refuse('invalid_xml');
    this.position += found[0].length;
    return found[0];
  }
  done(): boolean {
    return this.position >= this.text.length;
  }
}

function readComment(cursor: Cursor): void {
  cursor.expect('<!--');
  const body = cursor.until('-->');
  if (body.includes('--') || body.endsWith('-')) refuse('invalid_xml');
}

/** Comments and white space between elements. */
function skipMisc(cursor: Cursor): void {
  for (;;) {
    cursor.skipSpace();
    if (cursor.startsWith('<!--')) readComment(cursor);
    else return;
  }
}

function readStartTag(cursor: Cursor): { element: Element; empty: boolean } {
  cursor.expect('<');
  const name = cursor.name();
  if (!contentRules.has(name as ElementName)) refuse('invalid_report');
  const attributes = new Map<string, string>();
  for (;;) {
    const spaced = cursor.skipSpace();
    if (cursor.startsWith('/>')) {
      cursor.expect('/>');
      return { element: element(name as ElementName, attributes), empty: true };
    }
    if (cursor.startsWith('>')) {
      cursor.expect('>');
      return { element: element(name as ElementName, attributes), empty: false };
    }
    if (!spaced) refuse('invalid_xml');
    const attribute = cursor.name();
    cursor.skipSpace();
    cursor.expect('=');
    cursor.skipSpace();
    const quote = cursor.startsWith('"')
      ? '"'
      : cursor.startsWith("'")
        ? "'"
        : refuse('invalid_xml');
    cursor.expect(quote);
    const value = decodeReferences(cursor.until(quote));
    if (attributes.has(attribute)) refuse('invalid_xml');
    // A namespace declaration would make the elements another vocabulary's: no namespaces at all.
    if (attribute === 'xmlns') refuse('invalid_xml');
    attributes.set(attribute, value);
  }
}

function element(name: ElementName, attributes: ReadonlyMap<string, string>): Element {
  return { name, attributes, children: [], text: '' };
}

/** Reads the content of `parent` up to and including its end tag. */
function readContent(cursor: Cursor, parent: Element, depth: number): void {
  if (depth > maximumDepth) refuse('invalid_report');
  const allowed = contentRules.get(parent.name)!;
  for (;;) {
    if (cursor.done()) refuse('invalid_xml');
    if (cursor.startsWith('</')) {
      cursor.expect('</');
      if (cursor.name() !== parent.name) refuse('invalid_xml');
      cursor.skipSpace();
      cursor.expect('>');
      return;
    }
    if (cursor.startsWith('<!--')) {
      readComment(cursor);
      continue;
    }
    if (cursor.startsWith('<![CDATA[')) {
      cursor.expect('<![CDATA[');
      const data = cursor.until(']]>');
      if (allowed !== null) refuse('invalid_report');
      parent.text += data;
      continue;
    }
    if (cursor.startsWith('<!') || cursor.startsWith('<?')) refuse('invalid_xml');
    if (cursor.startsWith('<')) {
      const { element: child, empty } = readStartTag(cursor);
      if (allowed === null || !allowed.has(child.name)) refuse('invalid_report');
      if (!empty) readContent(cursor, child, depth + 1);
      parent.children.push(child);
      continue;
    }
    const next = cursor.text.indexOf('<', cursor.position);
    const raw = cursor.text.slice(cursor.position, next < 0 ? undefined : next);
    cursor.position += raw.length;
    if (raw.includes(']]>')) refuse('invalid_xml');
    const decoded = decodeReferences(raw);
    if (allowed !== null) {
      if (decoded.trim() !== '') refuse('invalid_report');
    } else parent.text += decoded;
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  if (bytes.byteLength > maximumJUnitBytes) refuse('invalid_report');
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return refuse('invalid_xml');
  }
  for (const character of text)
    if (!isXmlCharacter(character.codePointAt(0)!)) refuse('invalid_xml');
  return text;
}

/**
 * The XML declaration as XML 1.0 defines it: lowercase names in their order, XML white space only,
 * version `1.0`, encoding UTF-8 (the encoding name is the one part matched without regard to case).
 */
const declarationPattern =
  /^<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(["'])1\.0\1(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*(["'])[Uu][Tt][Ff]-8\2)?(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(["'])(?:yes|no)\3)?[ \t\r\n]*$/u;

function readDeclaration(cursor: Cursor): void {
  if (!cursor.startsWith('<?xml')) return;
  if (!declarationPattern.test(cursor.until('?>'))) refuse('invalid_xml');
}

function attribute(element: Element, name: string): string | null {
  return element.attributes.get(name) ?? null;
}

function outcomeOf(testcase: Element): JUnitOutcome {
  const marks = testcase.children.filter((child) =>
    ['failure', 'error', 'skipped'].includes(child.name),
  );
  if (marks.filter((child) => child.name === 'skipped').length > 1) refuse('invalid_report');
  const kinds = new Set(marks.map((child) => child.name));
  if (attribute(testcase, 'failure') !== null) kinds.add('failure');
  if (kinds.size === 2 && kinds.has('skipped') && kinds.has('failure')) return 'skipped_failure';
  if (kinds.size > 1) refuse('invalid_report');
  if (kinds.has('failure')) return 'failed';
  if (kinds.has('error')) return 'errored';
  if (kinds.has('skipped')) return 'skipped';
  return 'passed';
}

function caseOf(testcase: Element, suites: readonly string[]): JUnitCase {
  const name = attribute(testcase, 'name');
  if (name === null || name === '') refuse('invalid_report');
  const skip = testcase.children.find((child) => child.name === 'skipped');
  const properties: (readonly [string, string])[] = [];
  for (const group of testcase.children.filter((child) => child.name === 'properties'))
    for (const property of group.children) {
      const key = attribute(property, 'name');
      if (key === null) refuse('invalid_report');
      properties.push([key, attribute(property, 'value') ?? '']);
    }
  return {
    suites,
    name,
    classname: attribute(testcase, 'classname'),
    file: attribute(testcase, 'file'),
    outcome: outcomeOf(testcase),
    skipType: skip === undefined ? null : attribute(skip, 'type'),
    properties,
    output: testcase.children
      .filter((child) => child.name === 'system-out')
      .map((child) => child.text),
  };
}

type CounterName = 'tests' | 'failures' | 'errors' | 'skipped' | 'disabled';
const counterPattern = /^(?:0|[1-9][0-9]{0,15})$/u;

/** A count the reporter wrote, `null` when absent; anything but a decimal count refuses. */
function counter(element: Element, name: CounterName): number | null {
  const value = attribute(element, name);
  if (value === null) return null;
  if (!counterPattern.test(value)) refuse('invalid_report');
  return Number(value);
}
const failingOutcomes: ReadonlySet<JUnitOutcome> = new Set<JUnitOutcome>([
  'failed',
  'errored',
  'skipped_failure',
]);
const skippedOutcomes: ReadonlySet<JUnitOutcome> = new Set<JUnitOutcome>([
  'skipped',
  'skipped_failure',
]);
function isFailingSuite(suite: Element): boolean {
  return (counter(suite, 'failures') ?? 0) + (counter(suite, 'errors') ?? 0) > 0;
}

/**
 * A suite's counts must agree with its own children, as Node, Vitest and Playwright write them:
 * `tests` is the number of its direct cases and suites; `failures` plus `errors` the number of those
 * that failed (a case with a failure, a suite with failures of its own); `skipped` at least its
 * skipped cases and at most `tests`; `disabled` 0. A report whose counts contradict its cases is no
 * report.
 */
function checkSuiteCounters(parent: Element, allowExtraSuiteTests: boolean): void {
  for (const suite of parent.children.filter((child) => child.name === 'testsuite')) {
    checkSuiteCounters(suite, allowExtraSuiteTests);
    const children = suite.children.filter(
      (child) => child.name === 'testcase' || child.name === 'testsuite',
    );
    const cases = children.filter((child) => child.name === 'testcase').map(outcomeOf);
    const failing =
      cases.filter((outcome) => failingOutcomes.has(outcome)).length +
      children.filter((child) => child.name === 'testsuite' && isFailingSuite(child)).length;
    const skipped = cases.filter((outcome) => skippedOutcomes.has(outcome)).length;
    const tests = counter(suite, 'tests');
    const failures = counter(suite, 'failures');
    const errors = counter(suite, 'errors');
    const skips = counter(suite, 'skipped');
    const disabled = counter(suite, 'disabled');
    if (
      tests !== null &&
      (allowExtraSuiteTests ? tests < children.length : tests !== children.length)
    )
      refuse('invalid_report');
    if ((failures !== null || errors !== null) && (failures ?? 0) + (errors ?? 0) !== failing)
      refuse('invalid_report');
    if (skips !== null && (skips < skipped || skips > children.length)) refuse('invalid_report');
    if (disabled !== null && disabled !== 0) refuse('invalid_report');
  }
}

/** The root's counts, where a reporter writes them, are totals over every case of the report. */
function checkRootCounters(root: Element): void {
  const outcomes: JUnitOutcome[] = [];
  const collect = (parent: Element): void => {
    for (const child of parent.children)
      if (child.name === 'testcase') outcomes.push(outcomeOf(child));
      else if (child.name === 'testsuite') collect(child);
  };
  collect(root);
  const tests = counter(root, 'tests');
  const failures = counter(root, 'failures');
  const errors = counter(root, 'errors');
  const skipped = counter(root, 'skipped');
  const disabled = counter(root, 'disabled');
  const failing = outcomes.filter((outcome) => failingOutcomes.has(outcome)).length;
  const skips = outcomes.filter((outcome) => skippedOutcomes.has(outcome)).length;
  if (tests !== null && tests !== outcomes.length) refuse('invalid_report');
  if ((failures !== null || errors !== null) && (failures ?? 0) + (errors ?? 0) !== failing)
    refuse('invalid_report');
  if (skipped !== null && skipped !== skips) refuse('invalid_report');
  if (disabled !== null && disabled !== 0) refuse('invalid_report');
}

export interface ReadJUnitOptions {
  /**
   * Permit `<testsuite tests="...">` to exceed its `<testcase>` count (pytest 9's built-in
   * subtests plugin counts passing `unittest.TestCase.subTest` calls in `tests` without emitting
   * extra `<testcase>` elements). Callers that enable this must verify case completeness against
   * an independent listing.
   */
  readonly allowExtraSuiteTests?: boolean;
}

/**
 * Reads a JUnit XML report from its exact bytes. Refuses `invalid_xml` for text that is not
 * well-formed in the accepted subset, `invalid_report` for a well-formed document that is not a
 * JUnit report of this shape.
 */
export function readJUnit(bytes: Uint8Array, options: ReadJUnitOptions = {}): JUnitReport {
  const cursor = new Cursor(decodeUtf8(bytes));
  readDeclaration(cursor);
  skipMisc(cursor);
  const { element: root, empty } = readStartTag(cursor);
  if (root.name !== 'testsuites') refuse('invalid_report');
  if (!empty) readContent(cursor, root, 1);
  skipMisc(cursor);
  if (!cursor.done()) refuse('invalid_xml');
  checkRootCounters(root);
  checkSuiteCounters(root, options.allowExtraSuiteTests === true);
  const cases: JUnitCase[] = [];
  const suiteCounts: JUnitCounts[] = [];
  let suites = 0;
  const visit = (parent: Element, names: readonly string[]): void => {
    for (const child of parent.children) {
      if (child.name === 'testcase') cases.push(caseOf(child, names));
      else if (child.name === 'testsuite') {
        suites += 1;
        suiteCounts.push({
          tests: counter(child, 'tests'),
          failures: counter(child, 'failures'),
          errors: counter(child, 'errors'),
          skipped: counter(child, 'skipped'),
        });
        const name = attribute(child, 'name');
        if (name === null) refuse('invalid_report');
        visit(child, [...names, name]);
      }
    }
  };
  visit(root, []);
  return { suites, cases, suiteCounts };
}
