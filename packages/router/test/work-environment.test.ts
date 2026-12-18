import assert from 'node:assert/strict';
import test from 'node:test';
import { withoutCurrentDirectoryExecutables } from '../src/work/environment.ts';
import { workGitEnvironment } from '../src/work/tree.ts';

const guard = 'NoDefaultCurrentDirectoryInExePath';

test('work Git environment removes inherited Git overrides and locks Windows lookup', () => {
  const inherited = {
    PATH: 'trusted tools',
    GIT_CONFIG_COUNT: '1',
    NoDefaultCurrentDirectoryInExePath: '0',
    NODEFAULTCURRENTDIRECTORYINEXEPATH: '0',
  };
  const env = workGitEnvironment(inherited);
  assert.equal(env.GIT_CONFIG_COUNT, undefined);
  assert.equal(env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(env.PATH, inherited.PATH);
  if (process.platform === 'win32') {
    assert.equal(env[guard], '1');
    assert.deepEqual(
      Object.keys(env).filter((key) => key.toLowerCase() === guard.toLowerCase()),
      [guard],
    );
  } else {
    assert.equal(env[guard], '0');
  }
  assert.equal(inherited[guard], '0');
});

test('work client environment locks Windows lookup after client-specific values', () => {
  const inherited = { PATH: 'trusted tools', NODEFAULTCURRENTDIRECTORYINEXEPATH: '0' };
  const env = withoutCurrentDirectoryExecutables(inherited);
  assert.equal(env.PATH, inherited.PATH);
  if (process.platform === 'win32') {
    assert.equal(env[guard], '1');
    assert.deepEqual(
      Object.keys(env).filter((key) => key.toLowerCase() === guard.toLowerCase()),
      [guard],
    );
  } else {
    assert.deepEqual(env, inherited);
  }
});
