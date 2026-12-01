import { posix, win32 } from 'node:path';
import type {
  AccessCollection,
  AccessDecision,
  AccessEvidence,
  AccessPolicy,
  AccessReason,
  AccessRequest,
  FileFacts,
  FileIdentity,
  Lookup,
  PathFileSystem,
  PathFlavour,
  ResolvedPath,
} from './access-types.ts';
import { nativePathFileSystem } from './path-filesystem.ts';
import { isPathText } from './path-encoding.ts';

function paths(flavour: PathFlavour) {
  return flavour === 'win32' ? win32 : posix;
}
function fold(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => String.fromCharCode(letter.charCodeAt(0) + 32));
}
function segments(value: string, flavour: PathFlavour): string[] {
  return value
    .slice(paths(flavour).parse(value).root.length)
    .split(flavour === 'win32' ? /[\\/]/ : /\//)
    .filter(Boolean);
}
function validPath(value: string, flavour: PathFlavour): boolean {
  if (!isPathText(value) || !paths(flavour).isAbsolute(value)) return false;
  if (
    flavour === 'win32' &&
    !(/^[A-Za-z]:[\\/]/.test(value) || /^[\\/]{2}[^\\/.?:]+[\\/][^\\/]+[\\/]/.test(value))
  )
    return false;
  return segments(value, flavour).every(
    (part) =>
      part !== '.' &&
      part !== '..' &&
      !/[\x00-\x1f\x7f:<>"|?*\\]/.test(part) &&
      !/[. ]$/.test(part) &&
      !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
  );
}
function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.device === right.device && left.inode === right.inode;
}
function validFacts(value: FileFacts): boolean {
  return (
    /^(0|[1-9][0-9]*)$/.test(value.device) &&
    /^[1-9][0-9]*$/.test(value.inode) &&
    /^[1-9][0-9]*$/.test(value.links) &&
    ['file', 'directory', 'link', 'other'].includes(value.kind)
  );
}
function found<T>(result: Lookup<T>): T {
  if (result.status !== 'found') throw new Error('Unresolved filesystem observation');
  return result.value;
}
async function readFacts(path: string, filesystem: PathFileSystem): Promise<FileFacts> {
  const value = found(await filesystem.stat(path));
  if (!validFacts(value)) throw new Error('Ambiguous filesystem identity');
  return value;
}
async function ancestors(path: string, filesystem: PathFileSystem): Promise<FileIdentity[]> {
  const result: FileIdentity[] = [];
  const syntax = paths(filesystem.flavour);
  for (let current = path; ; current = syntax.dirname(current)) {
    const value = await readFacts(current, filesystem);
    if (value.kind !== 'directory') throw new Error('Ancestor is not a directory');
    result.push(value);
    if (current === syntax.dirname(current)) return result;
  }
}
async function resolveTarget(path: string, filesystem: PathFileSystem): Promise<ResolvedPath> {
  const syntax = paths(filesystem.flavour);
  const parent = found(await filesystem.realpath(syntax.dirname(path)));
  if (!validPath(parent, filesystem.flavour)) throw new Error('Invalid resolved parent');
  const entryAncestors = await ancestors(parent, filesystem);
  const entryPath = syntax.join(parent, syntax.basename(path));
  const entry = await filesystem.lstat(path);
  if (entry.status === 'not_found') {
    return {
      path: entryPath,
      entryPath,
      facts: null,
      ancestors: entryAncestors,
      entryAncestors,
    };
  }
  found(entry); // A dangling link is found by lstat and cannot enter the creation path.
  const canonical = found(await filesystem.realpath(path));
  if (!validPath(canonical, filesystem.flavour)) throw new Error('Invalid resolved path');
  const facts = await readFacts(canonical, filesystem);
  return {
    path: canonical,
    entryPath,
    facts,
    entryAncestors,
    ancestors: await ancestors(
      facts.kind === 'directory' ? canonical : syntax.dirname(canonical),
      filesystem,
    ),
  };
}
async function resolvePolicyPaths(
  values: readonly string[],
  filesystem: PathFileSystem,
  directory: boolean,
): Promise<FileIdentity[]> {
  return Promise.all(
    values.map(async (path) => {
      if (!validPath(path, filesystem.flavour)) throw new Error('Invalid policy path');
      const canonical = found(await filesystem.realpath(path));
      const value = await readFacts(canonical, filesystem);
      if (directory && value.kind !== 'directory')
        throw new Error('Policy root is not a directory');
      return value;
    }),
  );
}
function refused(reason: AccessReason): AccessCollection {
  return { resolved: false, refusal: { allowed: false, reason } };
}

export async function collectAccessEvidence(
  request: AccessRequest,
  policy: AccessPolicy,
  filesystem: PathFileSystem = nativePathFileSystem,
): Promise<AccessCollection> {
  if (!request || !['read', 'write'].includes(request.operation)) return refused('invalid_request');
  const capturedRequest = { operation: request.operation, path: request.path };
  if (!validPath(capturedRequest.path, filesystem.flavour)) return refused('invalid_path');
  let writeDirectories: FileIdentity[], keyFiles: FileIdentity[], gitMetadata: FileIdentity[];
  try {
    [writeDirectories, keyFiles, gitMetadata] = await Promise.all([
      resolvePolicyPaths(policy.writeDirectories, filesystem, true),
      resolvePolicyPaths(policy.keyFiles, filesystem, false),
      resolvePolicyPaths(policy.gitMetadata, filesystem, false),
    ]);
  } catch {
    return refused('policy_unresolved');
  }
  try {
    return {
      resolved: true,
      evidence: {
        flavour: filesystem.flavour,
        request: capturedRequest,
        target: await resolveTarget(capturedRequest.path, filesystem),
        writeDirectories,
        keyFiles,
        gitMetadata,
      },
    };
  } catch {
    return refused('path_unresolved');
  }
}

/** Pure policy over a trusted observation; consult no ambient filesystem or platform. */
export function decideRestrictedAccess(evidence: AccessEvidence): AccessDecision {
  const { request, target, flavour, writeDirectories, keyFiles, gitMetadata } = evidence;
  const names = [
    ...segments(request.path, flavour),
    ...segments(target.path, flavour),
    ...segments(target.entryPath, flavour),
  ].map(fold);
  const lineage = [
    ...(target.facts ? [target.facts] : []),
    ...target.ancestors,
    ...target.entryAncestors,
  ];
  if (
    names.includes('.git') ||
    gitMetadata.some((protectedPath) => lineage.some((item) => sameIdentity(item, protectedPath)))
  )
    return { allowed: false, reason: 'git_metadata' };
  if (
    names.some(
      (name) =>
        name.startsWith('.env') ||
        name.endsWith('.key') ||
        name.endsWith('.pem') ||
        name.startsWith('id_'),
    ) ||
    keyFiles.some((key) => lineage.some((item) => sameIdentity(item, key)))
  )
    return { allowed: false, reason: 'key_file' };
  if (request.operation === 'read')
    return target.facts ? { allowed: true } : { allowed: false, reason: 'path_unresolved' };
  if (target.facts && target.facts.kind !== 'file')
    return { allowed: false, reason: 'not_regular_file' };
  if (![request.path, target.path].every((path) => fold(paths(flavour).extname(path)) === '.md'))
    return { allowed: false, reason: 'not_markdown' };
  if (target.facts && target.facts.links !== '1')
    return { allowed: false, reason: 'multiple_links' };
  if (
    ![target.ancestors, target.entryAncestors].every((lineage) =>
      writeDirectories.some((directory) =>
        lineage.some((ancestor) => sameIdentity(ancestor, directory)),
      ),
    )
  )
    return { allowed: false, reason: 'outside_write_directories' };
  return { allowed: true };
}

export async function checkRestrictedAccess(
  request: AccessRequest,
  policy: AccessPolicy,
  filesystem: PathFileSystem = nativePathFileSystem,
): Promise<AccessDecision> {
  const collected = await collectAccessEvidence(request, policy, filesystem);
  return collected.resolved ? decideRestrictedAccess(collected.evidence) : collected.refusal;
}
