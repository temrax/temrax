import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { AdapterRefusal, type PullRequest, type RevisionPair, type Vcs } from '@temrax/vcs-local';
import { checked, git, refValue } from './git.ts';
import { isObjectId, pullRef, readRecord, writeTree } from './record.ts';

const main = 'refs/heads/main';

async function requireCommit(directory: string, oid: string): Promise<void> {
  if (!isObjectId(oid)) throw new AdapterRefusal('invalid_input');
  const kind = checked(
    await git(directory, ['cat-file', '--batch-check=%(objecttype)'], oid + '\n'),
  ).trim();
  if (kind !== 'commit') throw new AdapterRefusal('invalid_input');
}

class LocalVcs implements Vcs {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  async openDraft({ id, base, head }: RevisionPair): Promise<PullRequest> {
    const ref = pullRef(id);
    await requireCommit(this.directory, base);
    await requireCommit(this.directory, head);
    const record = { version: 1, id, base, head, state: 'draft' } as const;
    const tree = await writeTree(this.directory, record);
    // JSON strings are not object edges. Keep the commits reachable when fixture branches disappear.
    const pins = `refs/temrax/revisions/${id}`;
    const result = await git(
      this.directory,
      ['update-ref', '--stdin'],
      `create ${ref} ${tree}\ncreate ${pins}/base ${base}\ncreate ${pins}/head ${head}\n`,
    );
    if (result.code !== 0 && (await refValue(this.directory, ref)))
      throw new AdapterRefusal('duplicate_id');
    checked(result);
    return record;
  }

  private async snapshot(id: number) {
    const ref = pullRef(id);
    const tree = await refValue(this.directory, ref);
    if (!tree) throw new AdapterRefusal('missing_pr');
    return { ref, tree, record: await readRecord(this.directory, tree, id) };
  }

  async read(id: number): Promise<PullRequest> {
    return (await this.snapshot(id)).record;
  }

  async ready(id: number): Promise<PullRequest> {
    const { ref, tree, record } = await this.snapshot(id);
    if (record.state === 'ready') return record;
    if (record.state !== 'draft') throw new AdapterRefusal('wrong_state');
    return this.transition(ref, tree, { ...record, state: 'ready' });
  }

  async merge(id: number): Promise<PullRequest> {
    const { ref, tree, record } = await this.snapshot(id);
    if (record.state === 'merged') return record;
    if (record.state !== 'ready') throw new AdapterRefusal('wrong_state');
    if ((await refValue(this.directory, main)) !== record.base)
      throw new AdapterRefusal('stale_base');
    const ancestry = await git(this.directory, [
      'merge-base',
      '--is-ancestor',
      record.base,
      record.head,
    ]);
    if (ancestry.code === 1) throw new AdapterRefusal('non_fast_forward');
    checked(ancestry);
    return this.transition(ref, tree, { ...record, state: 'merged' });
  }

  private async transition(ref: string, oldTree: string, next: PullRequest): Promise<PullRequest> {
    const newTree = await writeTree(this.directory, next);
    const changes = [`update ${ref} ${newTree} ${oldTree}`];
    if (next.state === 'merged') changes.push(`update ${main} ${next.head} ${next.base}`);
    const result = await git(this.directory, ['update-ref', '--stdin'], changes.join('\n') + '\n');
    if (result.code !== 0) {
      const currentTree = await refValue(this.directory, ref);
      if (currentTree === newTree) return next;
      if (currentTree !== oldTree) throw new AdapterRefusal('concurrent_edit');
      if (next.state === 'merged' && (await refValue(this.directory, main)) !== next.base) {
        throw new AdapterRefusal('stale_base');
      }
      checked(result);
    }
    return next;
  }
}

export async function createLocalVcs(path: string): Promise<Vcs> {
  const directory = resolve(path);
  try {
    await mkdir(directory);
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EEXIST') {
      throw new AdapterRefusal('invalid_repository');
    }
    throw error;
  }
  checked(
    await git(directory, [
      'init',
      '--bare',
      '--object-format=sha1',
      '--initial-branch=main',
      '--template=',
      directory,
    ]),
  );
  return new LocalVcs(directory);
}

export async function openLocalVcs(path: string): Promise<Vcs> {
  if (!path) throw new AdapterRefusal('invalid_repository');
  const directory = resolve(path);
  const details = await git(directory, [
    'rev-parse',
    '--is-bare-repository',
    '--show-object-format',
  ]);
  if (details.code !== 0 || details.output.trim() !== 'true\nsha1')
    throw new AdapterRefusal('invalid_repository');
  return new LocalVcs(directory);
}
