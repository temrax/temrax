// Checks Markdown relative links and GitHub heading anchors across documentation files.
// Zero dependencies, offline and fast by default (suitable for CI). Pass --external to also
// verify HTTP/HTTPS URLs.
//
// Usage:
//   node scripts/check-doc-links.ts [file-or-dir ...] [--external]
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS: ReadonlySet<string> = new Set(['.git', 'node_modules', 'dist', '.temrax']);
const DEFAULT_TARGETS: readonly string[] = ['README.md', 'docs', 'packages'];
const EXTERNAL_TIMEOUT_MS = 15_000;

export interface FoundLink {
  readonly line: number;
  readonly rawTarget: string;
}

export interface LinkCheckResult {
  readonly filesChecked: number;
  readonly linksChecked: number;
  readonly externalUrls: ReadonlyMap<string, readonly string[]>;
  readonly failures: readonly string[];
}

function nextFence(current: string | null, rawLine: string): string | null | undefined {
  const match = /^\s*(`{3,}|~{3,})/u.exec(rawLine);
  if (!match) return undefined;
  const marker = match[1]![0]!;
  if (current === null) return marker;
  return current === marker ? null : current;
}

function stripInlineCode(line: string): string {
  return line.replace(/(`+)[^`]*?\1/gu, (match) => ' '.repeat(match.length));
}

/** GitHub-style heading anchors for every ATX heading outside fenced code blocks. */
export function collectHeadings(markdown: string): ReadonlySet<string> {
  const slugs = new Set<string>();
  const counts = new Map<string, number>();
  let fence: string | null = null;
  for (const rawLine of markdown.split(/\r?\n/u)) {
    const toggled = nextFence(fence, rawLine);
    if (toggled !== undefined) {
      fence = toggled;
      continue;
    }
    if (fence !== null) continue;
    const heading = /^#{1,6}\s+(.+?)\s*#*\s*$/u.exec(rawLine);
    if (!heading) continue;
    const plain = heading[1]!
      .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
      .replace(/\[([^\]]+)\]\[[^\]]*\]/gu, '$1')
      .replace(/`([^`]*)`/gu, '$1')
      .replace(/<[^>]+>/gu, '')
      .replace(/[*_~]/gu, '')
      .trim()
      .toLowerCase();
    const base = plain.replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/gu, '-');
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

/** Collects inline links, reference definitions and unresolved reference uses outside code blocks. */
export function collectLinks(markdown: string): readonly FoundLink[] {
  const lines = markdown.split(/\r?\n/u);
  const refs = new Map<string, string>();
  const found: FoundLink[] = [];

  let fence: string | null = null;
  for (const rawLine of lines) {
    const toggled = nextFence(fence, rawLine);
    if (toggled !== undefined) {
      fence = toggled;
      continue;
    }
    if (fence !== null) continue;
    const definition = /^\s{0,3}\[([^\]]+)\]:\s*<?([^\s>]+)>?/u.exec(rawLine);
    if (definition) refs.set(definition[1]!.trim().toLowerCase(), definition[2]!);
  }

  fence = null;
  for (let index = 0; index < lines.length; index += 1) {
    const rawLine = lines[index]!;
    const toggled = nextFence(fence, rawLine);
    if (toggled !== undefined) {
      fence = toggled;
      continue;
    }
    if (fence !== null) continue;
    const definition = /^\s{0,3}\[([^\]]+)\]:\s*<?([^\s>]+)>?/u.exec(rawLine);
    if (definition) {
      found.push({ line: index + 1, rawTarget: definition[2]! });
      continue;
    }
    const clean = stripInlineCode(rawLine);
    const inlinePattern = /!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+["'(][^)]*["')])?\s*\)/gu;
    for (const match of clean.matchAll(inlinePattern)) {
      found.push({ line: index + 1, rawTarget: match[1]! });
    }
    const referencePattern = /!?\[([^\]]+)\]\[([^\]]*)\]/gu;
    for (const match of clean.matchAll(referencePattern)) {
      const key = (match[2] || match[1])!.trim().toLowerCase();
      if (!refs.has(key)) found.push({ line: index + 1, rawTarget: `unresolved-ref:${key}` });
    }
  }
  return found;
}

function collectMarkdownFiles(root: string, inputs: readonly string[]): readonly string[] {
  const files: string[] = [];
  function walk(entry: string): void {
    const stats = statSync(entry);
    if (stats.isFile()) {
      if (extname(entry).toLowerCase() === '.md') files.push(entry);
      return;
    }
    if (!stats.isDirectory()) return;
    for (const child of readdirSync(entry, { withFileTypes: true })) {
      if (SKIP_DIRS.has(child.name)) continue;
      walk(join(entry, child.name));
    }
  }
  for (const input of inputs) walk(resolve(root, input));
  return files.sort();
}

function decodeTarget(part: string): string | null {
  try {
    return decodeURIComponent(part);
  } catch {
    return null;
  }
}

/** Validates relative links and Markdown heading anchors under `root`. */
export function checkDocLinks(root: string, targets: readonly string[]): LinkCheckResult {
  const files = collectMarkdownFiles(root, targets);
  const headingCache = new Map<string, ReadonlySet<string>>();
  const headingsOf = (filePath: string): ReadonlySet<string> => {
    let cached = headingCache.get(filePath);
    if (!cached) {
      cached = collectHeadings(readFileSync(filePath, 'utf8'));
      headingCache.set(filePath, cached);
    }
    return cached;
  };

  const failures: string[] = [];
  const externalUrls = new Map<string, string[]>();
  let linksChecked = 0;

  for (const file of files) {
    const label = relative(root, file).replaceAll('\\', '/');
    const links = collectLinks(readFileSync(file, 'utf8'));
    for (const { line, rawTarget } of links) {
      linksChecked += 1;
      if (rawTarget.startsWith('unresolved-ref:')) {
        failures.push(`${label}:${line}: unresolved reference link [${rawTarget.slice(15)}]`);
        continue;
      }
      if (/^(?:mailto:|tel:|data:)/iu.test(rawTarget)) continue;
      if (/^https?:\/\//iu.test(rawTarget)) {
        const places = externalUrls.get(rawTarget) ?? [];
        places.push(`${label}:${line}`);
        externalUrls.set(rawTarget, places);
        continue;
      }
      const hashIndex = rawTarget.indexOf('#');
      const rawPath = hashIndex === -1 ? rawTarget : rawTarget.slice(0, hashIndex);
      const rawFragment = hashIndex === -1 ? '' : rawTarget.slice(hashIndex + 1);
      const decodedPath = decodeTarget(rawPath);
      const decodedFragment = decodeTarget(rawFragment);
      if (decodedPath === null || decodedFragment === null) {
        failures.push(`${label}:${line}: malformed percent-encoding in "${rawTarget}"`);
        continue;
      }
      const targetFile = decodedPath === '' ? file : resolve(dirname(file), decodedPath);
      let stats;
      try {
        stats = statSync(targetFile);
      } catch {
        failures.push(`${label}:${line}: missing target "${rawTarget}"`);
        continue;
      }
      if (decodedFragment !== '' && stats.isFile() && extname(targetFile).toLowerCase() === '.md') {
        if (!headingsOf(targetFile).has(decodedFragment.toLowerCase())) {
          failures.push(
            `${label}:${line}: missing heading "#${decodedFragment}" in "${rawTarget}"`,
          );
        }
      }
    }
  }
  return { filesChecked: files.length, linksChecked, externalUrls, failures };
}

async function checkExternalUrl(
  url: string,
): Promise<{ readonly ok: boolean; readonly status: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EXTERNAL_TIMEOUT_MS);
  try {
    let response = await fetch(url, {
      method: 'HEAD',
      redirect: 'follow',
      signal: controller.signal,
      headers: { 'user-agent': 'temrax-doc-link-check' },
    });
    if (response.status === 405 || response.status === 403) {
      response = await fetch(url, {
        method: 'GET',
        redirect: 'follow',
        signal: controller.signal,
        headers: { 'user-agent': 'temrax-doc-link-check' },
      });
    }
    return { ok: response.status >= 200 && response.status < 400, status: String(response.status) };
  } catch (error) {
    return { ok: false, status: error instanceof Error ? error.message : 'fetch_failed' };
  } finally {
    clearTimeout(timer);
  }
}

async function runCli(): Promise<void> {
  const args = process.argv.slice(2);
  const checkExternal = args.includes('--external');
  const positional = args.filter((arg) => arg !== '--external');
  const targets = positional.length > 0 ? positional : DEFAULT_TARGETS;
  const result = checkDocLinks(process.cwd(), targets);
  const failures = [...result.failures];

  if (checkExternal) {
    for (const [url, places] of result.externalUrls) {
      const answer = await checkExternalUrl(url);
      if (!answer.ok) failures.push(`${places[0]}: external URL failed (${answer.status}): ${url}`);
    }
  }

  if (failures.length > 0) {
    for (const failure of failures) console.error(failure);
    console.error(
      `Checked ${result.filesChecked} files (${result.linksChecked} links, ${result.externalUrls.size} external URLs): ${failures.length} broken.`,
    );
    process.exit(1);
  }
  console.log(
    `OK: checked ${result.filesChecked} files (${result.linksChecked} links, ${result.externalUrls.size} external URLs${checkExternal ? ', external verified' : ''}).`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli();
}
