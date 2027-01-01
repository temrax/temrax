// The configuration that setup writes for a project on a built-in adapter. Setup replaces only this
// one: a file with any other setting belongs to the project.
import { isDeepStrictEqual } from 'node:util';
import { ConfigRefusal } from '@temrax/core/config';
import { parseConfig } from '@temrax/schema/config';

export const configuration = {
  schemaVersion: 7,
  operation: { mode: 'single-user' },
  evidence: { verify: { effectLevel: 'required' } },
  mergeGovernance: { gate: { effectLevel: 'required' } },
};

export const json = (value: unknown, indent = '  ') => JSON.stringify(value, null, indent) + '\n';
export const nodeDefaultSettings = json(configuration);
export const pythonDefaultSettings = json({
  ...configuration,
  evidence: { ...configuration.evidence, stack: { adapter: 'python' } },
});

export function sameConfiguration(left: string, right: string): boolean {
  try {
    return isDeepStrictEqual(parseConfig(left), parseConfig(right));
  } catch (error) {
    if (error instanceof ConfigRefusal) return false;
    throw error;
  }
}

/** Whether setup may replace the saved settings with test commands. */
export const isUntouchedDefault = (settings: string) =>
  sameConfiguration(settings, nodeDefaultSettings) ||
  sameConfiguration(settings, pythonDefaultSettings);
