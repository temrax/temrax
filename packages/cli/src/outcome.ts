import type { ConfigIssue } from '@temrax/schema/config';
import { temraxCommand } from './cli-name.ts';

// The exit codes of every command. A caller tells a technical completion apart from the domain
// answer it carries: a finished review that requests changes is not a blocked job, and neither is
// a refused command line.
export const EXIT = {
  // The command completed and its domain answer allows: an approving review, a finished report,
  // a doctor run in which every check that ran passed.
  passed: 0,
  // The command completed technically and its domain answer blocks: a review that requests
  // changes, a report that is blocked or needs the owner, a doctor check that is blocked.
  domainBlocked: 1,
  // The router job is blocked with a cause in `result.json` (a refusal before any call, a stop
  // between attempts, an attempt outcome that ends the job).
  jobBlocked: 2,
  // The command line or its inputs were refused before any job: unknown command, a command of a
  // later phase, an invalid option, a configuration the loader refused.
  refused: 3,
  // An unexpected failure of the CLI itself; nothing it wrote can be relied on.
  failed: 4,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

// A refusal before any job, with a fixed code a caller can act on. The message never carries an
// input value that could hold a key.
export class CliRefusal extends Error {
  readonly code: string;
  readonly place?: string;
  constructor(code: string, message: string, issue?: ConfigIssue) {
    super(issue ? message + (message.endsWith('.') ? ' ' : '. ') + issue.message : message);
    if (issue) this.place = issue.place;
    this.name = 'CliRefusal';
    this.code = code;
  }
}

/** Use the known project name, never the operating system's path or error text. */
export function lockedProjectFileAdvice(name: string, command: string): string {
  return `Another program is using ${name}. Close that program or try again later with "${temraxCommand(command)}" and the same options.`;
}

/** A byte-range lock can fail the read after a successful open, without naming the path. */
export function readProjectSettings<T>(command: 'init' | 'verify check', read: () => T): T {
  try {
    return read();
  } catch (error) {
    if (heldCode(error) !== 'EBUSY') throw error;
    throw new CliRefusal(
      'configuration_refused',
      lockedProjectFileAdvice('temrax.config.json', command),
    );
  }
}

/** What Windows answers while another program holds a file or folder. */
const HELD_CODES: readonly string[] = ['EPERM', 'EBUSY', 'EACCES'];

export function heldCode(error: unknown): string | undefined {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && HELD_CODES.includes(code) ? code : undefined;
}
