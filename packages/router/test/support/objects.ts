// An in-memory Git object database for tests: objects are stored under the ids Git would give
// them (SHA-1 or SHA-256 over header and content), so the view checks them like real objects.
import { Buffer } from 'node:buffer';
import { objectId } from '../../src/index.ts';
import type { GitObject, GitObjects } from '../../src/index.ts';

export type FileSpec =
  | string
  | Uint8Array
  | { readonly link: string }
  | { readonly submodule: string }
  | { readonly executable: string };

export interface MemoryObjects extends GitObjects {
  readonly store: Map<string, GitObject>;
  // Reads served, in order.
  readonly reads: string[];
  put(type: string, bytes: Uint8Array): string;
  // A commit whose tree holds the given files (paths with `/`).
  commit(files: Readonly<Record<string, FileSpec>>): string;
}

const text = (value: string) => new Uint8Array(Buffer.from(value, 'utf8'));

export function memoryObjects(length: 40 | 64 = 40): MemoryObjects {
  const store = new Map<string, GitObject>();
  const reads: string[] = [];
  const put = (type: string, bytes: Uint8Array) => {
    const id = objectId(type, bytes, length);
    store.set(id, { type, bytes });
    return id;
  };
  // Tree entries sort by name, a directory as if its name ended with "/", as Git sorts them.
  const tree = (entries: { mode: string; name: Uint8Array; id: string }[]) => {
    const key = (entry: { mode: string; name: Uint8Array }) =>
      Buffer.concat([entry.name, entry.mode === '40000' ? Buffer.from('/') : Buffer.alloc(0)]);
    entries.sort((a, b) => Buffer.compare(key(a), key(b)));
    return put(
      'tree',
      Buffer.concat(
        entries.flatMap((entry) => [
          Buffer.from(`${entry.mode} `),
          entry.name,
          Buffer.from([0]),
          Buffer.from(entry.id, 'hex'),
        ]),
      ),
    );
  };
  const build = (files: Readonly<Record<string, FileSpec>>): string => {
    const here: { mode: string; name: Uint8Array; id: string }[] = [];
    const folders = new Map<string, Record<string, FileSpec>>();
    for (const [path, spec] of Object.entries(files)) {
      const slash = path.indexOf('/');
      if (slash >= 0) {
        const folder = path.slice(0, slash);
        folders.set(folder, { ...folders.get(folder), [path.slice(slash + 1)]: spec });
        continue;
      }
      const name = text(path);
      if (typeof spec === 'string')
        here.push({ mode: '100644', name, id: put('blob', text(spec)) });
      else if (spec instanceof Uint8Array)
        here.push({ mode: '100644', name, id: put('blob', spec) });
      else if ('link' in spec)
        here.push({ mode: '120000', name, id: put('blob', text(spec.link)) });
      else if ('executable' in spec)
        here.push({ mode: '100755', name, id: put('blob', text(spec.executable)) });
      else here.push({ mode: '160000', name, id: spec.submodule });
    }
    for (const [folder, inner] of folders)
      here.push({ mode: '40000', name: text(folder), id: build(inner) });
    return tree(here);
  };
  return {
    store,
    reads,
    put,
    commit: (files) =>
      put(
        'commit',
        text(
          `tree ${build(files)}\nauthor Example <example@example.com> 0 +0000\ncommitter Example <example@example.com> 0 +0000\n\ninvented commit\n`,
        ),
      ),
    read: async (id) => {
      reads.push(id);
      const object = store.get(id);
      if (!object) throw new Error('missing object');
      return object;
    },
  };
}
