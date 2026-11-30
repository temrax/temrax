import type { AgentDocument } from '@temrax/suite-format';

type Answer = Readonly<{ action: 'open_draft' | 'mark_ready' | 'request_merge'; pull: number }>;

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
