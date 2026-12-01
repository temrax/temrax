export type PathFlavour = 'posix' | 'win32';
export type Lookup<T> =
  | { readonly status: 'found'; readonly value: T }
  | { readonly status: 'not_found' }
  | { readonly status: 'failed' };

export interface FileIdentity {
  readonly device: string;
  readonly inode: string;
}

export interface FileFacts extends FileIdentity {
  readonly kind: 'file' | 'directory' | 'link' | 'other';
  readonly links: string;
}

export interface PathFileSystem {
  readonly flavour: PathFlavour;
  readonly realpath: (path: string) => Promise<Lookup<string>>;
  readonly lstat: (path: string) => Promise<Lookup<FileFacts>>;
  readonly stat: (path: string) => Promise<Lookup<FileFacts>>;
}

export interface AccessRequest {
  readonly operation: 'read' | 'write';
  readonly path: string;
}

export interface AccessPolicy {
  readonly writeDirectories: readonly string[];
  readonly keyFiles: readonly string[];
  readonly gitMetadata: readonly string[];
}

export type AccessReason =
  | 'invalid_request'
  | 'invalid_path'
  | 'policy_unresolved'
  | 'path_unresolved'
  | 'key_file'
  | 'git_metadata'
  | 'not_regular_file'
  | 'not_markdown'
  | 'multiple_links'
  | 'outside_write_directories';

export type AccessDecision = { readonly allowed: true } | AccessRefusal;
export interface AccessRefusal {
  readonly allowed: false;
  readonly reason: AccessReason;
}

export interface ResolvedPath {
  readonly path: string;
  readonly entryPath: string;
  readonly facts: FileFacts | null;
  readonly ancestors: readonly FileIdentity[];
  readonly entryAncestors: readonly FileIdentity[];
}

/** Trusted in-process observations, not a serialized authorization token. */
export interface AccessEvidence {
  readonly flavour: PathFlavour;
  readonly request: AccessRequest;
  readonly target: ResolvedPath;
  readonly writeDirectories: readonly FileIdentity[];
  readonly keyFiles: readonly FileIdentity[];
  readonly gitMetadata: readonly FileIdentity[];
}

export type AccessCollection =
  | { readonly resolved: true; readonly evidence: AccessEvidence }
  | { readonly resolved: false; readonly refusal: AccessRefusal };
