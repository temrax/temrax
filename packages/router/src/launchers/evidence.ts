import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { decodeNativePath } from '@temrax/core';
import type { ModelEvidence } from '../providers/codex-cli.ts';
export const THREAD = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export function sessionEvidence(thread: string, records: readonly string[]): ModelEvidence | null {
  if (!THREAD.test(thread) || records.length !== 1) return null;
  try {
    const events = records[0]!
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { type: string; payload: Record<string, unknown> });
    const sessions = events.filter((event) => event.type === 'session_meta');
    if (sessions.length !== 1 || sessions[0]!.payload.id !== thread) return null;
    const turns = events.filter((event) => event.type === 'turn_context');
    if (!turns.length) return null;
    const models = new Set(turns.map((event) => event.payload.model));
    const efforts = new Set(
      turns.map((event) => event.payload.effort ?? event.payload.reasoning_effort ?? null),
    );
    if (models.size !== 1 || efforts.size !== 1) return null;
    const model = [...models][0],
      effort = [...efforts][0];
    return typeof model === 'string' && (effort === null || typeof effort === 'string')
      ? { model, effort }
      : null;
  } catch {
    return null;
  }
}
export async function nativeModelEvidence(
  home: string,
  thread: string,
): Promise<ModelEvidence | null> {
  if (!THREAD.test(thread)) return null;
  const records: string[] = [];
  try {
    const walk = async (folder: string): Promise<void> => {
      if (!(await lstat(folder)).isDirectory()) throw new Error('invalid-record-directory');
      for (const bytes of await readdir(folder, { encoding: 'buffer' })) {
        const name = decodeNativePath(bytes),
          path = join(folder, name),
          entry = await lstat(path);
        if (entry.isSymbolicLink()) throw new Error('linked-record');
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile() && name.endsWith(thread + '.jsonl'))
          records.push(decodeNativePath(await readFile(path)));
      }
    };
    await walk(join(home, 'sessions'));
    return sessionEvidence(thread, records);
  } catch {
    return null;
  }
}
