// V1.86 trial QA plan test additions (Group 2: keys, parity, non-disclosure, and file guards).
// Every value is invented at runtime and no vendor is contacted.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test, type TestContext } from 'node:test';
import { run } from '../src/cli.ts';
import { hiddenAnswer } from '../src/hidden-answer.ts';
import type { Host } from '../src/host.ts';
import { cliCredentials } from '../src/keys.ts';
import { EXIT } from '../src/outcome.ts';
import { example, verifyOnly } from './support/agents-world.ts';
import { reviewCheckout } from './support/review-checkout.ts';
import { CONFIG } from './support/review-platform.ts';
import { makeHost } from './support/world.ts';

const SHORT_VALUE = ['maple', '42', 'brook'].join('-');
const LONG_VALUE = ['walrus', 'Kq7', 'pudding', 'Zv3', 'lantern', 'tail9', 'cedar'].join('-');
const OPENAI = 'TEMRAX_OPENAI_API_KEY';
const ANTHROPIC = 'TEMRAX_ANTHROPIC_API_KEY';
const GOOGLE = 'TEMRAX_GOOGLE_API_KEY';

function desk(t: TestContext, config: unknown = verifyOnly) {
  const world = makeHost(t, null);
  const project = join(world.root, 'project');
  mkdirSync(join(project, '.git'), { recursive: true });
  if (config !== null) writeFileSync(join(project, 'temrax.config.json'), JSON.stringify(config));
  const keyFile = join(world.home, '.temrax', 'keys.env');
  const asked: string[] = [];
  const sent: string[] = [];
  const seen = {
    typed: LONG_VALUE as string | null,
    status: 200,
    environment: {} as Record<string, string>,
  };
  const host: Host = {
    ...world.host,
    environment: { ...world.host.environment },
    terminal: () => ({
      show: (text) => void asked.push(text),
      ask: async () => assert.fail('visible question'),
      askHidden: async (question) => {
        asked.push(question);
        return seen.typed;
      },
    }),
    transport: async (url) => {
      sent.push(url);
      return new Response('{"data":[],"models":[]}', { status: seen.status });
    },
  };
  const invoke = async (...argv: string[]) => {
    const active: Host = {
      ...host,
      environment: { ...host.environment, ...seen.environment },
    };
    const exit = await run(['keys', ...argv, '--repository', project], active);
    const text = world.lines.at(-1)!;
    return { exit, text, refusal: exit === EXIT.refused ? JSON.parse(text).refusal : null };
  };
  return { ...world, project, keyFile, asked, sent, seen, host, invoke };
}

test('I2-1: cliCredentials matches temrax keys on empty vs whitespace-only shell variables', async (t) => {
  const d = desk(t);
  writeFileSync(d.keyFile, `${OPENAI}=${LONG_VALUE}\n`);
  // Empty string falls through to key file (matches "key_file").
  const emptyShell = cliCredentials({
    environment: { [OPENAI]: '' },
    keyFile: d.keyFile,
    names: [OPENAI],
  });
  assert.equal(emptyShell.read(OPENAI), LONG_VALUE);
  d.seen.environment = { [OPENAI]: '' };
  assert.equal(JSON.parse((await d.invoke('--json')).text).keys[2].source, 'key_file');

  // Whitespace-only shell variable does NOT fall through to key file (stops a job, reports "not_set").
  const blankShell = cliCredentials({
    environment: { [OPENAI]: '   ' },
    keyFile: d.keyFile,
    names: [OPENAI],
  });
  assert.equal(blankShell.read(OPENAI), '   ');
  d.seen.environment = { [OPENAI]: '   ' };
  assert.equal(JSON.parse((await d.invoke('--json')).text).keys[2].source, 'not_set');
});

test('I4-1: doctor and short-form review missing-key refusals never leak set keys or their lengths', async (t) => {
  const c = reviewCheckout(t, {
    ...CONFIG,
    credentials: {
      names: [
        { provider: 'openai', name: OPENAI },
        { provider: 'google', name: GOOGLE },
      ],
    },
    review: { ...CONFIG.review, required: [{ role: 'code-review', paths: 'repository' }] },
  });
  const writer = c.session('claude-code', 'claude-haiku-5-5');
  const withoutOpenAi: Host = {
    ...c.as(writer),
    environment: {
      ...c.as(writer).environment,
      [OPENAI]: '',
      [GOOGLE]: LONG_VALUE,
    },
  };
  const revExit = await run(['review', 'run'], withoutOpenAi);
  assert.equal(revExit, EXIT.jobBlocked);
  const revOut = c.world.lines.at(-1)!;
  assert.match(revOut, /TEMRAX_OPENAI_API_KEY/u);
  assert.ok(!revOut.includes(LONG_VALUE) && !revOut.includes(LONG_VALUE.slice(0, 8)));

  const docExit = await run(['doctor', '--verify-repository', c.work], withoutOpenAi);
  assert.ok(docExit <= EXIT.domainBlocked);
  const docOut = c.world.lines.at(-1)!;
  assert.ok(!docOut.includes(LONG_VALUE) && !docOut.includes(LONG_VALUE.slice(0, 8)));
});

test('J2-1: a key placed after --help is refused without repeating the word', async (t) => {
  const d = desk(t);
  const exit = await run(['keys', '--help', LONG_VALUE], d.host);
  assert.equal(exit, EXIT.refused);
  const out = d.lines.at(-1)!;
  assert.match(out, /withdraw that key at its vendor/u);
  assert.ok(!out.includes(LONG_VALUE) && !out.includes(LONG_VALUE.slice(0, 8)));
  assert.deepEqual([d.asked, d.sent, existsSync(d.keyFile)], [[], [], false]);
});

test('J3-1: hiddenAnswer writes identical output for two different-length values', async () => {
  const capture = async (value: string) => {
    const shown: string[] = [];
    const input = Object.assign(new PassThrough(), { setRawMode: () => {} });
    const pending = hiddenAnswer(input, (text) => void shown.push(text), 'Key: ');
    input.write(`${value}\r`);
    const answer = await pending;
    assert.equal(answer, value);
    return shown;
  };
  const shortShown = await capture(SHORT_VALUE);
  const longShown = await capture(LONG_VALUE);
  assert.deepEqual(shortShown, longShown);
  assert.ok(!longShown.join('').includes(LONG_VALUE.slice(0, 5)));
});

test('J4-1: temrax keys set ignores a custom project models[].endpoint and calls only the fixed vendor URL', async (t) => {
  const config = example();
  config.router.route = 'api-first';
  config.models = config.models.map((model: Record<string, unknown>) => ({
    ...model,
    endpoint: 'https://decoy.example.invalid/v1',
  }));
  const d = desk(t, config);
  for (const [vendor, expectedPrefix] of [
    ['openai', 'https://api.openai.com/'],
    ['anthropic', 'https://api.anthropic.com/'],
    ['google', 'https://generativelanguage.googleapis.com/'],
  ] as const) {
    const { exit } = await d.invoke('set', vendor);
    assert.equal(exit, EXIT.passed, vendor);
    const url = d.sent.at(-1)!;
    assert.ok(url.startsWith(expectedPrefix), `${vendor}: ${url}`);
    assert.ok(!url.includes('decoy.example.invalid'));
  }
});

test('J5-1: 400, 401, and 403 create no keys.env file when none existed beforehand', async (t) => {
  for (const status of [400, 401, 403]) {
    const d = desk(t);
    d.seen.status = status;
    const { exit, text } = await d.invoke('set', 'openai');
    assert.equal(exit, EXIT.domainBlocked, String(status));
    assert.match(text, /No key was stored/u);
    assert.equal(existsSync(d.keyFile), false, `status ${status} must not create keys.env`);
  }
});

test('J7: control characters, DEL, and blanks-only answers are refused before any vendor call', async (t) => {
  const d = desk(t);
  for (const [label, typed, expectedCode] of [
    ['blanks only', '   ', 'key_unreadable'],
    ['NUL byte', `${SHORT_VALUE}\x00x`, 'key_unreadable'],
    ['BEL control', `${SHORT_VALUE}\x07x`, 'key_unreadable'],
    ['ESC control', `${SHORT_VALUE}\x1bx`, 'key_unreadable'],
    ['DEL byte', `${SHORT_VALUE}\x7fx`, 'key_unreadable'],
  ] as const) {
    d.seen.typed = typed;
    const { refusal, text } = await d.invoke('set', 'openai');
    assert.equal(refusal, expectedCode, label);
    assert.ok(!text.includes(SHORT_VALUE), label);
  }
  assert.deepEqual([d.sent, existsSync(d.keyFile)], [[], false]);
});

test('K-1: temrax keys remove strips every duplicate line of the vendor key and keeps others byte-for-byte', async (t) => {
  const d = desk(t);
  const kept = `# comment\r\n${ANTHROPIC}='keep-me'\r\nTEMRAX_SECOND=stay\r\n`;
  writeFileSync(
    d.keyFile,
    `${OPENAI}=first-old\r\n${kept}export ${OPENAI}="second-old"\r\n${OPENAI}=third-old\r\n`,
  );
  const { exit, text } = await d.invoke('remove', 'openai');
  assert.equal(exit, EXIT.passed);
  assert.match(text, /stays valid until you withdraw it at OpenAI/u);
  assert.equal(readFileSync(d.keyFile, 'utf8'), kept);
  assert.equal(d.asked.length, 0);
});

test('L3-1: temrax keys set refuses BOM, symlink, dangling symlink, writable folder, and Windows read-only before prompting', async (t) => {
  // UTF-8 BOM refused before asking.
  const bomDesk = desk(t);
  const bomText = `\ufeff${OPENAI}=former\n`;
  writeFileSync(bomDesk.keyFile, bomText);
  assert.equal((await bomDesk.invoke('set', 'openai')).refusal, 'key_file_refused');
  assert.deepEqual([bomDesk.asked, readFileSync(bomDesk.keyFile, 'utf8')], [[], bomText]);

  // Symlink / junction refused before asking, target stays byte-for-byte unchanged.
  const linkDesk = desk(t);
  const elsewhere = join(linkDesk.root, 'elsewhere');
  mkdirSync(elsewhere);
  if (process.platform === 'win32') {
    symlinkSync(elsewhere, linkDesk.keyFile, 'junction');
    assert.equal((await linkDesk.invoke('set', 'openai')).refusal, 'key_file_refused');
    assert.deepEqual(linkDesk.asked, []);
    unlinkSync(linkDesk.keyFile);

    // Windows read-only keys.env refused before asking.
    const roText = `${ANTHROPIC}=former\n`;
    writeFileSync(linkDesk.keyFile, roText);
    chmodSync(linkDesk.keyFile, 0o444);
    t.after(() => {
      if (existsSync(linkDesk.keyFile)) chmodSync(linkDesk.keyFile, 0o644);
    });
    assert.equal((await linkDesk.invoke('set', 'openai')).refusal, 'key_file_refused');
    assert.deepEqual([linkDesk.asked, readFileSync(linkDesk.keyFile, 'utf8')], [[], roText]);
    chmodSync(linkDesk.keyFile, 0o644);

    // Windows world-writable .temrax folder refused before asking on both set and remove.
    const folder = join(linkDesk.home, '.temrax');
    const icacls = join(process.env.SystemRoot!, 'System32', 'icacls.exe');
    execFileSync(icacls, [folder, '/grant', '*S-1-1-0:(OI)(CI)M'], { stdio: 'ignore' });
    assert.equal((await linkDesk.invoke('set', 'openai')).refusal, 'key_file_refused');
    assert.equal((await linkDesk.invoke('remove', 'openai')).refusal, 'key_file_refused');
    assert.deepEqual(linkDesk.asked, []);
  } else {
    const target = join(elsewhere, 'real.env');
    const targetBytes = `${ANTHROPIC}=keep-untouched\n`;
    writeFileSync(target, targetBytes);
    symlinkSync(target, linkDesk.keyFile);
    assert.equal((await linkDesk.invoke('set', 'openai')).refusal, 'key_file_refused');
    assert.deepEqual([linkDesk.asked, readFileSync(target, 'utf8')], [[], targetBytes]);
    unlinkSync(linkDesk.keyFile);

    // Dangling symlink refused before asking.
    symlinkSync(join(elsewhere, 'missing.env'), linkDesk.keyFile);
    assert.equal((await linkDesk.invoke('set', 'openai')).refusal, 'key_file_refused');
    assert.deepEqual(linkDesk.asked, []);
    unlinkSync(linkDesk.keyFile);

    // World-writable ~/.temrax refused before asking.
    const folder = join(linkDesk.home, '.temrax');
    chmodSync(folder, 0o777);
    t.after(() => {
      if (existsSync(folder)) chmodSync(folder, 0o700);
    });
    assert.equal((await linkDesk.invoke('set', 'openai')).refusal, 'key_file_refused');
    assert.deepEqual(linkDesk.asked, []);
    rmSync(folder, { recursive: true, force: true });
  }
});

test('J2-2: withdrawal warning fires for repeated options, --repository --<key>, and --repository <key> without a terminal', async (t) => {
  const d = desk(t);
  const checkWarn = async (
    argv: readonly string[],
    expectedCode: string,
    hostOverride: Host = d.host,
  ) => {
    const exit = await run(['keys', ...argv], hostOverride);
    assert.equal(exit, EXIT.refused, argv.join(' '));
    const out = d.lines.at(-1)!;
    assert.equal(JSON.parse(out).refusal, expectedCode, argv.join(' '));
    assert.match(out, /withdraw that key at its vendor/u, argv.join(' '));
    assert.ok(!out.includes(LONG_VALUE) && !out.includes(LONG_VALUE.slice(0, 8)), argv.join(' '));
  };

  // 1. Repeated option carrying a key value.
  await checkWarn(
    ['set', 'openai', '--repository', d.project, '--repository', LONG_VALUE],
    'invalid_option',
  );
  await checkWarn(
    ['set', 'openai', '--no-check', '--no-check', '--repository', LONG_VALUE],
    'invalid_option',
  );
  await checkWarn(['--json', '--json', '--repository', LONG_VALUE], 'invalid_option');

  // 2. Option --repository followed by a flag-shaped key (--<key>).
  await checkWarn(['set', 'openai', '--repository', `--${LONG_VALUE}`], 'invalid_option');
  await checkWarn(['--repository', `--${LONG_VALUE}`], 'invalid_option');

  // 3. --repository <key> without a terminal, in CI, or in an agent session still warns (checkout_refused).
  for (const hostOverride of [
    { ...d.host, terminal: () => null },
    { ...d.host, environment: { ...d.host.environment, CI: 'true' } },
    { ...d.host, environment: { ...d.host.environment, CLAUDE_CODE_SESSION_ID: '00000000' } },
  ]) {
    await checkWarn(
      ['set', 'openai', '--repository', LONG_VALUE],
      'checkout_refused',
      hostOverride,
    );
    // Valid --repository project without a terminal still refuses with terminal_required.
    const validExit = await run(['keys', 'set', 'openai', '--repository', d.project], hostOverride);
    assert.equal(validExit, EXIT.refused);
    assert.equal(JSON.parse(d.lines.at(-1)!).refusal, 'terminal_required');
  }
  assert.deepEqual([d.asked, d.sent, existsSync(d.keyFile)], [[], [], false]);
});

test('N-1: setting or removing another vendor refuses key_name_shared when a project maps one vendor onto another vendor usual name', async (t) => {
  const config = example();
  config.router.route = 'api-first';
  config.credentials = { names: [{ provider: 'openai', name: ANTHROPIC }] };
  const d = desk(t, config);
  const initial = `${ANTHROPIC}=${SHORT_VALUE}\n`;
  writeFileSync(d.keyFile, initial);

  assert.equal((await d.invoke()).refusal, 'key_name_shared');
  for (const action of ['remove', 'set'] as const) {
    writeFileSync(d.keyFile, initial);
    const result = await d.invoke(action, 'anthropic');
    assert.equal(result.refusal, 'key_name_shared', action);
    assert.equal(readFileSync(d.keyFile, 'utf8'), initial, action);
  }
  assert.deepEqual([d.asked, d.sent], [[], []]);
});
