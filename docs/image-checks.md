# Check a picture

Use an image check when appearance matters and a regular assertion cannot establish
the answer. For example, a browser test can find a heading even if its last words
are clipped. Keep the assertion that the heading exists. Ask about clipping only
if another check does not already cover it.

## Before a pull request

```sh
temrax image check --image hero.png --expect "The full heading is visible"
temrax image check --before old.png --image hero.png --expect @claims.txt
```

Write one claim per nonblank line in a UTF-8 file. You can repeat `--image`.
Number the pictures from 1 in the order supplied. With `--before`, picture 1 is
the earlier reference and the current pictures follow from 2.
The earlier reference counts towards the limit of eight pictures. Each must be
a static PNG, JPEG or WebP of at most 5 MiB. The file name does not decide the
format. Temrax validates picture structure and PNG pixel data before release.
Model clients may silently scale down tall pictures (for example, Codex caps
height at 2048 pixels, shrinking 1280 by 4096 to 640 by 2048 and 1280 by 12000
to 218 by 2048); crop or split screenshots taller than 2048 pixels so fine text
stays legible. Temrax warns with `tall_picture` when a picture exceeds 2048
pixels in height.

The trusted base must assign an OpenAI profile to `image-checker` (configured via
`temrax agents set --image on` or `temrax agents apply --image on`, defaulting to
`gpt-6.1-terra:max`) and release `review`
and attachments to OpenAI. The permission covers the provider. Check for private
content in pixels and metadata before sending. Temrax cannot redact pictures.
Fetch the default branch first or give a trusted full commit ID with `--base`.
Use the [Responses API or native subscription client](../packages/cli/README.md#temrax-image-check).
Other providers and WSL are unsupported. Without an OpenAI API key (or personal
subscription mark), `temrax image check` stops before any call with one clear
message naming what to configure.

Each answer has a position, decision, reason and location. Exit 0 means every
answer is `yes`. A `no` or `cannot_be_seen` gives exit 1. A blocked job, including
an incomplete or malformed answer, gives exit 2. Refused input gives exit 3.

## Ask from a Playwright test

This example uses an explicit test command in a project with Playwright Test
installed. The built-in browser runner and screenshot comparisons are separate.
Keep generated browser output out of Git. At setup, direct the JUnit report to
standard output.

```sh
temrax init --test-command "node node_modules/@playwright/test/cli.js test --reporter=junit" --test-reports stdout
```

Every command gets a fresh, empty `{reports}/images` directory outside the
checkout in `TEMRAX_IMAGE_REPORTS`. If a test tool empties `{reports}` and removes
`images`, Temrax treats that as zero image requests. Write one UTF-8 JSON file per request there.
Use a unique ID across commands. The four strings below are required. Describe
the capture conditions precisely enough to repeat the check.

```ts
import { expect, test } from '@playwright/test';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

test('the hero fits on a small screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 800 });
  await page.emulateMedia({ colorScheme: 'light' });
  await page.setContent('<h1>Find your next journey</h1>');
  await expect(page.getByRole('heading')).toHaveText('Find your next journey');
  const folder = process.env.TEMRAX_IMAGE_REPORTS;
  if (!folder) return;
  await page.screenshot({ path: join(folder, 'hero.png') });
  const request = {
    id: 'hero',
    picture: 'hero.png',
    expectation: 'The full heading is visible',
    capture: 'Light, 390 by 800',
  };
  await writeFile(join(folder, 'hero.json'), JSON.stringify(request), { flag: 'wx' });
});
```

Use regular files in that directory. Use plain ASCII letters and digits for file
names, with dots, underscores or hyphens inside the name. Avoid reserved device
names. Keep each request within 16 KiB and the batch within 256 requests and
eight distinct pictures. The configured router may enforce a lower limit.
Unrequested pictures are ignored. A bad request, duplicate ID, link or invalid
picture gives `image_report_invalid`.

## Check the test results

```sh
temrax verify run --repository . --base <trusted-base-commit>
temrax image check --from-tests
temrax deliver
```

Use the same checkout and base throughout. If needed, add the same `--base` to
the image command. Verification reports `imageChecks` and keeps the requests and
bytes in private verification state after cleaning the reports. It runs no model.
An empty or missing batch gives `image_batch_missing` at the image command.

One job checks the batch. Its `claims` map the test IDs to decision positions.
Identical bytes, expectation and capture share one judgement. An unchanged
successful batch can reuse the recorded result. For identical pictures and claims,
at most one repetition after a failing answer is allowed: two failing answers stand
until a picture or claim changes. A passing second answer lets delivery continue under
the project's merge settings. `deliver` reports both attempts with the reason from the first. Changing the checkout commit,
base, request order, ID, name, bytes, expectation or capture requires a new check.
The evidence includes private images. Apply the same retention rules as for other
sensitive test reports.

## Require a check in QA

A current required QA plan may reserve a line for an exact demand.

```text
IMAGE {"id":"hero","picture":"hero.png","expectation":"The full heading is visible"}
```

Use each ID once in the plan. Supply all three values exactly in the test request.
A missing demand match gives `image_demand_missing`, a broken demand gives
`image_demand_invalid` and an unreadable plan gives `image_demand_unreadable`.
Correct the request or plan first. On `image_check_required`, inspect the named
picture and run `temrax image check --from-tests`. Fix any defect and verify again.

This additional condition applies to single-user `temrax deliver`, including reuse
of a green verification. Ordinary tests and the gate must still pass. The direct
gate command and merge queues do not enforce these image requests.
