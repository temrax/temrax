// A command must agree with key management about which vendor owns a name before it reads a value.
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { EffectiveConfig } from '@temrax/core/config';
import { usualKeyName } from './keys.ts';
import { CliRefusal } from './outcome.ts';
import { labelOf, PROVIDERS } from './agents/computer.ts';
import { readFile } from './agents/read.ts';
import { OWN_FILE } from './agents/template.ts';

type Vendor = keyof typeof PROVIDERS;
export const VENDORS = Object.keys(PROVIDERS).sort() as Vendor[];

/** The configuration in the project folder, `null` outside a project or before its setup. */
export async function keyConfig(folder: string | null): Promise<EffectiveConfig | null> {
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

/** Effective key name for every vendor, refusing any collision across vendors (credentials.names and models[].credentialName). */
export function namesOf(
  config: EffectiveConfig | null,
): readonly { vendor: Vendor; name: string }[] {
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
