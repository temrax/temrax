import { AdapterRefusal } from '@temrax/core/vcs';
import { openLocalVcs } from './local.ts';

// `<repository> <id> <base> <head> <tree>`: merges or enqueues exactly the bound states.
async function mergeCommand(args: string[]): Promise<void> {
  const [directory, rawId, base, head, tree] = args;
  if (
    args.length !== 5 ||
    !directory ||
    !rawId ||
    !base ||
    !head ||
    !tree ||
    !/^[1-9][0-9]*$/.test(rawId)
  ) {
    throw new AdapterRefusal('invalid_input');
  }
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || String(id) !== rawId) throw new AdapterRefusal('invalid_input');
  const vcs = await openLocalVcs(directory);
  const result = await vcs.merge({ id, base, head, tree });
  process.stdout.write(JSON.stringify(result) + '\n');
}

try {
  await mergeCommand(process.argv.slice(2));
} catch (error) {
  const refused = error instanceof AdapterRefusal;
  process.stderr.write(JSON.stringify({ reason: refused ? error.reason : 'storage_error' }) + '\n');
  process.exitCode = refused ? 1 : 2;
}
