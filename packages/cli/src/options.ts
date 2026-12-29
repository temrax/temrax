import { posix, win32 } from 'node:path';
import type { Host } from './host.ts';
import { CliRefusal } from './outcome.ts';

// A fully qualified host path: absolute, and on Windows with a drive or share, not a lone root.
export function hostPath(host: Pick<Host, 'platform'>, value: string, name: string): string {
  const path = host.platform === 'win32' ? win32 : posix;
  if (
    value.includes('\0') ||
    !path.isAbsolute(value) ||
    (host.platform === 'win32' && path.parse(value).root.length < 2)
  )
    throw new CliRefusal(
      'invalid_option',
      `option ${name} needs a fully qualified path. Use an absolute path starting with ${host.platform === 'win32' ? 'a drive root or a network share' : 'a slash'}.`,
    );
  return host.platform === 'darwin' ? withoutSystemLink(value) : value;
}

/**
 * macOS itself links these three folders into `/private`. A project below `/tmp` is then a real
 * folder under its real name, while a link that somebody made stays one.
 */
function withoutSystemLink(value: string): string {
  const normal = posix.normalize(value);
  return /^\/(?:etc|tmp|var)(?:\/|$)/u.test(normal) ? `/private${normal}` : value;
}

// How one option is written: `value` takes the next argument, `flag` takes none, `list` takes the
// next argument and may be given more than once.
export type OptionKind = 'value' | 'flag' | 'list';

export type OptionSpec = Readonly<Record<string, OptionKind>>;

export interface ParsedOptions {
  value(name: string): string | undefined;
  flag(name: string): boolean;
  /** Every value of a `list` option, in the order given. */
  values(name: string): readonly string[];
}

// The name of an option, and nothing that could hold a key: the argument itself is never repeated.
const OPTION_NAME = /^--(?=[a-z-]{2,40}(?:=|$))[a-z]+(?:-[a-z]+)*(?==|$)/u;

function unknownOption(argument: string, spec: OptionSpec): CliRefusal {
  const [name] = OPTION_NAME.exec(argument) ?? [];
  const known = Object.keys(spec).toSorted();
  const cause =
    name === undefined
      ? 'unknown option'
      : Object.hasOwn(spec, name)
        ? spec[name] === 'flag'
          ? `option ${name} takes no value`
          : `option ${name} takes its value after a space, not behind "="`
        : `unknown option ${name}`;
  const accepted =
    known.length === 0
      ? 'This command takes no options.'
      : `This command accepts ${known.join(', ')}.`;
  return new CliRefusal('invalid_option', `${cause}. ${accepted}`);
}

// Parses `--name value` and `--name` against an allow-list. Every other argument refuses: no
// positional argument, no `--name=value`, no repeated option other than a `list` option, no unknown
// option. Nothing is passed on to another program unparsed.
export function parseOptions(argv: readonly string[], spec: OptionSpec): ParsedOptions {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const lists = new Map<string, string[]>();
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    const kind = Object.hasOwn(spec, argument) ? spec[argument] : undefined;
    if (kind === undefined)
      throw argument.startsWith('--')
        ? unknownOption(argument, spec)
        : new CliRefusal('invalid_option', 'positional arguments are not accepted');
    // Only a name of the allow-list is repeated in a message from here on.
    if (values.has(argument) || flags.has(argument))
      throw new CliRefusal(
        'invalid_option',
        `option ${argument} is given twice. Keep only one occurrence of ${argument}.`,
      );
    if (kind === 'flag') {
      flags.add(argument);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--'))
      throw new CliRefusal(
        'invalid_option',
        `option ${argument} needs a value. Put the value directly after ${argument}, separated by a space.`,
      );
    if (kind === 'list') lists.set(argument, [...(lists.get(argument) ?? []), value]);
    else values.set(argument, value);
    index += 1;
  }
  return {
    value: (name) => values.get(name),
    flag: (name) => flags.has(name),
    values: (name) => [...(lists.get(name) ?? [])],
  };
}

export function requiredValue(options: ParsedOptions, name: string): string {
  const value = options.value(name);
  if (value === undefined)
    throw new CliRefusal(
      'missing_option',
      `option ${name} is required. Add ${name} followed by its value.`,
    );
  return value;
}

// One of a fixed list of words, or the default.
export function choice<T extends string>(
  options: ParsedOptions,
  name: string,
  allowed: readonly T[],
  fallback: T,
): T {
  const value = options.value(name);
  if (value === undefined) return fallback;
  if (!(allowed as readonly string[]).includes(value))
    throw new CliRefusal('invalid_option', `option ${name} takes one of ${allowed.join(', ')}`);
  return value as T;
}
