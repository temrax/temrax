import { win32 } from 'node:path';
import type { StackFailure } from '@temrax/core/evidence';
import {
  HelperFailure,
  UnconfirmedEnd,
  type HelperFailureRecord,
} from '@temrax/supervisor/execution';
import { JobFolderFailure, refusedNewFolder } from '@temrax/supervisor/host';

export function ownershipDenied(helper: HelperFailureRecord | null): boolean {
  const cause = helper?.cause;
  return (
    cause?.call === 'owner-check' &&
    cause.status === 1 &&
    cause.code === null &&
    cause.errno === null &&
    cause.signal === null
  );
}

/** What to say when Windows did not let Temrax make one of its private folders. */
export function folderRefusal(failure: HelperFailureRecord): string | null {
  const refused = refusedNewFolder(failure);
  if (!refused) return null;
  const [denied, right] =
    refused.missing === 'create'
      ? ['create it', 'create folders']
      : ['set the owner or the permissions', 'change permissions and take ownership'];
  return `Temrax could not make the private folder ${refused.folder}. Windows did not let your account ${denied}. Your account needs the right to ${right} there. Choose a place in your user folder or ask your administrator.`;
}

/** The failure for an answer: the advice names a refused private folder, and nothing another path. */
export function shownFailure(failure: HelperFailureRecord): HelperFailureRecord {
  if (!refusedNewFolder(failure)) return failure;
  const { cause } = failure;
  return {
    ...failure,
    cause: { ...cause, executable: win32.basename(cause.executable), detail: null },
  };
}

export function folderAdvice(folder: string): string {
  return `Check the owner and write permissions of the Windows job folder ${folder}. Use a regular terminal and a private job folder owned by your account.`;
}

/** Only typed failures and known codes can supply advice. Never quote an adapter's output. */
export function invalidDescription(reason: StackFailure, failure: unknown) {
  if (reason !== 'transport_failed')
    return {
      cause: reason,
      hint: 'The installed adapter sent an invalid description. Check the Temrax installation and retry.',
    };
  if (failure instanceof UnconfirmedEnd)
    return {
      cause: 'end_unconfirmed',
      ...(failure.helper && { helper: failure.helper.outcome }),
      hint: 'Temrax could not confirm that the adapter job ended. Check that its processes have stopped before retrying. Keep the job folder intact.',
    };
  if (!(failure instanceof HelperFailure))
    return {
      cause: reason,
      hint: 'Temrax could not get the adapter description. Run temrax doctor and check the adapter before retrying.',
    };
  const { outcome, cause } = failure.record;
  if (outcome === 'policy_blocked')
    return {
      cause: outcome,
      hint: 'Application control blocked the helper. Ask your administrator to check the policy for Temrax.',
    };
  if (
    cause.code === 'ETIMEDOUT' ||
    (cause.call === 'storage-reader' && cause.detail === 'storage check timed out')
  )
    return { cause: outcome, hint: 'The helper did not answer in time. Run the command again.' };
  if (failure instanceof JobFolderFailure) {
    if (ownershipDenied(failure.record))
      return { cause: 'owner-check', hint: folderAdvice(failure.folder) };
    return {
      cause: outcome,
      hint: `Temrax could not prepare the job folder ${failure.folder}. Check that your account can create private folders there and retry.`,
    };
  }
  return {
    cause: outcome,
    hint: 'The helper failed while planning verification. Run temrax doctor and check the helper before retrying.',
  };
}
