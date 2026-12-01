import { AdapterRefusal } from '@temrax/vcs-local';
import { openLocalVcs } from './local.ts';

async function mergeCommand(args: string[]): Promise<void> {
  const [directory, rawId] = args;
  if (args.length !== 2 || !directory || !rawId || !/^[1-9][0-9]*$/.test(rawId)) {
    throw new AdapterRefusal('invalid_input');
  }
  const id = Number(rawId);
  if (!Number.isSafeInteger(id) || String(id) !== rawId) throw new AdapterRefusal('invalid_input');
  const vcs = await openLocalVcs(directory);
  const merged = await vcs.merge(id);
  process.stdout.write(JSON.stringify(merged) + '\n');
}

try {
  await mergeCommand(process.argv.slice(2));
} catch (error) {
  const refused = error instanceof AdapterRefusal;
  process.stderr.write(JSON.stringify({ reason: refused ? error.reason : 'storage_error' }) + '\n');
  process.exitCode = refused ? 1 : 2;
}
