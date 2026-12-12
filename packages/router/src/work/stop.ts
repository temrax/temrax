import { RouterRefusal } from '../refusal.ts';

interface Controls {
  readonly signal?: AbortSignal | undefined;
  readonly deadline: number;
}

export function workStop(controls: Controls) {
  if (controls.signal?.aborted) return 'aborted';
  if (Date.now() >= controls.deadline) return 'deadline';
  return null;
}

export function checkBeforeLaunch(controls: Controls) {
  const cause = workStop(controls);
  if (cause) throw new RouterRefusal(cause, 'work stopped before client launch');
}
