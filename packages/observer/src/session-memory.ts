import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { JournalEntry } from '@temrax/schema/observer-event';
import type { JournalDestination } from './destination.ts';
import { sha256 } from './digest.ts';
import { readJournal, type JournalTip } from './journal.ts';
import { namespaceFolder, type StreamLayout } from './layout.ts';
import { memoryFile } from './memory-file.ts';

const defaultName = 'session-readings.json';
const limit = 16 * 1024 * 1024;

interface Saved<T> {
  readonly scope: string;
  readonly tip: JournalTip;
  readonly files: readonly [string, T][];
}

/** Disposable reading hints, never a source of events or amounts. A gap in the
 * journal or an unreadable, old or incomplete index costs a fresh reading. */
export async function sessionMemory<T>(
  layout: StreamLayout,
  destination: JournalDestination | null,
  seen: Map<string, JournalEntry>,
  context: unknown,
  name: string = defaultName,
) {
  const scope = sha256(JSON.stringify([1, layout.stream, layout.privateAccount, context]));
  let priorChecksum: string | null = null;
  let priorTip: JournalTip | null = null;
  async function load() {
    if (!destination) return;
    try {
      const folder = namespaceFolder(layout, layout.streamLevels, false);
      const stat = lstatSync(join(folder, name));
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) return;
      const saved = memoryFile(folder, name).read() as { checksum: string; data: Saved<T> };
      if (saved.data.scope !== scope || sha256(JSON.stringify(saved.data)) !== saved.checksum)
        return;
      const journal = await readJournal(destination, { account: layout.privateAccount, seen });
      const { sequence, hash } = saved.data.tip;
      if (journal.invalid || journal.outOfChain || !journal.tip) return;
      // A later ordinary append retains this exact prefix. A new journal must start over.
      const previous =
        journal.tip.sequence === sequence
          ? journal.tip.hash
          : journal.entries[sequence + 1]?.previous;
      if (previous !== hash) return;
      priorChecksum = saved.checksum;
      priorTip = saved.data.tip;
      return new Map(saved.data.files);
    } catch {
      return;
    }
  }
  const prior = await load();
  const next = new Map<string, T>();
  return {
    get: (key: string) => prior?.get(key),
    set(key: string, value: T) {
      next.set(key, value);
    },
    keep(tip: JournalTip | null) {
      if (!destination || !tip || !next.size) return;
      try {
        const data = { scope, tip, files: [...next] };
        const text = JSON.stringify(data);
        if (Buffer.byteLength(text) > limit - 128) return;
        const checksum = sha256(text);
        if (
          priorChecksum === checksum &&
          priorTip?.sequence === tip.sequence &&
          priorTip?.hash === tip.hash
        )
          return;
        const folder = namespaceFolder(layout, layout.streamLevels, true);
        memoryFile(folder, name).keep({ checksum, data });
      } catch {
        /* A concurrent writer, a sharing violation or a full disk just loses these hints. */
      }
    },
  };
}
