import { CliRefusal } from './outcome.ts';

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
      throw new CliRefusal(
        'invalid_option',
        // A fixed text: the argument itself may hold a key and is never repeated.
        argument.startsWith('--') ? 'unknown option' : 'positional arguments are not accepted',
      );
    // Only a name of the allow-list is repeated in a message from here on.
    if (values.has(argument) || flags.has(argument))
      throw new CliRefusal('invalid_option', `option ${argument} is given twice`);
    if (kind === 'flag') {
      flags.add(argument);
      continue;
    }
    const value = argv[index + 1];
    if (value === undefined || value.startsWith('--'))
      throw new CliRefusal('invalid_option', `option ${argument} needs a value`);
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
  if (value === undefined) throw new CliRefusal('missing_option', `option ${name} is required`);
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
