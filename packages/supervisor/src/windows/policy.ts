// The positive signal of an application-control block on Windows: Node reports a refused process
// creation only as `UNKNOWN`, so the proof is the Code Integrity log's enforced-block record
// (event 3077) of exactly this file. The log is read through the inbox `wevtutil.exe`, without
// elevation, and its output is the external boundary: read exactly, anything else proves nothing.
import { execFileSync, type ExecFileSyncOptionsWithStringEncoding } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, win32 } from 'node:path';

export const CODE_INTEGRITY_LOG = 'Microsoft-Windows-CodeIntegrity/Operational';
/** Event 3077: Code Integrity refused to load a file under an enforced policy. */
const BLOCKED = 3077;
/** Tolerance after the answer for a record still being written. */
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

// One complete event: its `System` part, then its `EventData` part, then the end of the event.
const EVENT =
  /^<Event(?: xmlns='[^'<>]*')?>\s*<System>([\s\S]*?)<\/System>\s*<EventData>([\s\S]*?)<\/EventData>\s*<\/Event>\s*$/u;
const DATA = /<Data Name='([^'<>]*)'>([^<]*)<\/Data>/gu;
// The fields of an enforced-block event as the log writes them; any other name proves nothing.
const BLOCK_FIELDS = new Set([
  'FileNameLength',
  'File Name',
  'ProcessNameLength',
  'Process Name',
  'Requested Signing Level',
  'Validated Signing Level',
  'Status',
  'SHA1 Hash Size',
  'SHA1 Hash',
  'SHA256 Hash Size',
  'SHA256 Hash',
  'SHA1 Flat Hash Size',
  'SHA1 Flat Hash',
  'SHA256 Flat Hash Size',
  'SHA256 Flat Hash',
  'USN',
  'SI Signing Scenario',
  'PolicyNameLength',
  'PolicyName',
  'PolicyIDLength',
  'PolicyID',
  'PolicyHashSize',
  'PolicyHash',
  'OriginalFileNameLength',
  'OriginalFileName',
  'InternalNameLength',
  'InternalName',
  'FileDescriptionLength',
  'FileDescription',
  'ProductNameLength',
  'ProductName',
  'FileVersion',
  'PolicyGUID',
  'UserWriteable',
  'PackageFamilyNameLength',
  'PackageFamilyName',
]);
// The `System` part: these elements only, each at most once, empty with attributes or holding
// plain text; no nesting, no other markup.
const SYSTEM_ELEMENTS = new Set([
  'Provider',
  'EventID',
  'Version',
  'Level',
  'Task',
  'Opcode',
  'Keywords',
  'TimeCreated',
  'EventRecordID',
  'Correlation',
  'Execution',
  'Channel',
  'Computer',
  'Security',
]);
const SYSTEM_ELEMENT = /<([A-Za-z]+)((?:\s+[A-Za-z]+='[^'<>&]*')*)\s*(?:\/>|>([^<&]*)<\/\1>)/gu;

interface SystemElement {
  readonly attributes: string;
  readonly text: string | undefined;
}

// The elements of a `System` part read in its fixed form, or `undefined` for anything else: an
// element is either empty with attributes, each named once, or plain text without attributes.
function systemPart(part: string): Map<string, SystemElement> | undefined {
  if (part.replace(SYSTEM_ELEMENT, '').trim() !== '') return undefined;
  const elements = new Map<string, SystemElement>();
  for (const [, name, attributes, text] of part.matchAll(SYSTEM_ELEMENT)) {
    if (!SYSTEM_ELEMENTS.has(name!) || elements.has(name!)) return undefined;
    const names = [...(attributes ?? '').matchAll(/\s+([A-Za-z]+)=/gu)].map(([, key]) => key!);
    if (new Set(names).size !== names.length) return undefined;
    if (text !== undefined && names.length > 0) return undefined;
    elements.set(name!, { attributes: attributes ?? '', text });
  }
  return elements;
}
const attribute = (element: SystemElement | undefined, name: string) =>
  element === undefined
    ? undefined
    : [...element.attributes.matchAll(/\s+([A-Za-z]+)='([^'<>&]*)'/gu)].find(
        ([, key]) => key === name,
      )?.[2];

// The named values of an `EventData` part made of `Data` elements only, each name once; `undefined`
// for anything else.
function eventData(part: string): Map<string, string> | undefined {
  if (part.replace(DATA, '').trim() !== '') return undefined;
  const values = new Map<string, string>();
  for (const [, name, raw] of part.matchAll(DATA)) {
    const value = unescape(raw!);
    // Field names are plain words as the log writes them: no reference can spell a name twice.
    if (!BLOCK_FIELDS.has(name!) || values.has(name!) || value === undefined) return undefined;
    values.set(name!, value);
  }
  return values;
}

/** Every exactly readable 3077 record in `wevtutil qe … /f:xml` output; others are skipped. */
export function blockRecords(xml: string): BlockRecord[] {
  const records: BlockRecord[] = [];
  // Comments, character data sections and processing instructions are no part of what the log
  // writes: output holding one anywhere proves nothing, so no event is ever taken out of one.
  if (/<!|<\?/u.test(xml)) return records;
  for (const chunk of xml.split(/(?=<Event[\s>])/u)) {
    if (!chunk.startsWith('<Event')) continue;
    const parts = EVENT.exec(chunk);
    const values = parts === null ? undefined : eventData(parts[2]!);
    if (parts === null || values === undefined) continue;
    const system = systemPart(parts[1]!);
    if (system === undefined) continue;
    // The event comes from Code Integrity, in its operational log.
    if (
      attribute(system.get('Provider'), 'Name') !== 'Microsoft-Windows-CodeIntegrity' ||
      system.get('Channel')?.text !== CODE_INTEGRITY_LOG
    )
      continue;
    const data = (name: string) => values.get(name);
    const idText = system.get('EventID')?.text;
    const id = idText !== undefined && /^[0-9]{1,5}$/u.test(idText) ? idText : undefined;
    const recordText = system.get('EventRecordID')?.text;
    const record =
      recordText !== undefined && /^[0-9]{1,15}$/u.test(recordText) ? recordText : undefined;
    const systemTime = attribute(system.get('TimeCreated'), 'SystemTime');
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

// The record names a file by its NT device path (`\Device\HarddiskVolume4\Users\…`), which a drive
// letter does not tell. The operating system answers for both names: the same file only when the
// device path, opened through `\\?\GLOBALROOT`, has the executable's volume and file identity.
function sameFile(recorded: string, executable: string): boolean {
  if (!/^\\Device\\[^\\]+\\/iu.test(recorded)) return false;
  try {
    const own = statSync(executable, { bigint: true });
    const named = statSync('\\\\?\\GLOBALROOT' + recorded, { bigint: true });
    return own.isFile() && named.isFile() && own.dev === named.dev && own.ino === named.ino;
  } catch {
    return false;
  }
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
  // Not before the call: a record of an earlier call of the same file proves nothing about this one.
  const from = new Date(since).toISOString();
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
        entry.time >= since &&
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
  const quiet = {
    ...({ encoding: 'utf8', windowsHide: true, timeout: 15000 } as const),
    // A value that is not there is no error of the user. `reg.exe` would say so on the terminal.
    stdio: ['ignore', 'pipe', 'ignore'],
  } satisfies ExecFileSyncOptionsWithStringEncoding;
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
