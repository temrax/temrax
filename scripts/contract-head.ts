import { closeSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs';
import { isAbsolute } from 'node:path';

import {
  ConfigRefusal,
  fromVersion5,
  mergeGovernanceSettings,
  resolveConfig,
} from '../packages/core/src/config.ts';
import type { EffectiveConfig } from '../packages/core/src/config.ts';
import { evidenceSettings } from '../packages/core/src/evidence.ts';
import type { ContractHeadV2 } from '../packages/schema/src/verify.ts';
import { parseVerifyRecord } from '../packages/schema/src/verify.ts';
import { recordDigest } from '../packages/verify/src/canonical.ts';
import {
  authorizedContract,
  resolveChain,
  storeContract,
  type ContractStore,
} from '../packages/verify/src/contract-store.ts';
import { VerifyRefusal } from '../packages/verify/src/refusal.ts';
import { blobAtBase, CONFIG_PATH, resolveCommit, StarterRefusal } from './pinned-review.ts';

// Writes one authorized version-2 contract head into the contract store of a records repository
// (`docs/design/config-v5-contract-head-v2.md`, "Binding"). The rules come from the configuration
// at the tip of `origin/main` of that repository, never from a working tree: the store's ref
// (`evidence.git.contractRef`), the listed approvers and the model profiles. The library decides
// whether the head is the package's next authorized revision; this script names the cause first.
// `docs/delivery/contract-heads.md` is the procedure.
//
//   node scripts/contract-head.ts --repository <records repository> --head <file> [--git <file>]
//
// Exit codes: 0 stored (or stored already and still the package's contract); 3 refused, nothing
// written. One JSON line on standard output either way.

/** The base the rules are read from: the tip of `main` as the records repository last fetched it. */
export const BASE_REF = 'refs/remotes/origin/main';
const MAXIMUM_HEAD_BYTES = 1024 * 1024;

const OPTIONS = { '--repository': 'value', '--head': 'value', '--git': 'value' } as const;
type OptionName = keyof typeof OPTIONS;

export type RefusalCode =
  | 'usage'
  | 'base_unknown'
  | 'config_unreadable'
  | 'contract_store_unconfigured'
  | 'head_unreadable'
  | 'invalid_contract'
  | 'profile_unknown'
  | 'chain_broken'
  | 'approver_unlisted'
  | 'narrowing_unapproved'
  | 'contract_store_broken';

/** A refusal: nothing was written. */
export class HeadRefusal extends Error {
  readonly code: RefusalCode;
  constructor(code: RefusalCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface HeadOptions {
  readonly repository: string;
  readonly head: string;
  readonly git: string;
}

export function parseOptions(argv: readonly string[]): HeadOptions {
  const values = new Map<OptionName, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index]!;
    const value = argv[index + 1];
    if (!Object.hasOwn(OPTIONS, name)) throw new HeadRefusal('usage', `unknown option ${name}`);
    if (values.has(name as OptionName)) throw new HeadRefusal('usage', `${name} is given twice`);
    if (value === undefined || value.startsWith('--'))
      throw new HeadRefusal('usage', `${name} takes a value`);
    values.set(name as OptionName, value);
  }
  const path = (name: '--repository' | '--head') => {
    const value = values.get(name);
    if (value === undefined) throw new HeadRefusal('usage', `${name} is required`);
    if (!isAbsolute(value)) throw new HeadRefusal('usage', `${name} takes an absolute path`);
    return value;
  };
  return {
    repository: path('--repository'),
    head: path('--head'),
    git: gitOption(values.get('--git')),
  };
}

/** The Git executable: absolute, as verify's Git runner requires; by default the starter's. */
function gitOption(value: string | undefined): string {
  if (value === undefined)
    return process.platform === 'win32' ? 'C:\\Program Files\\Git\\cmd\\git.exe' : '/usr/bin/git';
  if (!isAbsolute(value)) throw new HeadRefusal('usage', '--git takes an absolute path');
  return value;
}

/**
 * The effective configuration at the base; it must be version 5 or later, which names the contract
 * store.
 */
export function baseConfig(git: string, repository: string): EffectiveConfig {
  let base: string | null;
  try {
    base = resolveCommit(git, repository, BASE_REF);
  } catch (error) {
    if (error instanceof StarterRefusal) throw new HeadRefusal('base_unknown', error.message);
    throw error;
  }
  if (base === null)
    throw new HeadRefusal('base_unknown', `${BASE_REF} names no commit of the records repository`);
  let config: EffectiveConfig;
  try {
    const bytes = blobAtBase(git, repository, base, CONFIG_PATH);
    config = resolveConfig({
      project: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes),
    });
  } catch (error) {
    if (
      error instanceof StarterRefusal ||
      error instanceof ConfigRefusal ||
      error instanceof TypeError
    )
      throw new HeadRefusal('config_unreadable', `${CONFIG_PATH} at the base cannot be read`);
    throw error;
  }
  if (!fromVersion5(config))
    throw new HeadRefusal(
      'contract_store_unconfigured',
      'the configuration at the base is older than version 5 and names no contract store',
    );
  return config;
}

/** The head file, read exactly as a version-2 contract head. */
export function readHead(path: string): ContractHeadV2 {
  let text: string;
  try {
    if (!lstatSync(path).isFile()) throw new Error('not a file');
    const descriptor = openSync(path, 'r');
    try {
      if (fstatSync(descriptor).size > MAXIMUM_HEAD_BYTES) throw new Error('too large');
      const bytes = Buffer.alloc(MAXIMUM_HEAD_BYTES + 1);
      let length = 0;
      for (;;) {
        const read = readSync(descriptor, bytes, length, bytes.length - length, null);
        if (read === 0) break;
        length += read;
        if (length > MAXIMUM_HEAD_BYTES) throw new Error('too large');
      }
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(
        bytes.subarray(0, length),
      );
    } finally {
      closeSync(descriptor);
    }
  } catch {
    throw new HeadRefusal('head_unreadable', 'the head file cannot be read');
  }
  let head;
  try {
    head = parseVerifyRecord(text, 'contract-head');
  } catch {
    throw new HeadRefusal('invalid_contract', 'the head file is no contract head');
  }
  if (head.schemaVersion !== 2)
    throw new HeadRefusal('invalid_contract', 'only a version-2 head enters the contract store');
  return head;
}

export interface Stored {
  readonly package: string;
  readonly revision: number;
  readonly digest: string;
  readonly repeated: boolean;
}

/** Writes `head` into the contract store of the base's configuration, or refuses. */
export async function writeHead(options: HeadOptions): Promise<Stored> {
  const config = baseConfig(options.git, options.repository);
  const head = readHead(options.head);
  const { authorizer } = head;
  // The architect authorizes with a model profile of the base, or none; a model is never an
  // approver, and an approver must be listed (the library checks that below).
  if (
    authorizer.role === 'architect' &&
    authorizer.profile !== null &&
    !config.models.some((model) => model.id === authorizer.profile)
  )
    throw new HeadRefusal(
      'profile_unknown',
      'the authorizing profile is no model profile of the base',
    );
  const { approvers } = mergeGovernanceSettings(config);
  const store: ContractStore = {
    repository: options.repository,
    git: options.git,
    ref: evidenceSettings(config).git.contractRef!,
  };
  const digest = recordDigest(head);
  try {
    const before = await authorizedContract(store, head.package, approvers);
    if (before.outcome === 'unauthorized')
      throw new HeadRefusal(
        before.reason,
        `the stored chain breaks at revision ${before.revision}`,
      );
    const revisions = before.outcome === 'authorized' ? before.revisions : [];
    const repeated = before.outcome === 'authorized' && before.latest.digest === digest;
    if (!repeated) {
      const after = resolveChain([...revisions, { head, digest }], head.package, approvers);
      if (after.outcome === 'unauthorized')
        throw new HeadRefusal(after.reason, `revision ${after.revision} would not be authorized`);
    }
    await storeContract(store, head, approvers);
    return { package: head.package, revision: head.revision, digest, repeated };
  } catch (error) {
    if (error instanceof VerifyRefusal)
      throw new HeadRefusal(
        error.code === 'contract_store_broken' ? 'contract_store_broken' : 'invalid_contract',
        `the contract store refused the head (${error.code})`,
      );
    throw error;
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  try {
    const stored = await writeHead(parseOptions(argv));
    process.stdout.write(`${JSON.stringify({ outcome: 'stored', ...stored })}\n`);
    return 0;
  } catch (error) {
    if (!(error instanceof HeadRefusal)) throw error;
    process.stdout.write(
      `${JSON.stringify({ outcome: 'refused', code: error.code, message: error.message })}\n`,
    );
    return 3;
  }
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
