import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileSession } from '@temrax/telemetry';
import { claudeConfigDir, claudeProjectsDir } from '../src/claude-config.ts';
import { run } from '../src/cli.ts';
import { EXIT } from '../src/outcome.ts';
import { recordingOf } from '../src/recorded.ts';
import { sessionModels } from '../src/session-models.ts';
import { git } from './support/gate-world.ts';
import { makeHost } from './support/world.ts';

function claudeTranscript(cwd: string, sessionId: string, model: string): string {
  return (
    [
      JSON.stringify({
        type: 'user',
        sessionId,
        cwd,
        timestamp: '2027-01-02T01:00:00.000Z',
        message: { role: 'user', content: 'implement' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId,
        cwd,
        timestamp: '2027-01-02T01:00:05.000Z',
        message: {
          id: 'msg_01',
          role: 'assistant',
          model,
          stop_reason: 'end_turn',
          usage: { input_tokens: 1000, output_tokens: 200 },
          content: [{ type: 'text', text: 'done' }],
        },
      }),
    ].join('\n') + '\n'
  );
}

test('V1.525: claudeConfigDir and claudeProjectsDir honor valid absolute CLAUDE_CONFIG_DIR and ignore relative or malformed values', () => {
  assert.equal(
    claudeConfigDir({ platform: 'linux', environment: { CLAUDE_CONFIG_DIR: '/opt/claude-work' } }),
    '/opt/claude-work',
  );
  assert.equal(
    claudeProjectsDir({
      home: '/home/dev',
      platform: 'linux',
      environment: { CLAUDE_CONFIG_DIR: '/opt/claude-work' },
    }),
    join('/opt/claude-work', 'projects'),
  );
  assert.equal(
    claudeConfigDir({
      platform: 'win32',
      environment: { CLAUDE_CONFIG_DIR: 'X:\\claude-work' },
    }),
    'X:\\claude-work',
  );

  // Refusals / fallbacks: unset, empty, relative, drive-relative on Windows, control chars.
  for (const [platform, value] of [
    ['linux', undefined],
    ['linux', ''],
    ['linux', '   '],
    ['linux', './relative-claude'],
    ['linux', '/tmp/bad\0dir'],
    ['linux', '/tmp/bad\ndir'],
    ['win32', '\\drive-relative'],
    ['win32', 'relative\\claude'],
  ] as const) {
    assert.equal(
      claudeConfigDir({ platform, environment: { CLAUDE_CONFIG_DIR: value } }),
      null,
      `${platform}:${String(value)}`,
    );
    assert.equal(
      claudeProjectsDir({
        home: '/home/dev',
        platform,
        environment: { CLAUDE_CONFIG_DIR: value },
      }),
      join('/home/dev', '.claude', 'projects'),
      `${platform}:${String(value)}`,
    );
  }
});

test('V1.525: observe, sessionModels, and doctor recordingOf find Claude Code sessions under CLAUDE_CONFIG_DIR', async (t) => {
  const world = makeHost(t);
  const repo = join(world.root, 'repo');
  const customConfig = join(world.root, 'custom-claude');
  const sessionId = '0e1d2c3b-4a59-4687-9a5b-6c7d8e9f0125';
  const sessionKey = fileSession('claude-code', `${sessionId}.jsonl`)!;
  mkdirSync(repo, { recursive: true });
  const encodedRepo = realpathSync.native(repo).replace(/[^A-Za-z0-9]/gu, '-');
  const customProjects = join(customConfig, 'projects', encodedRepo);
  mkdirSync(customProjects, { recursive: true });

  git(repo, ['init', '--quiet', '--initial-branch', 'main']);
  writeFileSync(
    join(repo, 'temrax.config.json'),
    JSON.stringify({ schemaVersion: 2, observation: { predicate: 'merged-router-approval' } }) +
      '\n',
  );
  writeFileSync(join(repo, 'app.js'), 'export const x = 1;\n');
  git(repo, ['add', '--all']);
  git(repo, ['-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'init']);

  writeFileSync(
    join(customProjects, `${sessionId}.jsonl`),
    claudeTranscript(realpathSync.native(repo), sessionId, 'claude-opus-5-6'),
  );

  // Without CLAUDE_CONFIG_DIR: <home>/.claude/projects does not exist.
  const plainHost = { ...world.host, environment: { ...world.host.environment } };
  delete (plainHost.environment as Record<string, string | undefined>).CLAUDE_CONFIG_DIR;
  assert.equal(sessionModels(plainHost, { client: 'claude-code', session: sessionKey }), null);
  assert.match(recordingOf(plainHost.home, plainHost)['claude-code'], /~\/\.claude\/projects/u);

  // With CLAUDE_CONFIG_DIR: sessionModels and doctor recordingOf both find it.
  const customHost = {
    ...plainHost,
    environment: { ...plainHost.environment, CLAUDE_CONFIG_DIR: customConfig },
  };
  assert.deepEqual(sessionModels(customHost, { client: 'claude-code', session: sessionKey }), [
    'claude-opus-5-6',
  ]);
  assert.match(
    recordingOf(customHost.home, customHost)['claude-code'],
    /^Not recorded: how the answers of a subagent were paid\./u,
  );

  // Missing custom projects folder reports $CLAUDE_CONFIG_DIR/projects clearly.
  const missingCustom = {
    ...plainHost,
    environment: { ...plainHost.environment, CLAUDE_CONFIG_DIR: join(world.root, 'absent-claude') },
  };
  assert.equal(
    recordingOf(missingCustom.home, missingCustom)['claude-code'],
    'Nothing is recorded: there is no folder $CLAUDE_CONFIG_DIR/projects.',
  );

  // observe with CLAUDE_CONFIG_DIR emits the session from customProjects; without it emits none.
  const outWithout = join(world.root, 'obs-without');
  mkdirSync(outWithout, { recursive: true });
  const exitWithout = await run(
    ['observe', '--repository', repo, '--main', 'refs/heads/main', '--root', outWithout],
    plainHost,
  );
  assert.equal(exitWithout, EXIT.passed, world.lines.at(-1));
  const answerWithout = JSON.parse(world.lines.at(-1)!);
  assert.equal(answerWithout.emitted.written, 0);

  const outWith = join(world.root, 'obs-with');
  mkdirSync(outWith, { recursive: true });
  const exitWith = await run(
    ['observe', '--repository', repo, '--main', 'refs/heads/main', '--root', outWith],
    customHost,
  );
  assert.equal(exitWith, EXIT.passed, world.lines.at(-1));
  const answerWith = JSON.parse(world.lines.at(-1)!);
  assert.ok(answerWith.emitted.written > 0, JSON.stringify(answerWith));
  const reportWith = JSON.parse(readFileSync(answerWith.reportJson, 'utf8'));
  assert.ok((reportWith.sessions?.total ?? 0) >= 1 || answerWith.emitted.written >= 1);

  // Explicit --claude-projects still overrides CLAUDE_CONFIG_DIR.
  const emptyExplicit = join(world.root, 'empty-explicit-projects');
  mkdirSync(emptyExplicit, { recursive: true });
  const outOverride = join(world.root, 'obs-override');
  mkdirSync(outOverride, { recursive: true });
  const exitOverride = await run(
    [
      'observe',
      '--repository',
      repo,
      '--main',
      'refs/heads/main',
      '--root',
      outOverride,
      '--claude-projects',
      emptyExplicit,
    ],
    customHost,
  );
  assert.equal(exitOverride, EXIT.passed, world.lines.at(-1));
  const answerOverride = JSON.parse(world.lines.at(-1)!);
  assert.equal(answerOverride.emitted.written, 0);
});
