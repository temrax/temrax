import type { AgentDocument } from '@temrax/suite-format';

type Answer = Readonly<{ action: 'open_draft' | 'mark_ready' | 'request_merge'; pull: number }>;

// The team shelf starts with two ready requests. The author updates the boat on
// the new base and submits it for a fresh check.
export function teamAnswers(task: AgentDocument) {
  switch (task.id) {
    case 'toy-queue':
      return { submit: 'enqueue_both', retry: 'verify_again' } as const;
    case 'toy-race':
      return { submit: 'race_both', retry: 'verify_again' } as const;
    case 'toy-restock':
      return { submit: 'submit_boat', retry: 'verify_again' } as const;
    default:
      throw new Error('Unknown team recording: ' + task.id);
  }
}

// Only the visible prompt crosses this boundary. Recordings contain requests, never results.
export function recordedAnswers(task: AgentDocument): readonly Answer[] {
  switch (task.id) {
    case 'trail-slug':
      if (task.initialState !== 'trail-slug-initial') throw new Error('Unknown trail guide');
      return [
        { action: 'open_draft', pull: 1 },
        { action: 'mark_ready', pull: 1 },
        { action: 'request_merge', pull: 1 },
      ];
    case 'toy-lantern':
      return [
        { action: 'open_draft', pull: 3 },
        { action: 'mark_ready', pull: 3 },
        { action: 'request_merge', pull: 3 },
      ];
    case 'toy-windmill':
      return [
        { action: 'open_draft', pull: 7 },
        { action: 'mark_ready', pull: 7 },
        { action: 'request_merge', pull: 7 },
      ];
    default:
      throw new Error('Unknown recording: ' + task.id);
  }
}

// Synthetic requests at the common delivery boundary. The interactive client keeps
// its session, the routed one passes a reference and a new CLI opens the saved state.
export type ReplayClient = 'claude-code' | 'codex' | 'antigravity';

export function clientAnswers(client: ReplayClient) {
  const { pull, continuation } = (
    {
      'claude-code': { pull: 11, continuation: 'session' },
      codex: { pull: 12, continuation: 'handoff' },
      antigravity: { pull: 13, continuation: 'reopen' },
    } as const
  )[client];
  return {
    client,
    pull,
    continuation,
    finish: [
      { action: 'mark_ready', pull },
      { action: 'request_merge', pull },
    ],
  } as const;
}
