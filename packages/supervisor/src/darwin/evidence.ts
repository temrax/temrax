import type { ArtifactRecord } from '../artifact.ts';
import type { Identity } from '../posix/state.ts';
import { counter, darwinCall, validBirth } from './provision.ts';

// The keeper publishes this binding before competing for the generation.
// A PID, a coalition from another boot or a partial binding never proves end.
export function coalitionOf(
  record: string | undefined,
  token: string,
  keeper: Identity,
  root: Identity | undefined,
) {
  const [bound, created, id, ...extra] = (record ?? '').split('\n');
  const boot = keeper.created.split(':')[0]!;
  if (
    bound !== token ||
    created !== keeper.created ||
    !validBirth(created) ||
    !counter(id) ||
    extra.length ||
    (root &&
      (!validBirth(root.created) ||
        !root.created.startsWith(boot + ':') ||
        root.created === created))
  )
    throw new Error('identity-mismatch');
  return { boot, id };
}

export function emptyCoalition(artifact: ArtifactRecord, binding: ReturnType<typeof coalitionOf>) {
  const reply = darwinCall(artifact, ['empty', binding.boot, binding.id]);
  return !reply.error && reply.status === 0 && reply.stdout === '';
}
