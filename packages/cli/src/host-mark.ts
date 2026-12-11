import { randomBytes } from 'node:crypto';
import { lstatSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  inspectPersonalHost,
  isCiEnvironment,
  personalHostLocation,
  personalHostRecord,
  PROVIDER_ID,
} from '@temrax/router';
import type { PersonalHostLocation } from '@temrax/router';
import { personalHostPlace } from './host.ts';
import type { Host } from './host.ts';
import { parseOptions, requiredValue } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { createPrivateFolder } from './places.ts';

// `temrax host`: the operator marks this host as personal for the subscription of named providers,
// or removes the mark. The router reads the mark; this command only writes and removes it.

const MARK_OPTIONS = { '--subscription': 'value' } as const;

// The provider ids of `--subscription`, comma-separated, in the registry's form, each once. No
// value is repeated in a refusal.
function providerIds(value: string): string[] {
  const ids = value.split(',');
  if (ids.some((id) => !PROVIDER_ID.test(id)) || new Set(ids).size !== ids.length)
    throw new CliRefusal(
      'invalid_option',
      '--subscription takes provider ids (lower-case letters, digits and hyphens), comma-separated, each once',
    );
  return ids;
}

function markLocation(host: Host): PersonalHostLocation {
  const location = personalHostLocation(personalHostPlace(host));
  if (location === null)
    throw new CliRefusal(
      'place_unknown',
      'this host names no folder for the mark (the local application data folder on Windows, the home folder elsewhere)',
    );
  return location;
}

// Writes the record under a temporary name in its folder, then renames it into place.
function writeRecord(file: string, text: string): void {
  const temporary = join(dirname(file), `.personal-host.${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 });
    renameSync(temporary, file);
  } catch {
    throw new CliRefusal('mark_unwritable', 'the mark could not be written at its place');
  } finally {
    rmSync(temporary, { force: true });
  }
}

// Writes the mark, refused in a CI run, and reads it back with the router's reader. A record the
// reader does not accept is removed again and the command is blocked with the reader's reason.
async function markPersonal(argv: readonly string[], host: Host): Promise<ExitCode> {
  const options = parseOptions(argv, MARK_OPTIONS);
  const subscription = providerIds(requiredValue(options, '--subscription'));
  if (isCiEnvironment(host.environment))
    throw new CliRefusal('host_in_ci', 'a CI run is never a personal host; no mark was written');
  const location = markLocation(host);
  createPrivateFolder(dirname(location.file), host.platform, host.environment);
  const record = personalHostRecord(subscription, host.now?.() ?? new Date());
  writeRecord(location.file, `${JSON.stringify(record, null, 2)}\n`);
  const read = inspectPersonalHost(personalHostPlace(host));
  if (
    read.state === 'marked' &&
    JSON.stringify(read.record.subscription) === JSON.stringify(subscription)
  ) {
    host.write(
      JSON.stringify({
        command: 'host',
        verb: 'mark-personal',
        exit: EXIT.passed,
        state: 'marked',
        file: location.file,
        subscription,
        markedAt: record.markedAt,
      }),
    );
    return EXIT.passed;
  }
  rmSync(location.file, { force: true });
  host.write(
    JSON.stringify({
      command: 'host',
      verb: 'mark-personal',
      exit: EXIT.domainBlocked,
      state: 'refused',
      reason: read.state === 'refused' ? read.reason : read.state,
      file: location.file,
    }),
  );
  return EXIT.domainBlocked;
}

// Removes the mark: the record's own entry, also a link, never what a link points to. A host
// without a mark stays unmarked.
async function unmark(argv: readonly string[], host: Host): Promise<ExitCode> {
  parseOptions(argv, {});
  const { file } = markLocation(host);
  let removed = false;
  try {
    if (lstatSync(file).isDirectory())
      throw new CliRefusal(
        'mark_not_file',
        'the place of the mark holds a folder; nothing removed',
      );
    unlinkSync(file);
    removed = true;
  } catch (error) {
    if (error instanceof CliRefusal) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  host.write(
    JSON.stringify({
      command: 'host',
      verb: 'unmark',
      exit: EXIT.passed,
      state: 'unmarked',
      file,
      removed,
    }),
  );
  return EXIT.passed;
}

export async function hostCommand(argv: readonly string[], host: Host): Promise<ExitCode> {
  const [verb, ...rest] = argv;
  if (verb === 'mark-personal') return markPersonal(rest, host);
  if (verb === 'unmark') return unmark(rest, host);
  throw new CliRefusal('unknown_command', 'host takes mark-personal or unmark');
}
