// `temrax keys`: which vendors are connected by an API key, and the only way to type one in. A value
// comes from a person at a terminal, goes to its vendor and into the key file, and nowhere else.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import {
  credentialName,
  environmentCredentials,
  fetchVendorModels,
  isCiEnvironment,
  Secret,
} from '@temrax/router';
import type { VendorModel } from '@temrax/router';
import { reviewSettings, writtenByEntries } from '@temrax/core/config';
import type { EffectiveConfig } from '@temrax/core/config';
import { startedByClient } from '@temrax/telemetry';
import type { Host } from './host.ts';
import { changeKeyFile, checkKeyFile, KEY_FILE, readKeyFile } from './key-file.ts';
import { cliCredentials, usualKeyName } from './keys.ts';
import { checkoutOf } from './observe-root.ts';
import { hostPath, parseOptions } from './options.ts';
import type { OptionSpec, ParsedOptions } from './options.ts';
import { CliRefusal, EXIT } from './outcome.ts';
import type { ExitCode } from './outcome.ts';
import { placesOf, realHome } from './places.ts';
import { labelOf, PROVIDERS, readComputer } from './agents/computer.ts';
import { describeAgents } from './agents/matrix.ts';
import { readFile } from './agents/read.ts';
import { OWN_FILE } from './agents/template.ts';
import { deleteModelSnapshot } from './agents/model-store.ts';
import { saveVendorModels } from './agents/vendor-models.ts';

type Vendor = keyof typeof PROVIDERS;
const VENDORS = Object.keys(PROVIDERS).sort() as Vendor[];

const LIST_OPTIONS = { '--json': 'flag', '--repository': 'value' } as const;
const REMOVE_OPTIONS = { '--repository': 'value' } as const;
const SET_OPTIONS = { ...REMOVE_OPTIONS, '--no-check': 'flag' } as const;

/** Every word this command knows. Any other one may be a key, also beside a wish for help. */
export const KEYS_WORDS: ReadonlySet<string> = new Set([
  ...['set', 'remove', ...VENDORS],
  ...Object.keys({ ...LIST_OPTIONS, ...SET_OPTIONS }),
]);

/** The characters of a key that a header and a line of the key file carry unchanged. */
const KEY_FORM = /^[A-Za-z0-9._~+/=:-]{1,4096}$/u;

const TYPED_KEY =
  'A key never goes on the command line. If you typed one there, your shell may have kept it: withdraw that key at its vendor and create another.';

/** The project folder of the option, or the one around the current folder, `null` without any. */
function folderOf(options: ParsedOptions, host: Host): string | null {
  const given = options.value('--repository');
  if (given === undefined) return checkoutOf(process.cwd());
  try {
    const folder = checkoutOf(hostPath(host, given, '--repository'));
    if (folder !== null) return folder;
  } catch (error) {
    if (!(error instanceof CliRefusal)) throw error;
  }
  throw new CliRefusal(
    'checkout_refused',
    `Option --repository needs the full path of a project folder. ${TYPED_KEY}`,
  );
}

/** The configuration in the project folder, `null` outside a project or before its setup. */
async function projectConfig(options: ParsedOptions, host: Host): Promise<EffectiveConfig | null> {
  const folder = folderOf(options, host);
  if (folder === null) return null;
  const file = await readFile(
    { kind: 'installation', directory: folder },
    '',
    'Correct the file. git diff shows what changed.',
  );
  if (file.state === 'read') return file.config;
  if (file.state === 'refused')
    throw new CliRefusal('configuration_refused', `${file.cause} ${file.next} (${file.code})`);
  // One that is there and cannot be read may name another key.
  if (lstatSync(join(folder, OWN_FILE), { throwIfNoEntry: false }))
    throw new CliRefusal('configuration_refused', `${OWN_FILE} cannot be read.`);
  return null;
}

/**
 * The name of a vendor's key: the one of the project, which has at most one, or the usual one. Never
 * the usual name of another vendor: all projects share the key file, so the key would take the place of
 * the other one and reach that vendor.
 */
function nameOf(config: EffectiveConfig | null, vendor: Vendor): string {
  const name =
    config?.credentials.names.find(({ provider }) => provider === vendor)?.name ??
    usualKeyName(vendor);
  const other = VENDORS.find((id) => id !== vendor && usualKeyName(id) === name);
  if (other !== undefined)
    throw new CliRefusal(
      'key_name_shared',
      `${OWN_FILE} names ${name} for ${labelOf(vendor)}, but that is the name for ${labelOf(other)}. Give it another name in credentials.names, so that no key goes to the wrong vendor.`,
    );
  return name;
}

function vendorOf(word: string | undefined): Vendor {
  const vendor = VENDORS.find((id) => id === word);
  if (vendor) return vendor;
  // The word may be a key, so it is not repeated.
  throw new CliRefusal(
    'invalid_option',
    `Name the vendor: ${VENDORS.join(', ')}. ${word === undefined ? '' : TYPED_KEY}`.trimEnd(),
  );
}

function optionsOf(argv: readonly string[], spec: OptionSpec): ParsedOptions {
  const isValue = (at: number) => spec[argv[at - 1] ?? ''] === 'value';
  // The word is not repeated, not even as the name of an option: it may be a key.
  if (argv.some((word, at) => !Object.hasOwn(spec, word) && !isValue(at)))
    throw new CliRefusal(
      'invalid_option',
      `This command takes only ${Object.keys(spec).sort().join(', ')}. ${TYPED_KEY}`,
    );
  try {
    return parseOptions(argv, spec);
  } catch (error) {
    if (error instanceof CliRefusal && error.code === 'invalid_option') {
      const hasValueArg = argv.some((word, at) => !Object.hasOwn(spec, word) && isValue(at));
      if (hasValueArg || error.message.endsWith('is given twice'))
        throw new CliRefusal('invalid_option', `${error.message}. ${TYPED_KEY}`);
    }
    throw error;
  }
}

/** Effective key name for every vendor, refusing any collision across vendors (credentials.names and models[].credentialName). */
function namesOf(config: EffectiveConfig | null): readonly { vendor: Vendor; name: string }[] {
  const all = VENDORS.map((vendor) => ({ vendor, name: nameOf(config, vendor) }));
  for (let i = 0; i < all.length; i += 1) {
    const first = all[i]!;
    const second = all.find(({ vendor, name }) => vendor !== first.vendor && name === first.name);
    if (second !== undefined)
      throw new CliRefusal(
        'key_name_shared',
        `${OWN_FILE} names ${first.name} for both ${labelOf(first.vendor)} and ${labelOf(second.vendor)}. Give each vendor its own name in credentials.names, so that no key goes to the wrong vendor.`,
      );
    const otherModel = (config?.models ?? []).find(
      (entry) => entry.provider !== first.vendor && entry.credentialName === first.name,
    );
    if (otherModel !== undefined)
      throw new CliRefusal(
        'key_name_shared',
        `${OWN_FILE} names ${first.name} for ${labelOf(first.vendor)} and for model ${otherModel.id} of ${labelOf(otherModel.provider)}. Give each vendor its own key name, so that no key goes to the wrong vendor.`,
      );
  }
  return all;
}

/** The name whose line `set` and `remove` change, in a file that can take the change. */
async function ownName(vendor: Vendor, options: ParsedOptions, host: Host): Promise<string> {
  const all = namesOf(await projectConfig(options, host));
  const name = all.find((entry) => entry.vendor === vendor)!.name;
  checkKeyFile(host, name);
  return name;
}

/** A job takes the variable of this name, whatever the key file holds, unless it is empty. */
const inEnvironment = (host: Host, name: string) =>
  Boolean(environmentCredentials(host.environment).read(name));

const environmentNote = (host: Host, name: string) =>
  inEnvironment(host, name)
    ? [`The variable ${name} of your shell comes first, as long as it is set.`]
    : [];

/** Result of validating, optionally checking, and storing a personal API key. */
export type StoreKeyOutcome =
  | {
      readonly status: 'refused';
      readonly vendor: Vendor;
      readonly name: string;
      readonly lines: readonly string[];
    }
  | {
      readonly status: 'works' | 'set';
      readonly vendor: Vendor;
      readonly name: string;
      readonly environmentOverrides: boolean;
      readonly lines: readonly string[];
    };

/** Result of removing a stored personal API key from the user's key file. */
export interface RemoveKeyOutcome {
  readonly vendor: Vendor;
  readonly name: string;
  readonly removed: boolean;
  readonly environmentOverrides: boolean;
  readonly lines: readonly string[];
}

function validateTypedKey(typed: string): Secret {
  if (typed === '')
    throw new CliRefusal(
      'key_missing',
      'Nothing was typed, so no key was stored. If Ctrl+V pastes nothing here, use a right click or Ctrl+Shift+V.',
    );
  if (/^[a-z_][\w-]*(?:=.*[^=]|:)/iu.test(typed))
    throw new CliRefusal(
      'key_unreadable',
      'That begins with a name. Paste only the key behind "=" or ":". No key was stored.',
    );
  if (!KEY_FORM.test(typed))
    throw new CliRefusal(
      'key_unreadable',
      'That is not one key: it holds a space, a line break or a character that no key has. No key was stored.',
    );
  return new Secret(typed);
}

async function resolveProjectConfigForFolder(
  folder: string | null,
): Promise<EffectiveConfig | null> {
  if (folder === null) return null;
  const file = await readFile(
    { kind: 'installation', directory: folder },
    '',
    'Correct the file. git diff shows what changed.',
  );
  if (file.state === 'read') return file.config;
  if (file.state === 'refused')
    throw new CliRefusal('configuration_refused', `${file.cause} ${file.next} (${file.code})`);
  if (lstatSync(join(folder, OWN_FILE), { throwIfNoEntry: false }))
    throw new CliRefusal('configuration_refused', `${OWN_FILE} cannot be read.`);
  return null;
}

async function commitKeyValue(
  vendor: Vendor,
  name: string,
  typed: string,
  check: boolean,
  host: Host,
): Promise<StoreKeyOutcome> {
  const label = labelOf(vendor);
  const key = validateTypedKey(typed);
  const lines: string[] = [];
  let status: 'works' | 'set' = 'set';
  let fetchedModels: readonly VendorModel[] | null = null;
  if (!check) lines.push(`${label} was not asked about this key.`);
  else {
    const answer = await fetchVendorModels(vendor, key, host.transport, {
      nowMs: (host.now?.() ?? new Date()).getTime(),
    });
    const { state, host: address, status: httpStatus } = answer;
    if (state === 'refused') {
      return {
        status: 'refused',
        vendor,
        name,
        lines: [
          `Not connected: ${label} refuses this key (${address} answered ${httpStatus}). No key was stored.`,
          'Copy the whole key again. A key with limited rights may still work: allow it to list models, or store it with --no-check.',
        ],
      };
    }
    if (state === 'connected') {
      status = 'works';
      fetchedModels = answer.models;
    }
    lines.push(
      state === 'connected'
        ? `Connected: ${label} accepts this key.`
        : `Not confirmed: ${address} ${httpStatus === null ? 'did not answer' : `gave no clear answer (${httpStatus})`}. The key was stored all the same.`,
    );
  }
  await changeKeyFile(host, name, key.reveal());
  const environmentOverrides = inEnvironment(host, name);
  const cacheNotes: string[] = [];
  if (environmentOverrides) {
    if (fetchedModels !== null) {
      cacheNotes.push(
        `The model list of this key was not stored because ${name} in your shell is used instead.`,
      );
    }
  } else if (fetchedModels !== null) {
    try {
      saveVendorModels(host, vendor, fetchedModels, host.now?.() ?? new Date());
    } catch {
      // Model cache failure never discards a stored key or prints its value.
      cacheNotes.push(
        `The model list of ${label} could not be saved; run temrax agents models --refresh after checking ~/.temrax/state/models.`,
      );
    }
  } else {
    try {
      deleteModelSnapshot(host, vendor);
    } catch {
      // Snapshot cleanup failure never discards a stored key or prints its value.
      cacheNotes.push(
        `The previous model list of ${label} could not be removed; run temrax agents models --refresh after checking ~/.temrax/state/models.`,
      );
    }
  }
  return {
    status,
    vendor,
    name,
    environmentOverrides,
    lines: [
      ...lines,
      `${name} is in ${KEY_FILE}, which only you can read.`,
      ...environmentNote(host, name),
      ...cacheNotes,
    ],
  };
}

function assertExpectedKeyName(vendor: Vendor, actual: string, expected?: string): void {
  if (expected !== undefined && actual !== expected) {
    throw new CliRefusal(
      'key_name_changed',
      `${OWN_FILE} now names ${actual} for ${labelOf(vendor)} instead of ${expected}. Nothing was written. Review the updated entry name and try again.`,
    );
  }
}

/**
 * Shared personal key storage path used by both `temrax keys set` and the live interactive
 * `temrax ui` service. Never accepts keys from CI or coding agents, never echoes the value or its
 * length, enforces cross-vendor ownership and optional `expectedName` match before any network or
 * file write, and stores into `~/.temrax/keys.env` with identical validation, checks, and rights.
 */
export async function storePersonalKey(input: {
  readonly vendor: string;
  readonly value: string;
  readonly check?: boolean;
  readonly expectedName?: string;
  readonly repository: string | null;
  readonly host: Host;
}): Promise<StoreKeyOutcome> {
  const vendor = vendorOf(input.vendor);
  if (
    isCiEnvironment(input.host.environment) ||
    startedByClient(input.host.environment) ||
    Boolean(input.host.environment.CODEX_SANDBOX)
  )
    throw new CliRefusal(
      'terminal_required',
      `A person has to type this key: run temrax keys set ${vendor} in a terminal of your own.`,
    );
  const config = await resolveProjectConfigForFolder(input.repository);
  const name = namesOf(config).find((entry) => entry.vendor === vendor)!.name;
  assertExpectedKeyName(vendor, name, input.expectedName);
  checkKeyFile(input.host, name);
  return commitKeyValue(vendor, name, input.value, input.check ?? true, input.host);
}

/** Shared personal key removal path used by both `temrax keys remove` and live `temrax ui`. */
export async function removePersonalKey(input: {
  readonly vendor: string;
  readonly expectedName?: string;
  readonly repository: string | null;
  readonly host: Host;
}): Promise<RemoveKeyOutcome> {
  const vendor = vendorOf(input.vendor);
  if (
    isCiEnvironment(input.host.environment) ||
    startedByClient(input.host.environment) ||
    Boolean(input.host.environment.CODEX_SANDBOX)
  )
    throw new CliRefusal(
      'terminal_required',
      `A person has to run this change: run temrax keys remove ${vendor} in a terminal of your own.`,
    );
  const config = await resolveProjectConfigForFolder(input.repository);
  const name = namesOf(config).find((entry) => entry.vendor === vendor)!.name;
  assertExpectedKeyName(vendor, name, input.expectedName);
  checkKeyFile(input.host, name);
  const removed = await changeKeyFile(input.host, name, null);
  const environmentOverrides = inEnvironment(input.host, name);
  if (!environmentOverrides) {
    try {
      deleteModelSnapshot(input.host, vendor);
    } catch {
      // Snapshot cleanup failure never hides key removal.
    }
  }
  return {
    vendor,
    name,
    removed,
    environmentOverrides,
    lines: [
      removed
        ? `${name} is no longer in ${KEY_FILE}. The key itself stays valid until you withdraw it at ${labelOf(vendor)}.`
        : `${KEY_FILE} holds no ${name}.`,
      ...environmentNote(input.host, name),
    ],
  };
}

async function set(argv: readonly string[], host: Host): Promise<ExitCode> {
  const vendor = vendorOf(argv[0]);
  const options = optionsOf(argv.slice(1), SET_OPTIONS);
  // A key typed in place of --repository still needs the withdrawal warning without a terminal.
  if (options.value('--repository') !== undefined) folderOf(options, host);
  const label = labelOf(vendor);
  // A CI run and an agent can have a terminal too, but no person sits at it.
  const isUnattended = isCiEnvironment(host.environment) || startedByClient(host.environment);
  const terminal = isUnattended ? null : host.terminal?.();
  if (!terminal?.askHidden)
    throw new CliRefusal(
      'terminal_required',
      `A person has to type this key: run temrax keys set ${vendor} in a terminal of your own.`,
    );
  // What cannot take the key is refused before anybody types one.
  const name = await ownName(vendor, options, host);

  const typed = await terminal.askHidden(
    `API key of ${label} (nothing appears while you type or paste): `,
  );
  if (typed === null) throw new CliRefusal('cancelled', 'No key was stored.');
  const outcome = await commitKeyValue(vendor, name, typed, !options.flag('--no-check'), host);
  host.write(outcome.lines.join('\n'));
  return outcome.status === 'refused' ? EXIT.domainBlocked : EXIT.passed;
}

async function remove(argv: readonly string[], host: Host): Promise<ExitCode> {
  const vendor = vendorOf(argv[0]);
  const options = optionsOf(argv.slice(1), REMOVE_OPTIONS);
  const name = await ownName(vendor, options, host);
  const wasThere = await changeKeyFile(host, name, null);
  if (!inEnvironment(host, name)) {
    try {
      deleteModelSnapshot(host, vendor);
    } catch {
      // Snapshot cleanup failure never hides key removal.
    }
  }
  host.write(
    [
      wasThere
        ? `${name} is no longer in ${KEY_FILE}. The key itself stays valid until you withdraw it at ${labelOf(vendor)}.`
        : `${KEY_FILE} holds no ${name}.`,
      ...environmentNote(host, name),
    ].join('\n'),
  );
  return EXIT.passed;
}

export interface KeyState {
  readonly vendor: Vendor;
  readonly name: string;
  readonly source: 'environment' | 'key_file' | 'not_set';
  /** The agents that use it, `null` outside a project. */
  readonly agents: readonly string[] | null;
}

async function statesOf(config: EffectiveConfig | null, host: Host): Promise<readonly KeyState[]> {
  const all = namesOf(config);
  const names = all.map(({ name }) => name);
  const job = cliCredentials({
    environment: host.environment,
    keyFile: placesOf(realHome(host.home)).keyFile,
    names,
  });
  // Refuses here what a job would refuse.
  readKeyFile(host);
  const users = config && describeAgents(config, await readComputer(host, names)).agents;
  const reviewUsers =
    config && config.router.route !== 'subscription-only'
      ? (() => {
          const required = new Set(reviewSettings(config).required.map((entry) => entry.role));
          return [...config.router.assignments, ...writtenByEntries(config)].flatMap(
            ({ role, profiles }) =>
              required.has(role)
                ? profiles.map((id) => ({
                    agent: role,
                    keyName: credentialName(
                      config,
                      config.models.find((model) => model.id === id)!,
                    ),
                  }))
                : [],
          );
        })()
      : [];
  return all.map(({ vendor, name }) => ({
    vendor,
    name,
    // A variable of blanks stops a job, also beside a key in the file.
    source: !job.read(name)?.trim()
      ? 'not_set'
      : inEnvironment(host, name)
        ? 'environment'
        : 'key_file',
    agents: users && [
      ...new Set([
        ...users.filter(({ access }) => access.keyName === name).map(({ agent }) => agent),
        ...reviewUsers.filter(({ keyName }) => keyName === name).map(({ agent }) => agent),
      ]),
    ],
  }));
}

const SOURCES = {
  environment: 'set in your shell',
  key_file: `set in ${KEY_FILE}`,
  not_set: 'not set',
} as const;

function listText(states: readonly KeyState[]): string {
  const rows = states.map(({ vendor, name, source, agents }) => [
    labelOf(vendor),
    name,
    SOURCES[source],
    agents === null ? '' : agents.length > 0 ? `used by ${agents.join(', ')}` : 'used by no agent',
  ]);
  const widths = [0, 1, 2].map((at) => Math.max(...rows.map((row) => row[at]!.length)));
  return [
    ...rows.map((row) =>
      row
        .map((cell, at) => cell.padEnd(widths[at] ?? 0))
        .join('  ')
        .trimEnd(),
    ),
    '',
    `Connect a vendor with temrax keys set <${VENDORS.join('|')}>. The key itself is never shown.`,
  ].join('\n');
}

export { statesOf as keyStates };

export async function keys(argv: readonly string[], host: Host): Promise<ExitCode> {
  if (argv[0] === 'set') return set(argv.slice(1), host);
  if (argv[0] === 'remove') return remove(argv.slice(1), host);
  if (argv[0] !== undefined && !argv[0].startsWith('--'))
    throw new CliRefusal('unknown_command', `temrax keys takes set or remove. ${TYPED_KEY}`);
  const options = optionsOf(argv, LIST_OPTIONS);
  const states = await statesOf(await projectConfig(options, host), host);
  host.write(
    options.flag('--json')
      ? JSON.stringify({ command: 'keys', exit: EXIT.passed, keys: states })
      : listText(states),
  );
  return EXIT.passed;
}
