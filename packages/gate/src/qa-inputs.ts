import { posix } from 'node:path';
import type { EffectiveConfig } from '@temrax/core/config';
import type { PathScope } from '@temrax/schema/verify';
import { blobContents, changedPaths, trackedEntries, type GitRepository } from '@temrax/verify';
import { foldPath, isJudgedAffected, type ReferenceSide } from './qa-references.ts';
import { coveredPaths, protectedImport } from './required.ts';

interface SideSources extends ReferenceSide {
  /** Judged paths present on this side whose content is non-regular, contains NUL, or is invalid UTF-8. */
  readonly unreadable: ReadonlySet<string>;
}

const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

function decodeReadableText(bytes: Uint8Array): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return undefined;
  }
}

function collectJsPackages(manifests: readonly [string, string][]) {
  const knownJsPackages = new Set<string>();
  const workspaceRoots = new Map<string, Set<string>>();
  for (const [path, raw] of manifests) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const record = parsed as Record<string, unknown>;
    if (typeof record['name'] === 'string' && record['name']) {
      const name = record['name'].toLowerCase();
      knownJsPackages.add(name);
      const dir = posix.dirname(foldPath(path));
      const roots = workspaceRoots.get(name) ?? new Set<string>();
      roots.add(dir === '.' ? '' : dir);
      workspaceRoots.set(name, roots);
    }
    for (const field of [
      'dependencies',
      'devDependencies',
      'peerDependencies',
      'optionalDependencies',
    ]) {
      const section = record[field];
      if (!section || typeof section !== 'object' || Array.isArray(section)) continue;
      for (const dep of Object.keys(section)) knownJsPackages.add(dep.toLowerCase());
    }
  }
  return { knownJsPackages, workspaceRoots };
}

async function sources(
  git: GitRepository,
  commit: string,
  judged: ReadonlySet<string>,
): Promise<SideSources> {
  const tracked = await trackedEntries(git, commit);
  const links = new Set<string>();
  const unreadable = new Set<string>();
  const toRead: { path: string; object: string; isManifest: boolean }[] = [];
  for (const entry of tracked) {
    if (entry.mode === '120000') {
      links.add(foldPath(entry.path));
      if (judged.has(entry.path)) unreadable.add(entry.path);
      continue;
    }
    if (entry.mode !== '100644' && entry.mode !== '100755') {
      if (judged.has(entry.path)) unreadable.add(entry.path);
      continue;
    }
    const isManifest = /(?:^|\/)package\.json$/u.test(entry.path);
    if (judged.has(entry.path) || isManifest) {
      toRead.push({ path: entry.path, object: entry.object, isManifest });
    }
  }
  const blobs = await blobContents(
    git,
    toRead.map((entry) => entry.object),
  );
  const files = new Map<string, string>();
  const manifests: [string, string][] = [];
  for (const entry of toRead) {
    const text = decodeReadableText(blobs.get(entry.object)!);
    if (judged.has(entry.path)) {
      if (text === undefined) unreadable.add(entry.path);
      else files.set(entry.path, text);
    }
    if (entry.isManifest && text !== undefined) manifests.push([entry.path, text]);
  }
  const { knownJsPackages, workspaceRoots } = collectJsPackages(manifests);
  return { files, unreadable, links, knownJsPackages, workspaceRoots };
}

/** QA may predate the first edit. Take the subject from the pull request now. */
export async function qaInputs(
  git: GitRepository,
  base: string,
  head: string,
  paths: PathScope,
  config: EffectiveConfig,
) {
  const authored = await changedPaths(git, base, head);
  const judged = new Set(coveredPaths(paths, authored));
  const changed = new Set(authored.map(foldPath));
  const snapshots = new Map<string, Promise<SideSources>>();
  function snapshot(commit: string) {
    // Historical endpoints supply manifest names and tracked links. Judge the current delivery on its two sides.
    const files = commit === base || commit === head ? judged : new Set<string>();
    if (!snapshots.has(commit)) snapshots.set(commit, sources(git, commit, files));
    return snapshots.get(commit)!;
  }
  return async (moved: readonly string[], bound: string, tip: string) => {
    if (!judged.size || !moved.length) return false;
    if (coveredPaths([...judged], moved).length) return true;
    const inRole = (path: string) => coveredPaths(paths, [path]).length > 0;
    const planMoved = coveredPaths(paths, moved).length > 0;
    const snapshotsRead = await Promise.allSettled(
      [base, head, ...new Set([bound, tip])].map(snapshot),
    ).then((settled) => {
      const list: SideSources[] = [];
      for (const item of settled) {
        if (item.status === 'rejected') throw item.reason;
        list.push(item.value);
      }
      return list;
    });
    const workspaceRoots = new Map<string, Set<string>>();
    // A link can survive only in the original plan after integration.
    const links = new Set<string>();
    for (const snap of snapshotsRead) {
      for (const link of snap.links) links.add(link);
      for (const [name, folders] of snap.workspaceRoots) {
        const roots = workspaceRoots.get(name) ?? new Set<string>();
        for (const folder of folders) roots.add(folder);
        workspaceRoots.set(name, roots);
      }
    }
    const contexts = snapshotsRead.slice(0, 2).map((side) => ({ ...side, workspaceRoots, links }));
    const reviewed: string[] = [];
    const qaOnly: string[] = [];
    for (const path of moved) {
      const folded = foldPath(path);
      if (changed.has(folded) || links.has(folded) || protectedImport(config, path)) {
        reviewed.push(path);
        qaOnly.push(path);
      } else if (inRole(path) || posix.basename(folded) === 'conftest.py') {
        // The reference check distinguishes governing Python fixtures from siblings.
        qaOnly.push(path);
      }
    }
    for (const path of judged) {
      const relevant = protectedImport(config, path) ? reviewed : qaOnly;
      for (const side of contexts) {
        if (side.unreadable.has(path)) {
          if (planMoved) return true;
          continue;
        }
        const text = side.files.get(path);
        if (text === undefined) continue;
        if (isJudgedAffected(path, text, side, relevant, inRole, planMoved)) return true;
      }
    }
    return false;
  };
}
