import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commands } from '../src/presets/php.ts';

function plan(files: Record<string, string>) {
  return commands({ paths: Object.keys(files).sort(), read: (path) => files[path] ?? null });
}

test('PHP refuses tests outside the selected folder', () => {
  for (const [runner, folder, outside] of [
    ['phpunit/phpunit', 'tests', 'src/Orders/Tests/OrderTest.php'],
    ['phpunit/phpunit', 'test', 'tests-extra/InvoiceTest.php'],
    ['pestphp/pest', 'tests', 'test/Checkout.php'],
    ['pestphp/pest', 'test', 'module/tests/Cart.php'],
  ] as const) {
    const files = {
      'composer.json': JSON.stringify({ 'require-dev': { [runner]: '*' } }),
      [`${folder}/TaxTest.php`]: '<?php',
      'module/vendor/lib/tests/OtherTest.php': '<?php',
    };
    const single = plan(files);
    if (typeof single === 'string') assert.fail(single);
    assert.equal(single.commands[0]?.args?.at(-1), folder);

    const mixed = { ...files, [outside]: '<?php' };
    const refusal = plan(mixed);
    assert.ok(typeof refusal === 'string', outside);
    assert.ok(refusal.includes(outside));
    assert.ok(refusal.includes(`${folder}/`));
    assert.match(refusal, /PHPUnit configuration/u);

    const configured = plan({ ...mixed, 'phpunit.xml.dist': '<phpunit/>' });
    if (typeof configured === 'string') assert.fail(configured);
    assert.ok(configured.commands[0]?.args?.includes('--configuration'));
    assert.deepEqual(configured, plan({ ...files, 'phpunit.xml.dist': '<phpunit/>' }));
  }
});
