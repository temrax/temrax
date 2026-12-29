// Reported values are observations, never an additional way to pass a test.
import { readEvidence, type EvidenceStore } from '@temrax/core/evidence';
import { hasFixedSecret } from '@temrax/schema/json-text';
import { readCanonicalRecord, readGreenRecord } from '@temrax/verify';
import { junitXml } from './formats/junit-xml.ts';
import type { ReportCase } from './formats/types.ts';
import { readIndex } from './judge.ts';

export const criterionName = /^[a-z][a-z0-9_-]{0,63}$/u;
const maximumNames = 1_000;
const maximumCharacters = 200;
const maximumDistinct = 2;

export interface ReportedName {
  readonly name: string;
  readonly seen: readonly string[];
  readonly withheld: null | 'too_long' | 'not_plain' | 'secret';
}

export interface Reported {
  readonly problem: null | 'too_many' | 'unreadable_values';
  readonly names: readonly ReportedName[];
}

export interface StepValues {
  readonly step: string;
  readonly command: string | null;
  /** True only for a base-configured `exit-code` check with a validated green check index. */
  readonly check?: true;
  /** Earlier command indexes did not collect observations. */
  readonly reported: Reported | null;
}

function trimSpaces(value: string): string {
  let start = 0;
  let end = value.length;
  while (value[start] === ' ') start++;
  while (end > start && value[end - 1] === ' ') end--;
  return value.slice(start, end);
}

function withheld(value: string, fromTestName = false): ReportedName['withheld'] {
  if (hasFixedSecret([value])) return 'secret';
  if ((fromTestName && value.includes('&quot;')) || /[^\S ]|[\p{Cc}\p{Cs}\p{Cf}]/u.test(value))
    return 'not_plain';
  value = trimSpaces(value);
  if (
    value.length > 2 * maximumCharacters ||
    (value.length > maximumCharacters && Array.from(value).length > maximumCharacters)
  )
    return 'too_long';
  return null;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Stored observations are accepted only in the bounded form the collector writes. */
export function isReported(value: unknown): value is Reported {
  if (!object(value) || Object.keys(value).length !== 2) return false;
  const { problem, names } = value;
  if (problem !== null && problem !== 'too_many' && problem !== 'unreadable_values') return false;
  if (
    !Array.isArray(names) ||
    names.length > maximumNames ||
    (problem === 'too_many' && names.length !== maximumNames)
  )
    return false;
  const unique = new Set<string>();
  for (const entry of names) {
    if (!object(entry) || Object.keys(entry).length !== 3) return false;
    const { name, seen, withheld: reason } = entry;
    if (
      typeof name !== 'string' ||
      !criterionName.test(name) ||
      hasFixedSecret([name]) ||
      unique.has(name)
    )
      return false;
    unique.add(name);
    if (reason !== null && reason !== 'secret' && reason !== 'not_plain' && reason !== 'too_long')
      return false;
    if (
      !Array.isArray(seen) ||
      seen.length > maximumDistinct ||
      (!seen.length && reason === null) ||
      new Set(seen).size !== seen.length
    )
      return false;
    if (
      seen.some(
        (item: unknown) =>
          typeof item !== 'string' || item !== trimSpaces(item) || withheld(item) !== null,
      )
    )
      return false;
  }
  return true;
}

interface Entry {
  name: string;
  seen: string[];
  withheld: ReportedName['withheld'];
}

/** One collection per command or built-in step. Keep differences even after a problem. */
export class Observations {
  private readonly entries = new Map<string, Entry>();
  private problem: Reported['problem'] = null;

  unreadable(): void {
    this.problem = 'unreadable_values';
  }

  private add(name: string, raw: string, fromTestName = false): void {
    if (!criterionName.test(name)) return;
    if (hasFixedSecret([name])) return this.unreadable();
    let entry = this.entries.get(name);
    if (!entry) {
      if (this.entries.size === maximumNames) {
        this.problem ??= 'too_many';
        return;
      }
      entry = { name, seen: [], withheld: null };
      this.entries.set(name, entry);
    }
    const value = trimSpaces(raw);
    const reason = withheld(raw, fromTestName);
    if (reason === 'secret') entry.withheld = reason;
    else if (reason) entry.withheld ??= reason;
    else if (entry.seen.length < maximumDistinct && !entry.seen.includes(value))
      entry.seen.push(value);
  }

  cases(cases: readonly ReportCase[]): void {
    for (const entry of cases) {
      if (entry.outcome !== 'passed') continue;
      for (const [index, [name, value]] of (entry.values ?? []).entries())
        this.add(name, value, entry.valueFromName && index === 0);
    }
  }

  /** Decode complete lines separately so a broken suffix cannot hide a difference. */
  lines(bytes: Uint8Array): void {
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let start = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
    while (start < bytes.length) {
      const end = bytes.indexOf(10, start);
      if (end < 0) return this.unreadable();
      let line: string;
      try {
        line = decoder.decode(bytes.subarray(start, bytes[end - 1] === 13 ? end - 1 : end));
      } catch {
        this.unreadable();
        start = end + 1;
        continue;
      }
      start = end + 1;
      if (!line) continue;
      const equal = line.indexOf('=');
      const rawName = line.slice(0, equal);
      const name = trimSpaces(rawName);
      if (equal < 1 || !criterionName.test(name) || /[\r\0]/u.test(line)) {
        this.unreadable();
        continue;
      }
      this.add(name, line.slice(equal + 1));
    }
  }

  result(): Reported {
    return { problem: this.problem, names: [...this.entries.values()] };
  }
}

const unreadable: Reported = { problem: 'unreadable_values', names: [] };

function isValidCheckValues(command: string, values: Reported | undefined): values is Reported {
  if (!values || values.problem !== null) return false;
  if (!criterionName.test(command)) return values.names.length === 0;
  return (
    values.names.length === 1 &&
    values.names[0]!.name === command &&
    values.names[0]!.withheld === null &&
    values.names[0]!.seen.length === 1 &&
    values.names[0]!.seen[0] === 'passed'
  );
}

function storedValues(step: string, bytes: Uint8Array, checks?: ReadonlySet<string>): StepValues {
  const unknown = { step, command: null, reported: unreadable };
  try {
    // The XML reader owns decoding of the (usually much larger) test reports.
    const first = bytes.find((byte) => byte > 32 && byte < 128);
    if (first === '{'.charCodeAt(0)) {
      const report: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (!object(report)) return unknown;
      if (report.kind === 'command-reports') {
        if (typeof report.command !== 'string' || hasFixedSecret([report.command])) return unknown;
        const index = readIndex(bytes, report.command);
        if (!index || index.exit !== 0 || index.refusal !== null || index.problems.length)
          return unknown;
        const configured = checks?.has(index.command) ?? false;
        if (index.expected === 'none') {
          if (
            !configured ||
            index.reports.length > 0 ||
            index.process.command === null ||
            !isValidCheckValues(index.command, index.values)
          )
            return unknown;
          return { step, command: index.command, check: true, reported: index.values };
        }
        if (configured) return unknown;
        return { step, command: index.command, reported: index.values ?? null };
      }
      // A built-in Playwright report has already been judged. It carries no observations.
      if (
        object(report.config) &&
        Array.isArray(report.suites) &&
        Array.isArray(report.errors) &&
        object(report.stats)
      )
        return { step, command: null, reported: { problem: null, names: [] } };
      return unknown;
    }
    const collected = new Observations();
    collected.cases(junitXml(bytes, undefined, undefined, 'built-in'));
    return { step, command: null, reported: collected.result() };
  } catch {
    return unknown;
  }
}

async function originalStep(store: EvidenceStore, step: string, run: string, record: string) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const visited = new Set<string>();
  while (!visited.has(record)) {
    visited.add(record);
    const bytes = await readEvidence(store, record);
    if (bytes === null) return null;
    const current = readCanonicalRecord(decoder.decode(bytes), 'step-record');
    if (current.step !== step || current.run !== run || current.outcome !== 'passed') return null;
    if (current.origin === 'fresh') return current;
    ({ record, run } = current.original);
  }
  return null;
}

/** Start at the whole green run, following only the receipts it selected. */
export async function reportedInGreenRun(
  evidence: EvidenceStore,
  green: string,
  checks?: ReadonlySet<string>,
): Promise<readonly StepValues[] | null> {
  try {
    const record = await readGreenRecord(evidence, green);
    if (!record) return null;
    const values: StepValues[] = [];
    for (const entry of record.steps) {
      const current = await originalStep(evidence, entry.step, record.run, entry.record);
      if (!current) return null;
      const { cases, report, exit } = current.receipt;
      if (!cases || cases.total === 0) continue;
      if (current.class !== 'test' || exit !== 0 || cases.failed !== 0 || !report) return null;
      const bytes = await readEvidence(evidence, report);
      if (!bytes) return null;
      values.push(storedValues(current.step, bytes, checks));
    }
    return values;
  } catch {
    return null;
  }
}
