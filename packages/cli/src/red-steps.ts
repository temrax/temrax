// The failed steps of a run for its answer, and the steps that passed only on their second attempt:
// the first failed tests by name and the file with the whole report. Both come from the private
// evidence store; a report that cannot be read back leaves them out and changes no verdict. Project
// test commands have an answer of their own.
import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { readJUnit, type JUnitCase } from '@temrax/schema/junit';
import { parseVerifyRecord, type StepBody } from '@temrax/schema/verify';
import {
  type Attempt,
  localEvidenceStore,
  readExecutionRecord,
  type Verification,
} from '@temrax/verify';
import { shown, type CommandAnswer } from './commands/answer.ts';
import { cures, mayNeedEnvironment } from './cures.ts';

export interface VerifiedCases {
  readonly passed: number;
  readonly skipped: number;
}

const MAX_ENV_SCAN_BYTES = 64 * 1024 * 1024;
const XML_FAILED_STATES = new Set([
  'fail',
  'failed',
  'failure',
  'error',
  'errored',
  'broken',
  'timeout',
]);
const JUNIT_FAILURE_TAGS = new Set(['failure', 'error', 'rerunfailure', 'rerunerror']);
const XML_PREDEFINED: Readonly<Record<string, string>> = {
  lt: '<',
  gt: '>',
  amp: '&',
  quot: '"',
  apos: "'",
};

function decodeXmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw;
  return raw.replace(/&([^;&\s]{1,16});/gu, (match, name: string) => {
    if (Object.hasOwn(XML_PREDEFINED, name)) return XML_PREDEFINED[name]!;
    const numeric = /^#(?:x([0-9A-Fa-f]{1,6})|([0-9]{1,7}))$/u.exec(name);
    if (!numeric) return match;
    const point = parseInt(numeric[1] ?? numeric[2]!, numeric[1] ? 16 : 10);
    return point >= 0 && point <= 0x10ffff ? String.fromCodePoint(point) : match;
  });
}

function parseXmlAttrs(raw: string): Map<string, string> {
  const attrs = new Map<string, string>();
  const pattern = /([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  for (let match = pattern.exec(raw); match !== null; match = pattern.exec(raw)) {
    const key = match[1]!.slice(match[1]!.indexOf(':') + 1).toLowerCase();
    attrs.set(key, decodeXmlEntities(match[2] ?? match[3] ?? ''));
  }
  return attrs;
}

type XmlToken =
  | { readonly kind: 'open' | 'self'; readonly name: string; readonly attrs: Map<string, string> }
  | { readonly kind: 'close'; readonly name: string }
  | { readonly kind: 'text'; readonly text: string };

function tokenizeXml(text: string): readonly XmlToken[] {
  const tokens: XmlToken[] = [];
  let at = 0;
  while (at < text.length) {
    const next = text.indexOf('<', at);
    if (next < 0) {
      if (at < text.length) tokens.push({ kind: 'text', text: decodeXmlEntities(text.slice(at)) });
      break;
    }
    if (next > at) tokens.push({ kind: 'text', text: decodeXmlEntities(text.slice(at, next)) });
    if (text.startsWith('<!--', next)) {
      const end = text.indexOf('-->', next + 4);
      at = end < 0 ? text.length : end + 3;
    } else if (text.startsWith('<![CDATA[', next)) {
      const end = text.indexOf(']]>', next + 9);
      const data = end < 0 ? text.slice(next + 9) : text.slice(next + 9, end);
      tokens.push({ kind: 'text', text: data });
      at = end < 0 ? text.length : end + 3;
    } else if (text.startsWith('<?', next)) {
      const end = text.indexOf('?>', next + 2);
      at = end < 0 ? text.length : end + 2;
    } else if (text.startsWith('</', next)) {
      const end = text.indexOf('>', next + 2);
      if (end < 0) break;
      const rawName = text.slice(next + 2, end).trim();
      tokens.push({ kind: 'close', name: rawName.slice(rawName.indexOf(':') + 1).toLowerCase() });
      at = end + 1;
    } else {
      let end = -1;
      let quote: '"' | "'" | null = null;
      for (let idx = next + 1; idx < text.length; idx += 1) {
        const ch = text[idx]!;
        if (quote !== null) {
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '>') {
          end = idx;
          break;
        }
      }
      if (end < 0) break;
      const inside = text.slice(next + 1, end);
      const self = inside.endsWith('/');
      const body = (self ? inside.slice(0, -1) : inside).trim();
      const space = body.search(/[\s/]/u);
      const rawName = space < 0 ? body : body.slice(0, space);
      const attrPart = space < 0 ? '' : body.slice(space);
      if (/^[A-Za-z_][\w:.-]*$/u.test(rawName)) {
        tokens.push({
          kind: self ? 'self' : 'open',
          name: rawName.slice(rawName.indexOf(':') + 1).toLowerCase(),
          attrs: parseXmlAttrs(attrPart),
        });
      }
      at = end + 1;
    }
  }
  return tokens;
}

function extractXmlFailures(text: string): string | null {
  const tokens = tokenizeXml(text);
  const root = tokens.find((token) => token.kind === 'open' || token.kind === 'self');
  if (!root || (root.kind !== 'open' && root.kind !== 'self')) return null;

  const isCompleteRoot = () => {
    if (root.kind === 'self') return true;
    let depth = 0;
    let closed = false;
    for (const token of tokens) {
      if (token.kind === 'open' && token.name === root.name) depth += 1;
      else if (token.kind === 'close' && token.name === root.name) {
        depth -= 1;
        if (depth === 0) closed = true;
      }
    }
    return closed && depth === 0;
  };

  if (root.name === 'testsuites' || root.name === 'testsuite') {
    if (!isCompleteRoot()) return '';
    const out: string[] = [];
    let inCase = false;
    let caseFailed = false;
    let caseParts: string[] = [];
    let captureTag: string | null = null;
    for (const token of tokens) {
      if ((token.kind === 'open' || token.kind === 'self') && token.name === 'testcase') {
        const failureAttr = token.attrs.get('failure');
        const state = [token.attrs.get('status') ?? '', token.attrs.get('result') ?? ''].map((v) =>
          v.toLowerCase().replace(/[\s_-]/gu, ''),
        );
        const failedHere =
          failureAttr !== undefined || state.some((value) => XML_FAILED_STATES.has(value));
        if (token.kind === 'self') {
          if (failedHere && failureAttr) out.push(failureAttr);
          continue;
        }
        inCase = true;
        caseFailed = failedHere;
        caseParts = failureAttr ? [failureAttr] : [];
        captureTag = null;
        continue;
      }
      if (!inCase) continue;
      if (token.kind === 'close' && token.name === 'testcase') {
        if (caseFailed) appendAll(out, caseParts);
        inCase = false;
        caseFailed = false;
        caseParts = [];
        captureTag = null;
        continue;
      }
      if (token.kind === 'open' || token.kind === 'self') {
        if (JUNIT_FAILURE_TAGS.has(token.name)) {
          caseFailed = true;
          const message = token.attrs.get('message');
          const type = token.attrs.get('type');
          if (type) caseParts.push(type);
          if (message) caseParts.push(message);
          if (token.kind === 'open') captureTag = token.name;
        } else if (
          token.kind === 'open' &&
          (token.name === 'system-err' || token.name === 'system-out')
        ) {
          captureTag = token.name;
        }
      } else if (token.kind === 'close' && token.name === captureTag) {
        captureTag = null;
      } else if (token.kind === 'text' && captureTag !== null && token.text.trim()) {
        caseParts.push(token.text);
      }
    }
    return out.join('\n');
  }

  if (root.name === 'testrun') {
    if (!isCompleteRoot()) return '';
    const out: string[] = [];
    let inFailedResult = false;
    let captureTag: string | null = null;
    for (const token of tokens) {
      if ((token.kind === 'open' || token.kind === 'self') && token.name === 'unittestresult') {
        inFailedResult =
          token.kind === 'open' && token.attrs.get('outcome')?.toLowerCase() === 'failed';
        captureTag = null;
        continue;
      }
      if (!inFailedResult) continue;
      if (token.kind === 'close' && token.name === 'unittestresult') {
        inFailedResult = false;
        captureTag = null;
        continue;
      }
      if (
        token.kind === 'open' &&
        (token.name === 'message' ||
          token.name === 'stacktrace' ||
          token.name === 'stderr' ||
          token.name === 'stdout')
      ) {
        captureTag = token.name;
      } else if (token.kind === 'close' && token.name === captureTag) {
        captureTag = null;
      } else if (token.kind === 'text' && captureTag !== null && token.text.trim()) {
        out.push(token.text);
      }
    }
    return out.join('\n');
  }
  return null;
}

function collectPlaywrightFailures(suites: readonly unknown[], out: string[]): void {
  for (const suite of suites) {
    if (!suite || typeof suite !== 'object') continue;
    const record = suite as Record<string, unknown>;
    if (Array.isArray(record['suites'])) collectPlaywrightFailures(record['suites'], out);
    if (!Array.isArray(record['specs'])) continue;
    for (const spec of record['specs']) {
      if (!spec || typeof spec !== 'object') continue;
      const tests = (spec as Record<string, unknown>)['tests'];
      if (!Array.isArray(tests)) continue;
      for (const testEntry of tests) {
        if (!testEntry || typeof testEntry !== 'object') continue;
        const results = (testEntry as Record<string, unknown>)['results'];
        if (!Array.isArray(results)) continue;
        for (const result of results) {
          if (!result || typeof result !== 'object') continue;
          const r = result as Record<string, unknown>;
          if (
            r['status'] !== 'failed' &&
            r['status'] !== 'timedOut' &&
            r['status'] !== 'interrupted'
          )
            continue;
          const error = r['error'];
          if (error && typeof error === 'object') {
            const e = error as Record<string, unknown>;
            if (typeof e['message'] === 'string') out.push(e['message']);
            if (typeof e['stack'] === 'string') out.push(e['stack']);
          }
          if (Array.isArray(r['errors'])) {
            for (const item of r['errors']) {
              if (!item || typeof item !== 'object') continue;
              const e = item as Record<string, unknown>;
              if (typeof e['message'] === 'string') out.push(e['message']);
              if (typeof e['stack'] === 'string') out.push(e['stack']);
            }
          }
          if (Array.isArray(r['stderr'])) {
            for (const chunk of r['stderr']) {
              if (typeof chunk === 'string') out.push(chunk);
              else if (
                chunk &&
                typeof chunk === 'object' &&
                typeof (chunk as Record<string, unknown>)['text'] === 'string'
              )
                out.push((chunk as Record<string, unknown>)['text'] as string);
            }
          }
        }
      }
    }
  }
}

function appendAll(target: string[], items: readonly string[]): void {
  for (const item of items) target.push(item);
}

const STRUCTURED_JSON_MARKER =
  /"(?:testResults|assertionResults|failureMessages|suites|numFailedTests|numPassedTests)"\s*:/u;
const STRUCTURED_XML_MARKER = /<(?:testsuites?|testsuite|testcase|TestRun|UnitTestResult)\b/iu;
const RETAINED_TRUNCATION_NOTICE = /^\[\d+ earlier bytes are left out\]\r?\n/u;

function extractGoJsonFailures(
  text: string,
  truncated: boolean,
  headTruncated: boolean,
): string | null {
  const allLines = text.split('\n');
  const usableLines = truncated ? allLines.slice(0, -1) : allLines;
  const currentOutputs = new Map<string, string[]>();
  const buildOutputs = new Map<string, string[]>();
  const failedOutputs: string[] = [];
  let sawGoEvent = false;
  for (const raw of usableLines) {
    const line = raw.trim();
    if (!line.startsWith('{')) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const event = parsed as Record<string, unknown>;
    const action = event['Action'];
    if (typeof action !== 'string') continue;
    const pkg = typeof event['Package'] === 'string' ? event['Package'] : null;
    const imp = typeof event['ImportPath'] === 'string' ? event['ImportPath'] : null;
    if (pkg === null && imp === null) continue;
    sawGoEvent = true;
    if (truncated || headTruncated) return '';
    const testName = typeof event['Test'] === 'string' ? event['Test'] : '';
    const output = typeof event['Output'] === 'string' ? event['Output'] : null;
    if (action === 'build-output' && imp !== null && output !== null) {
      const list = buildOutputs.get(imp) ?? [];
      list.push(output);
      buildOutputs.set(imp, list);
    } else if (action === 'build-fail' && imp !== null) {
      const list = buildOutputs.get(imp);
      if (list !== undefined) {
        appendAll(failedOutputs, list);
        buildOutputs.delete(imp);
      }
    } else if (pkg !== null) {
      const key = `${pkg}\0${testName}`;
      if (action === 'run') {
        currentOutputs.set(key, []);
      } else if (action === 'output' && output !== null) {
        const list = currentOutputs.get(key) ?? [];
        list.push(output);
        currentOutputs.set(key, list);
      } else if (action === 'fail') {
        const list = currentOutputs.get(key);
        if (list !== undefined) {
          appendAll(failedOutputs, list);
          currentOutputs.delete(key);
        }
      } else if (action === 'pass' || action === 'skip') {
        currentOutputs.delete(key);
      }
    }
  }
  if (!sawGoEvent) return null;
  return failedOutputs.join('');
}

function extractJsonFailures(
  text: string,
  truncated: boolean,
  headTruncated: boolean,
): string | null {
  if (!truncated && !headTruncated) {
    try {
      const doc: unknown = JSON.parse(text);
      if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
      const record = doc as Record<string, unknown>;
      if (Array.isArray(record['testResults'])) {
        const out: string[] = [];
        for (const suite of record['testResults']) {
          if (!suite || typeof suite !== 'object') continue;
          const s = suite as Record<string, unknown>;
          let hadAssertionFailure = false;
          if (Array.isArray(s['assertionResults'])) {
            for (const assertion of s['assertionResults']) {
              if (!assertion || typeof assertion !== 'object') continue;
              const a = assertion as Record<string, unknown>;
              if (a['status'] !== 'failed') continue;
              hadAssertionFailure = true;
              if (Array.isArray(a['failureMessages'])) {
                for (const msg of a['failureMessages']) {
                  if (typeof msg === 'string') out.push(msg);
                }
              }
            }
          }
          if (
            !hadAssertionFailure &&
            s['status'] === 'failed' &&
            typeof s['message'] === 'string'
          ) {
            out.push(s['message']);
          }
        }
        return out.join('\n');
      }
      if (Array.isArray(record['suites'])) {
        const out: string[] = [];
        collectPlaywrightFailures(record['suites'], out);
        return out.join('\n');
      }
    } catch {
      // Try Go JSON lines below.
    }
  }

  const go = extractGoJsonFailures(text, truncated, headTruncated);
  if (go !== null) return go;
  return STRUCTURED_JSON_MARKER.test(text) ? '' : null;
}

/**
 * Extracts failure-only text from structured test reports (JUnit XML, TRX, Jest JSON,
 * Playwright JSON, Go test JSON). Returns `null` when the input is unstructured log output,
 * and `''` when a structured report is truncated or incomplete so passing cases are never scanned.
 */
function extractFailureText(text: string, truncated: boolean): string | null {
  const headTruncated = RETAINED_TRUNCATION_NOTICE.test(text);
  const body = headTruncated ? text.replace(RETAINED_TRUNCATION_NOTICE, '') : text;
  const trimmed = body.trimStart();
  if (trimmed.startsWith('<')) {
    if (STRUCTURED_XML_MARKER.test(trimmed)) {
      if (truncated || headTruncated) return '';
      return extractXmlFailures(trimmed) ?? '';
    }
    if (!truncated && !headTruncated) {
      const xml = extractXmlFailures(trimmed);
      if (xml !== null) return xml;
    }
  }
  if (trimmed.startsWith('{')) return extractJsonFailures(trimmed, truncated, headTruncated);
  // A retained-output truncation banner or leading non-JSON stderr line can precede structured
  // Go JSON events or truncated structured XML/JSON fragments; never fall back to scanning them.
  const go = extractGoJsonFailures(body, truncated, headTruncated);
  if (go !== null) return go;
  if (headTruncated && (STRUCTURED_XML_MARKER.test(body) || STRUCTURED_JSON_MARKER.test(body)))
    return '';
  return null;
}

function readBoundedFile(
  file: string,
  maxBytes = MAX_ENV_SCAN_BYTES,
): { readonly text: string; readonly truncated: boolean } | null {
  let fd: number | null = null;
  try {
    fd = openSync(file, 'r');
    const size = fstatSync(fd).size;
    const truncated = size > maxBytes;
    const toRead = Math.min(size, maxBytes);
    if (toRead === 0) return { text: '', truncated: false };
    const buffer = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const chunk = readSync(fd, buffer, offset, toRead - offset, offset);
      if (chunk === 0) break;
      offset += chunk;
    }
    return { text: buffer.subarray(0, offset).toString('utf8'), truncated };
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Reads stored report or output files safely and checks whether any failed case looks env-dependent. */
export function failuresMayNeedEnvironment(files: readonly string[]): boolean {
  for (const file of files) {
    const read = readBoundedFile(file);
    if (read === null) continue;
    const failureText = extractFailureText(read.text, read.truncated);
    const target = failureText ?? read.text;
    if (target.length > 0 && mayNeedEnvironment(target)) return true;
  }
  return false;
}

/**
 * Checks whether any failed command looks env-dependent, preferring structured report failure
 * messages over raw stdout/stderr so passing test names in logs never trigger a false hint.
 */
export function commandFailuresMayNeedEnvironment(commands: readonly CommandAnswer[]): boolean {
  for (const entry of commands) {
    if (entry.failed.length === 0) {
      if (
        entry.exit !== 0 &&
        entry.output !== undefined &&
        failuresMayNeedEnvironment([entry.output])
      )
        return true;
      continue;
    }
    let sawReportDetails = false;
    for (const report of entry.reports ?? []) {
      const read = readBoundedFile(report);
      if (read === null) continue;
      const extracted = extractFailureText(read.text, read.truncated);
      if (extracted !== null) {
        sawReportDetails = true;
        if (extracted.length > 0 && mayNeedEnvironment(extracted)) return true;
        continue;
      }
      if (read.text.trim().length > 0) {
        sawReportDetails = true;
        if (mayNeedEnvironment(read.text)) return true;
      }
    }
    if (!sawReportDetails && entry.output !== undefined) {
      if (failuresMayNeedEnvironment([entry.output])) return true;
    }
  }
  return false;
}

/** Sums passed and skipped test cases from a stored green record for reuse messages. */
export async function greenCaseCounts(
  evidence: string,
  greenDigest: string,
): Promise<VerifiedCases | null> {
  try {
    const store = localEvidenceStore(evidence);
    const rawGreen = await store.get(greenDigest);
    if (rawGreen === null) return null;
    const green = parseVerifyRecord(
      new TextDecoder('utf-8', { fatal: true }).decode(rawGreen),
      'green-record',
    );
    let passed = 0;
    let skipped = 0;
    let counted = false;
    for (const entry of green.steps) {
      let digest: string | null = entry.record;
      for (let hop = 0; hop < 8 && digest !== null; hop += 1) {
        const rawStep = await store.get(digest);
        if (rawStep === null) break;
        const step = parseVerifyRecord(
          new TextDecoder('utf-8', { fatal: true }).decode(rawStep),
          'step-record',
        );
        if (step.origin === 'fresh') {
          if (step.receipt.cases !== null) {
            passed += step.receipt.cases.passed;
            skipped += step.receipt.cases.skipped;
            counted = true;
          }
          break;
        }
        digest = step.original.record;
      }
    }
    return counted ? { passed, skipped } : null;
  } catch {
    return null;
  }
}

export interface RedStep {
  readonly step: string;
  readonly failed: readonly string[];
  readonly globalSetup?: true;
  /** The stored report with the messages of the failed tests. */
  readonly details?: string;
}

/** Node names a case by its enclosing suites; the other runners name its file in `classname`. */
const nameOf = (runner: string | null, { suites, classname, name }: JUnitCase) =>
  runner === 'node' ? [...suites, name].join(' > ') : classname ? `${classname} ${name}` : name;

const records = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value)
    ? value.filter((entry) => entry !== null && typeof entry === 'object' && !Array.isArray(entry))
    : [];

function playwrightFailures(report: Uint8Array): Pick<RedStep, 'failed' | 'globalSetup'> {
  const document: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(report));
  if (!document || typeof document !== 'object') return { failed: [] };
  const failed: string[] = [];
  function visit(suites: unknown, parents: readonly string[]) {
    for (const { title, specs, suites: children } of records(suites)) {
      const path = typeof title === 'string' && title ? [...parents, title] : parents;
      for (const spec of records(specs)) {
        if (typeof spec.title !== 'string' || !spec.title.trim()) continue;
        const file = typeof spec.file === 'string' ? spec.file : '';
        const names = file && path[0] !== file ? [file, ...path] : path;
        for (const { status, projectName } of records(spec.tests)) {
          // The last attempt can fail as expected, or pass unexpectedly.
          if (status !== 'unexpected') continue;
          const prefix =
            typeof projectName === 'string' && projectName ? '[' + projectName + '] ' : '';
          failed.push(prefix + [...names, spec.title].join(' › '));
        }
      }
      visit(children, path);
    }
  }
  if ('suites' in document) visit(document.suites, []);
  const setup =
    'errors' in document &&
    records(document.errors).some(({ message, stack }) =>
      [message, stack].some(
        (text) => typeof text === 'string' && /\bglobal[ ._-]?setup\b/iu.test(text),
      ),
    );
  return setup ? { failed, globalSetup: true } : { failed };
}

export function reportedFailures(
  runner: string | null,
  report: Uint8Array,
): Pick<RedStep, 'failed' | 'globalSetup'> {
  try {
    if (runner === 'playwright') return playwrightFailures(report);
    const failed = readJUnit(report)
      .cases.filter(({ outcome }) => outcome === 'failed' || outcome === 'errored')
      .map((entry) => nameOf(runner, entry));
    return { failed };
  } catch {
    return { failed: [] };
  }
}

export function failedCases(runner: string | null, report: Uint8Array): readonly string[] {
  return reportedFailures(runner, report).failed;
}

/** What the stored report of one attempt says. */
async function redStep(
  { label, runner }: StepBody,
  attempt: Attempt | undefined,
  evidence: string,
): Promise<RedStep> {
  const none = { step: label, failed: [] };
  try {
    const store = localEvidenceStore(evidence);
    const record = await store.get(attempt?.record ?? '');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(record!);
    const digest = parseVerifyRecord(text, 'step-record').receipt?.report ?? null;
    const report = digest === null ? null : await store.get(digest);
    if (digest === null || report === null) return none;
    const result = reportedFailures(runner, report);
    return {
      step: label,
      ...result,
      failed: shown(result.failed),
      details: join(evidence, digest.slice(0, 2), digest),
    };
  } catch {
    return none;
  }
}

/** Whether a step was stopped because the run had used up its time. */
export async function timeWasUp({ execution }: Verification, evidence: string): Promise<boolean> {
  if (execution?.outcome !== 'executed') return false;
  for (const entry of execution.obligations) {
    if (entry.outcome !== 'blocked' || entry.reason !== 'interrupted') continue;
    try {
      const record = await localEvidenceStore(evidence).get(entry.attempts.at(-1)?.execution ?? '');
      const text = new TextDecoder('utf-8', { fatal: true }).decode(record!);
      if (readExecutionRecord(text).cancel === 'runtime_limit') return true;
    } catch {
      // Without its record nobody knows why it was stopped.
    }
  }
  return false;
}

export async function redSteps(
  { execution }: Verification,
  steps: readonly StepBody[],
  evidence: string,
): Promise<{ readonly failures?: readonly RedStep[] }> {
  if (execution?.outcome !== 'executed') return {};
  const failures: RedStep[] = [];
  for (const entry of execution.obligations) {
    if (entry.outcome !== 'failed') continue;
    const step = steps.find(({ id }) => id === entry.step)!;
    if (step.runner === 'command') continue;
    failures.push(await redStep(step, entry.attempts.at(-1), evidence));
  }
  return failures.length > 0 ? { failures } : {};
}

/**
 * The steps that failed on their first attempt and passed on the second (REQ-VERIFY-013), with what
 * the first one says. `ofCommands` has the failed tests of the project's own test commands.
 */
export async function retriedSteps(
  { execution }: Verification,
  steps: readonly StepBody[],
  evidence: string,
  ofCommands: ReadonlyMap<string, readonly string[]>,
): Promise<readonly RedStep[]> {
  if (execution?.outcome !== 'executed') return [];
  const retried: RedStep[] = [];
  for (const entry of execution.obligations) {
    if (entry.outcome !== 'passed' || entry.attempts.length < 2) continue;
    const step = steps.find(({ id }) => id === entry.step)!;
    retried.push(
      step.runner === 'command'
        ? { step: step.label, failed: ofCommands.get(step.label) ?? [] }
        : await redStep(step, entry.attempts[0], evidence),
    );
  }
  return retried;
}

/** Selects the optional environment-variable hint for a red verification run, or `null`. */
export function redEnvironmentHint(
  cure: string | null,
  failures: readonly { readonly details?: string }[] = [],
  commands: readonly CommandAnswer[] = [],
): string | null {
  if (cure === cures.redTest) {
    return failuresMayNeedEnvironment(
      failures.map(({ details }) => details).filter((file): file is string => file !== undefined),
    )
      ? cures.redTestEnvironment
      : null;
  }
  if (
    cure === cures.redTestOfCommand ||
    cure === cures.redTestOfSilentCommand ||
    cure === cures.redCommand
  ) {
    return commandFailuresMayNeedEnvironment(commands) ? cures.redTestOfCommandEnvironment : null;
  }
  return null;
}
