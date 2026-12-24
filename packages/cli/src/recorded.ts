// What the observer cannot record on this computer, told before the work. One sentence for each client.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { MarkClient } from '@temrax/telemetry';

interface Client {
  /** Where it keeps its sessions, below the user's home folder. One of them is enough. */
  readonly folders: readonly string[];
  /** What its session files leave out, or `null` for nothing that the reports show. */
  readonly missing: string | null;
}

const clients: Readonly<Record<MarkClient, Client>> = {
  'claude-code': {
    folders: ['.claude/projects'],
    missing: 'how the answers of a subagent were paid',
  },
  codex: { folders: ['.codex/sessions', '.codex/archived_sessions'], missing: null },
  antigravity: {
    folders: ['.gemini/antigravity/brain', '.gemini/antigravity-cli/brain'],
    missing: 'the working time and how the answers were paid',
  },
};

/** One sentence for each client. No session file is opened. */
export function recordingOf(home: string): Record<MarkClient, string> {
  const sentence = ({ folders, missing }: Client) => {
    if (!folders.some((folder) => existsSync(join(home, folder))))
      return `Nothing is recorded: there is no folder ${folders.map((folder) => `~/${folder}`).join(' or ')}.`;
    return missing === null
      ? 'Everything the reports show is recorded.'
      : `Not recorded: ${missing}. The client does not write it down.`;
  };
  return {
    'claude-code': sentence(clients['claude-code']),
    codex: sentence(clients.codex),
    antigravity: sentence(clients.antigravity),
  };
}
