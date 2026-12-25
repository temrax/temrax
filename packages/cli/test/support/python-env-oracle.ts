import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  lstatSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  statSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';

export type OraclePythonResult =
  | {
      readonly outcome: 'accepted';
      readonly executable: string;
      readonly files: readonly string[];
    }
  | { readonly outcome: 'refused' };

export interface OracleToolCommand {
  readonly executable: string;
  readonly args: readonly string[];
  readonly files?: readonly string[];
}

type JsonValue =
  null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };

type PyvenvLookup =
  | { readonly kind: 'found'; readonly path: string; readonly stat: Stats }
  | { readonly kind: 'missing' }
  | { readonly kind: 'error' };

const MAX_PYVENV_CFG_BYTES = 64 * 1024;
const REFUSED: OraclePythonResult = { outcome: 'refused' };
const CONFIG_LINE_RE = /^\s*([^=\s][^=]*?)\s*=(.*)$/u;
const WIN32_EXTENDED_DRIVE_RE = /^\\\\\?\\[A-Za-z]:\\/u;

function normalizeForProvenance(realPath: string, platform: NodeJS.Platform): string {
  let normalized = realPath;
  if (normalized.startsWith('\\\\?\\UNC\\')) {
    normalized = `\\\\${normalized.slice(8)}`;
  } else if (WIN32_EXTENDED_DRIVE_RE.test(normalized)) {
    normalized = normalized.slice(4);
  }
  if (platform === 'win32' || platform === 'darwin') {
    return normalized.toLowerCase();
  }
  return normalized;
}

function containsOrEqual(base: string, target: string): boolean {
  const rel = relative(base, target);
  if (rel === '') {
    return true;
  }
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return false;
  }
  return true;
}

function tryRealpath(target: string): string | undefined {
  try {
    return realpathSync.native(target);
  } catch {
    return undefined;
  }
}

function checkProvenance(
  normalizedRoot: string,
  candidate: string,
  platform: NodeJS.Platform,
): boolean {
  const realCandidate = tryRealpath(candidate);
  if (realCandidate === undefined) {
    return false;
  }
  const normalizedCandidate = normalizeForProvenance(realCandidate, platform);
  return (
    !containsOrEqual(normalizedRoot, normalizedCandidate) &&
    !containsOrEqual(normalizedCandidate, normalizedRoot)
  );
}

function isMissingPathError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) {
    return false;
  }
  const code = (error as { readonly code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function findPyvenvCfg(program: string): PyvenvLookup {
  const programDir = dirname(program);
  const parentDir = dirname(programDir);
  const dirs = parentDir === programDir ? [programDir] : [programDir, parentDir];

  for (const dir of dirs) {
    const candidate = join(dir, 'pyvenv.cfg');
    try {
      const stat = lstatSync(candidate);
      return { kind: 'found', path: candidate, stat };
    } catch (error) {
      if (isMissingPathError(error)) {
        continue;
      }
      return { kind: 'error' };
    }
  }
  return { kind: 'missing' };
}

function validatePyvenvCfg(
  normalizedRoot: string,
  cfgPath: string,
  cfgStat: Stats,
  requireHome: boolean,
  platform: NodeJS.Platform,
): boolean {
  // P1: regular file, at most 64 KiB, valid UTF-8 text.
  if (!cfgStat.isFile() || cfgStat.size > MAX_PYVENV_CFG_BYTES) {
    return false;
  }

  let bytes: Buffer;
  try {
    bytes = readFileSync(cfgPath);
  } catch {
    return false;
  }
  if (bytes.byteLength > MAX_PYVENV_CFG_BYTES) {
    return false;
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return false;
  }

  // P2: cfg itself must pass provenance (its parent folder may validly hold a sibling checkout).
  if (!checkProvenance(normalizedRoot, cfgPath, platform)) {
    return false;
  }

  // P3 & P4: parse all keys case-insensitively and refuse duplicate keys.
  const seenKeys = new Set<string>();
  let home: string | null = null;
  for (const line of text.split(/\r\n|\n|\r/u)) {
    const match = CONFIG_LINE_RE.exec(line);
    if (match === null) continue;
    const key = (match[1] ?? '').trim().toLowerCase();
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    if (key === 'home') home = (match[2] ?? '').trim();
  }

  if (home === null) {
    return !requireHome;
  }
  if (home.length === 0 || !isAbsolute(home)) {
    return false;
  }

  let homeStat: Stats;
  try {
    homeStat = statSync(home);
  } catch {
    return false;
  }
  if (!homeStat.isDirectory()) {
    return false;
  }

  return checkProvenance(normalizedRoot, home, platform);
}

export function oracleCheckPythonEnv(
  root: string,
  program: string | undefined,
  platform: NodeJS.Platform,
): OraclePythonResult {
  // R1: program must be a non-empty absolute path.
  if (typeof program !== 'string' || program.length === 0 || !isAbsolute(program)) {
    return REFUSED;
  }

  // R2: root and program must exist and be inspectable with lstatSync.
  let programStat: Stats;
  try {
    lstatSync(root);
    programStat = lstatSync(program);
  } catch {
    return REFUSED;
  }

  const realRoot = tryRealpath(root);
  if (realRoot === undefined) {
    return REFUSED;
  }
  const normalizedRoot = normalizeForProvenance(realRoot, platform);

  // R3: program must be a regular file or symbolic link.
  const isRegularFile = programStat.isFile();
  const isSymlink = programStat.isSymbolicLink();
  if (!isRegularFile && !isSymlink) {
    return REFUSED;
  }

  // R4: on non-Windows, program must be executable.
  if (platform !== 'win32') {
    try {
      accessSync(program, constants.X_OK);
    } catch {
      return REFUSED;
    }
  }

  if (isRegularFile) {
    // R5: dirname(program) and program must pass provenance.
    if (
      !checkProvenance(normalizedRoot, dirname(program), platform) ||
      !checkProvenance(normalizedRoot, program, platform)
    ) {
      return REFUSED;
    }

    const cfg = findPyvenvCfg(program);
    if (cfg.kind === 'error') {
      return REFUSED;
    }
    if (cfg.kind === 'missing') {
      // A1: regular executable outside root without pyvenv.cfg.
      return { outcome: 'accepted', executable: program, files: [] };
    }

    // A2 / R6: regular executable with pyvenv.cfg must pass P1-P3.
    if (!validatePyvenvCfg(normalizedRoot, cfg.path, cfg.stat, false, platform)) {
      return REFUSED;
    }
    return { outcome: 'accepted', executable: program, files: [cfg.path] };
  }

  // Symlinked interpreter (A3, R7-R12).
  // Walk every symlink hop and directory component: no hop may enter or link into root.
  let current = program;
  let hops = 0;
  for (;;) {
    if (hops >= 40) return REFUSED;
    const resolvedCurrent = resolve(current);
    if (containsOrEqual(normalizedRoot, normalizeForProvenance(resolvedCurrent, platform))) {
      return REFUSED;
    }
    const { root: fsRoot } = parse(resolvedCurrent);
    const parts = resolvedCurrent.slice(fsRoot.length).split(sep).filter(Boolean);
    let prefix = fsRoot;
    for (let index = 0; index < parts.length - 1; index += 1) {
      const parent = prefix;
      const part = parts[index]!;
      prefix = join(parent, part);
      if (containsOrEqual(normalizedRoot, normalizeForProvenance(prefix, platform))) {
        return REFUSED;
      }
      try {
        lstatSync(prefix);
        const realParentDir = tryRealpath(parent);
        if (realParentDir === undefined) return REFUSED;
        const physical = join(realParentDir, part);
        if (containsOrEqual(normalizedRoot, normalizeForProvenance(physical, platform))) {
          return REFUSED;
        }
        const realPrefix = tryRealpath(prefix);
        if (
          realPrefix === undefined ||
          containsOrEqual(normalizedRoot, normalizeForProvenance(realPrefix, platform))
        ) {
          return REFUSED;
        }
      } catch {
        return REFUSED;
      }
    }
    if (parts.length > 0) {
      const finalParent = tryRealpath(dirname(resolvedCurrent));
      if (finalParent === undefined) return REFUSED;
      const finalPhysical = join(finalParent, parts.at(-1)!);
      if (containsOrEqual(normalizedRoot, normalizeForProvenance(finalPhysical, platform))) {
        return REFUSED;
      }
    }
    let st: Stats;
    try {
      st = lstatSync(current);
    } catch {
      return REFUSED;
    }
    if (!st.isSymbolicLink()) break;
    const realParent = tryRealpath(dirname(current));
    if (
      realParent === undefined ||
      !checkProvenance(normalizedRoot, dirname(current), platform) ||
      !checkProvenance(normalizedRoot, realParent, platform)
    ) {
      return REFUSED;
    }
    try {
      current = resolve(realParent, readlinkSync(current));
    } catch {
      return REFUSED;
    }
    hops += 1;
  }

  // R7: resolve symlink target; refuse dangling links or loops.
  const realTarget = tryRealpath(program);
  if (realTarget === undefined) {
    return REFUSED;
  }

  // R8: resolved target must be a regular file (and executable on non-Windows).
  let realStat: Stats;
  try {
    realStat = lstatSync(realTarget);
  } catch {
    return REFUSED;
  }
  if (!realStat.isFile()) {
    return REFUSED;
  }
  if (platform !== 'win32') {
    try {
      accessSync(realTarget, constants.X_OK);
    } catch {
      return REFUSED;
    }
  }

  // R9: symlink requires a PEP 405 pyvenv.cfg.
  const cfg = findPyvenvCfg(program);
  if (cfg.kind !== 'found') {
    return REFUSED;
  }

  // R10, R11, R12: provenance for dirname(program) and resolved target.
  if (
    !checkProvenance(normalizedRoot, dirname(program), platform) ||
    !checkProvenance(normalizedRoot, realTarget, platform)
  ) {
    return REFUSED;
  }

  // P1-P4: cfg regular/size/UTF-8, cfg & dirname(cfg) provenance, required home.
  if (!validatePyvenvCfg(normalizedRoot, cfg.path, cfg.stat, true, platform)) {
    return REFUSED;
  }

  return { outcome: 'accepted', executable: program, files: [cfg.path] };
}

function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items: readonly JsonValue[] = value;
    return `[${items.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const record = value as { readonly [key: string]: JsonValue };
  const entries = Object.entries(record).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

function executableDigest(executable: string, allowSymlink: boolean): string {
  let stat: Stats;
  try {
    stat = lstatSync(executable);
  } catch (error) {
    throw new TypeError('Tool executable cannot be inspected', { cause: error });
  }

  if (stat.isFile()) {
    try {
      return sha256(readFileSync(executable));
    } catch (error) {
      throw new TypeError('Tool executable cannot be read', { cause: error });
    }
  }

  if (allowSymlink && stat.isSymbolicLink()) {
    let real: string;
    let link: string;
    let realStat: Stats;
    try {
      real = realpathSync.native(executable);
      link = readlinkSync(executable);
      realStat = lstatSync(real);
    } catch (error) {
      throw new TypeError('Tool executable symlink cannot be resolved', { cause: error });
    }
    if (!realStat.isFile()) {
      throw new TypeError('Tool executable symlink target must be a regular file');
    }
    let targetBytes: Buffer;
    try {
      targetBytes = readFileSync(real);
    } catch (error) {
      throw new TypeError('Tool executable symlink target cannot be read', { cause: error });
    }
    return sha256(
      canonicalJson({
        kind: 'symlink',
        link,
        real,
        target: sha256(targetBytes),
      }),
    );
  }

  throw new TypeError('Tool executable must be a regular file or symlink to a regular file');
}

export function oracleToolDigest(tool: OracleToolCommand, allowSymlink = true): string {
  const execDigest = executableDigest(tool.executable, allowSymlink);
  const args = [...tool.args];
  const files: [string, string][] = [];
  const seenFilePaths = new Set<string>();

  for (const arg of args) {
    if (!isAbsolute(arg)) {
      continue;
    }
    files.push([arg, sha256(readFileSync(arg))]);
    seenFilePaths.add(arg);
  }

  if (tool.files !== undefined && tool.files.length > 0) {
    const validatedPaths: string[] = [];
    for (const filePath of tool.files) {
      if (typeof filePath !== 'string' || filePath.length === 0 || !isAbsolute(filePath)) {
        throw new TypeError('Tool auxiliary file path must be absolute');
      }
      let stat: Stats;
      try {
        stat = lstatSync(filePath);
      } catch (error) {
        throw new TypeError('Tool auxiliary file cannot be inspected', { cause: error });
      }
      if (!stat.isFile()) {
        throw new TypeError('Tool auxiliary file must be a regular file');
      }
      validatedPaths.push(filePath);
    }

    const sortedUnique = [...new Set(validatedPaths)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const filePath of sortedUnique) {
      if (seenFilePaths.has(filePath)) {
        continue;
      }
      let bytes: Buffer;
      try {
        bytes = readFileSync(filePath);
      } catch (error) {
        throw new TypeError('Tool auxiliary file cannot be read', { cause: error });
      }
      files.push([filePath, sha256(bytes)]);
      seenFilePaths.add(filePath);
    }
  }

  return sha256(
    canonicalJson({
      executable: execDigest,
      args,
      files,
    }),
  );
}
