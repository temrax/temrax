// The positive signal of an application-control block on Windows: Node reports a refused process
// creation only as `UNKNOWN`, so the proof is the Code Integrity log's enforced-block record
// (event 3077) of exactly this file. The log is read through the inbox `wevtutil.exe`, without
// elevation, and its output is the external boundary: read exactly, anything else proves nothing.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join, win32 } from 'node:path';

export const CODE_INTEGRITY_LOG = 'Microsoft-Windows-CodeIntegrity/Operational';
/** Event 3077: Code Integrity refused to load a file under an enforced policy. */
const BLOCKED = 3077;
/** Clock tolerance between the caller's start and the record's time. */
const SKEW_MS = 2000;

/** The record that proves a policy block of the helper file. */
export interface PolicyRecord {
  readonly log: typeof CODE_INTEGRITY_LOG;
  readonly event: typeof BLOCKED;
  readonly record: number;
  readonly time: string;
  readonly policyName: string;
  readonly policyId: string;
  readonly status: string;
}

export type PolicyAnswer =
  | { readonly evidence: 'recorded'; readonly record: PolicyRecord }
  | { readonly evidence: 'no_record' | 'unreadable' };

const entities: Readonly<Record<string, string>> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

// XML character data with the predefined and numeric references resolved; `undefined` when a
// reference is unknown or malformed.
function unescape(text: string): string | undefined {
  // Every ampersand must open a reference; a bare one is no XML the log writes.
  if (/&(?![^;&]{1,10};)/u.test(text)) return undefined;
  let failed = false;
  const value = text.replace(/&([^;&]{0,10});/gu, (_, name: string) => {
    if (Object.hasOwn(entities, name)) return entities[name]!;
    const code = /^#x([0-9a-f]{1,6})$/iu.exec(name)?.[1] ?? /^#([0-9]{1,7})$/u.exec(name)?.[1];
    const point = code === undefined ? NaN : Number.parseInt(code, name.startsWith('#x') ? 16 : 10);
    if (!Number.isInteger(point) || point < 1 || point > 0x10ffff) {
      failed = true;
      return '';
    }
    return String.fromCodePoint(point);
  });
  return failed ? undefined : value;
}

// The one value of a pattern in an event, or `undefined` when it occurs not exactly once.
function single(event: string, pattern: RegExp): string | undefined {
  const found = [...event.matchAll(pattern)];
  return found.length === 1 ? unescape(found[0]![1]!) : undefined;
}

interface BlockRecord {
  readonly record: number;
  readonly time: number;
  readonly systemTime: string;
  readonly file: string;
  readonly flatSha256: string;
  readonly policyName: string;
  readonly policyId: string;
  readonly status: string;
}

/** Every exactly readable 3077 record in `wevtutil qe … /f:xml` output; others are skipped. */
export function blockRecords(xml: string): BlockRecord[] {
  const records: BlockRecord[] = [];
  for (const event of xml.split(/(?=<Event[\s>])/u)) {
    if (!event.startsWith('<Event')) continue;
    const data = (name: string) =>
      single(event, new RegExp(`<Data Name='${name}'>([^<]*)</Data>`, 'gu'));
    const id = single(event, /<EventID(?:\s[^>]*)?>([0-9]{1,5})<\/EventID>/gu);
    const record = single(event, /<EventRecordID>([0-9]{1,15})<\/EventRecordID>/gu);
    const systemTime = single(event, /<TimeCreated SystemTime='([^']{1,40})'\/>/gu);
    const file = data('File Name');
    const flat = data('SHA256 Flat Hash');
    const policyName = data('PolicyName');
    const policyId = data('PolicyGUID');
    const status = data('Status');
    const time = systemTime === undefined ? NaN : Date.parse(systemTime);
    if (
      id !== String(BLOCKED) ||
      record === undefined ||
      systemTime === undefined ||
      !Number.isFinite(time) ||
      file === undefined ||
      flat === undefined ||
      !/^[0-9A-Fa-f]{64}$/u.test(flat) ||
      policyName === undefined ||
      policyId === undefined ||
      status === undefined
    )
      continue;
    records.push({
      record: Number(record),
      time,
      systemTime,
      file,
      flatSha256: flat.toLowerCase(),
      policyName,
      policyId,
      status,
    });
  }
  return records;
}

// The record names a file by its NT device path (`\Device\HarddiskVolume4\Users\…`); a drive path
// matches when everything after the device equals everything after the drive, without case.
function sameFile(recorded: string, executable: string): boolean {
  const drive = /^[A-Za-z]:(\\.*)$/u.exec(win32.resolve(executable))?.[1];
  const device = /^\\Device\\[^\\]+(\\.*)$/iu.exec(recorded)?.[1];
  return (
    drive !== undefined && device !== undefined && drive.toLowerCase() === device.toLowerCase()
  );
}

/**
 * The newest enforced-block record of `executable` written at or after `since`: same file, same
 * SHA-256 of its whole content. Any failure to read the file or the log proves nothing.
 */
export function codeIntegrityBlock(executable: string, since: number): PolicyAnswer {
  let digest: string;
  try {
    digest = createHash('sha256').update(readFileSync(executable)).digest('hex');
  } catch {
    return { evidence: 'unreadable' };
  }
  const windows = process.env.SystemRoot;
  if (windows === undefined || !win32.isAbsolute(windows)) return { evidence: 'unreadable' };
  const from = new Date(since - SKEW_MS).toISOString();
  let xml: string;
  try {
    xml = execFileSync(
      join(windows, 'System32', 'wevtutil.exe'),
      [
        'qe',
        CODE_INTEGRITY_LOG,
        `/q:*[System[(EventID=${BLOCKED}) and TimeCreated[@SystemTime>='${from}']]]`,
        '/f:xml',
      ],
      { encoding: 'utf8', windowsHide: true, timeout: 15000, maxBuffer: 16 * 1024 * 1024 },
    );
  } catch {
    return { evidence: 'unreadable' };
  }
  const until = Date.now() + SKEW_MS;
  const match = blockRecords(xml)
    .filter(
      (entry) =>
        entry.time >= since - SKEW_MS &&
        entry.time <= until &&
        entry.flatSha256 === digest &&
        sameFile(entry.file, executable),
    )
    .sort((a, b) => b.record - a.record)[0];
  if (match === undefined) return { evidence: 'no_record' };
  return {
    evidence: 'recorded',
    record: {
      log: CODE_INTEGRITY_LOG,
      event: BLOCKED,
      record: match.record,
      time: match.systemTime,
      policyName: match.policyName,
      policyId: match.policyId,
      status: match.status,
    },
  };
}

/** The application-control state of this host, as context for a helper failure; never its cause. */
export interface PolicyContext {
  /** Smart App Control from its registry value: `on` (enforced), `evaluation`, `off`, `unknown`. */
  readonly smartAppControl: 'on' | 'evaluation' | 'off' | 'unknown';
  /** Whether this user can read the Code Integrity log, so that a block can be proven at all. */
  readonly codeIntegrityLog: 'readable' | 'unreadable';
}

const SMART_APP_CONTROL: Readonly<Record<string, PolicyContext['smartAppControl']>> = {
  '0x0': 'off',
  '0x1': 'on',
  '0x2': 'evaluation',
};

/** Reads the context through the inbox `reg.exe` and `wevtutil.exe`; read only, no elevation. */
export function policyContext(): PolicyContext {
  const windows = process.env.SystemRoot;
  if (process.platform !== 'win32' || windows === undefined || !win32.isAbsolute(windows))
    return { smartAppControl: 'unknown', codeIntegrityLog: 'unreadable' };
  const quiet = { encoding: 'utf8', windowsHide: true, timeout: 15000 } as const;
  let smartAppControl: PolicyContext['smartAppControl'] = 'unknown';
  try {
    const text = execFileSync(
      join(windows, 'System32', 'reg.exe'),
      [
        'query',
        'HKLM\\SYSTEM\\CurrentControlSet\\Control\\CI\\Policy',
        '/v',
        'VerifiedAndReputablePolicyState',
      ],
      quiet,
    );
    const lines = text
      .split(/\r?\n/u)
      .map(
        (line) =>
          /^\s+VerifiedAndReputablePolicyState\s+REG_DWORD\s+(0x[0-9a-f]+)\s*$/iu.exec(line)?.[1],
      )
      .filter((value) => value !== undefined);
    const value = lines.length === 1 ? lines[0]!.toLowerCase() : undefined;
    if (value !== undefined && Object.hasOwn(SMART_APP_CONTROL, value))
      smartAppControl = SMART_APP_CONTROL[value]!;
  } catch {
    // An absent value or an unreadable key leaves the state unknown.
  }
  let codeIntegrityLog: PolicyContext['codeIntegrityLog'] = 'unreadable';
  try {
    execFileSync(
      join(windows, 'System32', 'wevtutil.exe'),
      ['qe', CODE_INTEGRITY_LOG, '/c:1', '/rd:true', '/f:xml'],
      quiet,
    );
    codeIntegrityLog = 'readable';
  } catch {
    // The log stays unreadable for this user: a block cannot be proven here.
  }
  return { smartAppControl, codeIntegrityLog };
}
