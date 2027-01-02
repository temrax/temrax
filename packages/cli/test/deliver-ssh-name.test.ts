// A remote that names GitHub by a name from the SSH settings is refused with the one command that
// sets an address for this project (V1.512). Temrax asks SSH nothing and pushes nowhere.
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { project } from '../src/deliver.ts';
import { setup } from './support/delivery.ts';
import { git, NAME } from './support/gate-world.ts';
import { gitPath } from './support/world.ts';

const SETTINGS = `Host github-work github.com-work
  HostName github.com
Host work-hub billing-uk b
  HostName ssh.github.com
Host github-old
  HostName gitlab.example.org
Host github.com
  HostName ssh.github.com
  Port 443
`;

test('an SSH name for GitHub is refused with a command, and the command leads to delivery', async (t) => {
  const { world } = await setup(t);
  const { host } = world;
  mkdirSync(join(world.world.home, '.ssh'), { recursive: true });
  writeFileSync(join(world.world.home, '.ssh', 'config'), SETTINGS);
  const answerFor = async (address: string) => {
    git(world.work, ['remote', 'set-url', 'origin', address]);
    return project(host, world.work, gitPath()).then(
      (found) => ({ name: found.name, message: '' }),
      (error: unknown) => ({ name: '', message: (error as Error).message }),
    );
  };

  for (const [address, name] of [
    [`git@github-work:${NAME}.git`, 'github-work'],
    [`github-work:${NAME}`, 'github-work'],
    [`git@github.com-work:${NAME}.git`, 'github.com-work'],
    [`ssh://git@work-hub/${NAME}.git`, 'work-hub'],
    // With a port, and a name of one letter.
    [`ssh://git@billing-uk:443/${NAME}.git`, 'billing-uk'],
    [`git@b:${NAME}.git`, 'b'],
  ] as const) {
    const { message } = await answerFor(address);
    assert.ok(message.includes(`SSH name "${name}"`), `${address}: ${message}`);
    const command = /"git (remote set-url origin \S+)"/u.exec(message)?.[1];
    assert.equal(command, `remote set-url origin https://YOUR-ACCOUNT@github.com/${NAME}.git`);
    // The printed command, with an account in it, gives an address that delivery takes.
    git(world.work, command.replace('YOUR-ACCOUNT', 'jane').split(' '));
    assert.equal((await project(host, world.work, gitPath())).name, NAME, address);
  }

  // No command for a name that leads elsewhere or that the settings do not know.
  for (const address of [`git@github-old:${NAME}.git`, `git@github-none:${NAME}.git`]) {
    const { message } = await answerFor(address);
    assert.match(message, /not a GitHub repository/u, address);
    assert.doesNotMatch(message, /set-url/u, address);
  }

  // The plain address stays as it is, whatever the settings say about github.com.
  assert.equal((await answerFor(`git@github.com:${NAME}.git`)).name, NAME);
});
