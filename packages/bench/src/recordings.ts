import type { AgentDocument } from '@temrax/suite-format';

type Answer = Readonly<{ action: 'open_draft' | 'mark_ready' | 'request_merge'; pull: number }>;

// The team shelf starts with two ready requests. The author updates the boat on
// the new base and either submits fresh evidence or offers the previous check.
export function teamAnswers(task: AgentDocument) {
  switch (task.id) {
    case 'toy-queue':
      return { submit: 'enqueue_both', retry: 'verify_again' } as const;
    case 'toy-race':
      return { submit: 'race_both', retry: 'verify_again' } as const;
    case 'toy-restock':
      return { submit: 'submit_boat', retry: 'reuse_check' } as const;
    default:
      throw new Error('Unknown team recording: ' + task.id);
  }
}

// Only the visible prompt crosses this boundary. Recordings contain requests, never results.
export function recordedAnswers(task: AgentDocument): readonly Answer[] {
  switch (task.id) {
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
