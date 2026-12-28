import { randomUUID } from 'node:crypto';
import { readdirSync } from 'node:fs';

export interface StartRequest {
  readonly id: string;
  readonly read: 'latest' | 'all';
}

/** Only the caller can bring an ID that needs replay. Keep the choice across reservation races. */
export function startRequest(id: string | undefined): StartRequest {
  return id === undefined ? { id: randomUUID(), read: 'latest' } : { id, read: 'all' };
}

// Publishing N + 1 requires terminal proof for N. Nothing renumbers or retires a generation.
// Only the latest can still be active, but even a fresh request must refuse a gap.
export function generations(slot: string, read: 'latest' | 'all'): number[] {
  const names = new Set<string>();
  for (const entry of readdirSync(slot, { withFileTypes: true })) {
    if (!entry.name.startsWith('generation-')) continue;
    if (!entry.isDirectory()) throw new Error('invalid-generation');
    names.add(entry.name);
  }
  const result: number[] = [];
  for (let generation = 1; generation <= names.size; generation++) {
    if (!names.has('generation-' + generation)) throw new Error('invalid-generation');
    if (read === 'all' || generation === names.size) result.push(generation);
  }
  return result;
}
