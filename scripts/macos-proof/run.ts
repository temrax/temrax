// The macOS feasibility proof of process supervision: kernel and launchd facts, then the contract
// cases per mechanism against the contract-only oracle. Prints one JSON document.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { measureFacts } from './facts.ts';

const folder = mkdtempSync(join(realpathSync.native(tmpdir()), 'temrax-macos-proof-'));
try {
  const facts = await measureFacts(folder);
  console.log(JSON.stringify({ runner: process.env.GITHUB_ACTIONS === 'true', facts }, null, 2));
} finally {
  rmSync(folder, { recursive: true, force: true });
}
