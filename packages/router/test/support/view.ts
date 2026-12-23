// A small invented view for the tests of providers, billing and fallback, which need a bound
// request but do not test the view itself.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bindRequest, buildView, readFunctions, readProfiles } from '../../src/index.ts';
import type { AttemptRelease, BoundRequest, Operation } from '../../src/index.ts';
import { memoryObjects } from './objects.ts';

export const security = {
  exclude: [] as string[],
  secretPatterns: [] as string[],
  readProfile: { denyPaths: [] as string[], allowedTools: [] as string[] },
};

const objects = memoryObjects();
const base = objects.commit({ 'src/example.ts': 'export const example = 1;\n' });
const candidate = objects.commit({ 'src/example.ts': 'export const example = 2;\n' });

export const standardView = await buildView({ objects, base, candidate, security });
export const standardFunctions = readFunctions(standardView);
export const standardProfiles = readProfiles(security.readProfile, []);

export function bound(operation: Operation, prompt = 'Review the change.'): BoundRequest {
  return bindRequest(standardView, { operation, prompt });
}

// The release of one attempt over the standard view, for adapter tests that call `attempt`.
export function releaseFor(checkout: string | null = null): AttemptRelease {
  const request = bound('review');
  return {
    viewSha256: request.binding.viewSha256,
    requestSha256: request.binding.requestSha256,
    functions: standardFunctions,
    checkout,
    profiles: standardProfiles,
  };
}

// One temporary folder per test process for the checkouts dispatch makes; removed at exit.
let root: string | null = null;
export function checkoutRoot(): string {
  if (root === null) {
    const made = realpathSync.native(mkdtempSync(join(tmpdir(), 'temrax-router-test-')));
    root = made;
    process.on('exit', () => rmSync(made, { recursive: true, force: true, maxRetries: 3 }));
  }
  return root;
}
