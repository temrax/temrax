import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

test('each tool download retries transfer failures before the digest check', () => {
  const counts = { ci: 4, 'main-audit': 1, 'daily-issue': 1, 'queue-gate': 1 };
  let windows = 0;
  for (const [name, count] of Object.entries(counts)) {
    const file = join(import.meta.dirname, '../../.github/workflows', name + '.yml');
    // The queue workflow stores its shell steps as JSON strings with escaped line breaks.
    const lines = readFileSync(file, 'utf8')
      .replaceAll('\\n', '\n')
      .split(/\r?\n/u)
      .map((line) => line.trim());
    const downloads = lines.flatMap((line, index) => (/\bcurl\b/iu.test(line) ? [index] : []));
    assert.equal(downloads.length, count, name);
    for (const index of downloads) {
      const command = lines[index]!;
      if (command.includes('curl.exe')) {
        windows++;
        assert.equal(name, 'ci');
        assert.deepEqual(lines.slice(index - 2, index + 4), [
          'foreach ($delay in 0, 5, 10, 20, 20) {',
          'if ($delay -gt 0) { Start-Sleep -Seconds $delay }',
          '& "$env:SystemRoot\\System32\\curl.exe" --fail --silent --show-error --location --output $archive "https://github.com/pnpm/pnpm/releases/download/v$env:PNPM_VERSION/pnpm-win32-x64.zip"',
          'if ($LASTEXITCODE -eq 0) { break }',
          '}',
          'if ($LASTEXITCODE -ne 0) { exit 1 }',
        ]);
        assert.equal(
          lines[index - 3],
          'if (-not (Test-Path -LiteralPath $archive -PathType Leaf)) {',
        );
        assert.equal(lines[index + 4], '}');
        assert.match(lines[index + 5]!, /^if \(\(Get-FileHash -Algorithm SHA256 /u);
      } else {
        assert.match(
          command,
          /^curl --fail --silent --show-error --location --retry 3 --retry-all-errors --retry-delay 2 --output /u,
          name,
        );
      }
    }
  }
  assert.equal(windows, 2);
});
