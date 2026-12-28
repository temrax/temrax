import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

test('each tool download retries even a TLS connection failure with a short pause', () => {
  const counts = { ci: 4, 'main-audit': 1, 'daily-issue': 1, 'queue-gate': 1 };
  for (const [name, count] of Object.entries(counts)) {
    const file = join(import.meta.dirname, '../../.github/workflows', name + '.yml');
    // The queue workflow stores its shell steps as JSON strings with escaped line breaks.
    const commands = readFileSync(file, 'utf8')
      .replaceAll('\\n', '\n')
      .split('\n')
      .filter((line) => /\bcurl\b/iu.test(line));
    assert.equal(commands.length, count, name);
    for (const command of commands) {
      assert.match(
        command,
        /\bcurl(?:\.exe")? --fail --silent --show-error --location --retry 3 --retry-all-errors --retry-delay 2 --output /u,
        name,
      );
    }
  }
});
