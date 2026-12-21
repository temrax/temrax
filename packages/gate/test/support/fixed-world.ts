import { fixtureViews } from './review-views.ts';
// A gate world whose commits carry fixed author and committer dates, so the same world gives the
// same commit IDs, and with them the same decision record, on every run and host. It holds what the
// composition test's world holds: the base files, the standard configuration, a head that changes
// the screens surface's paths, their merge commit, the authorized contract and both reviews.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gitGovernanceStore } from '@temrax/verify';
import type { GateInput } from '../../src/index.ts';
import { testGit } from '../../../supervisor/test/support/real-git.ts';
import { authorizeContract, baseFiles, type GateRepository } from './repository.ts';
import { contractHead, projectText, reviewView, verdict } from './world.ts';

const environment = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith('GIT_')),
  ),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_AUTHOR_NAME: 'Toy Author',
  GIT_AUTHOR_EMAIL: 'toy@example.invalid',
  GIT_COMMITTER_NAME: 'Toy Author',
  GIT_COMMITTER_EMAIL: 'toy@example.invalid',
  GIT_AUTHOR_DATE: '2026-12-11T12:00:00Z',
  GIT_COMMITTER_DATE: '2026-12-11T12:00:00Z',
};

/** The fixed world in a new folder; `remove` deletes it. */
export async function fixedWorld(): Promise<{
  readonly repository: GateRepository;
  readonly input: GateInput;
  readonly remove: () => void;
}> {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-gate-fixed-'));
  const path = join(folder, 'repository');
  mkdirSync(path);
  const run = (...args: string[]) =>
    execFileSync(testGit, ['-C', path, ...args], { encoding: 'utf8', env: environment }).trim();
  run('init', '--quiet');
  const write = (files: Readonly<Record<string, string | null>>) => {
    for (const [name, text] of Object.entries(files)) {
      const file = join(path, name);
      if (text === null) rmSync(file, { force: true });
      else {
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
      }
    }
  };
  const commit = (message: string) => {
    run('add', '--all');
    run('-c', 'commit.gpgsign=false', 'commit', '--quiet', '--allow-empty', '-m', message);
    return run('rev-parse', 'HEAD');
  };
  const commitOn: GateRepository['commitOn'] = (parent, files, message = 'Change') => {
    run('checkout', '--quiet', '--detach', parent);
    write(files);
    return commit(message);
  };
  const mergeOf: GateRepository['mergeOf'] = (base, head) => {
    run('checkout', '--quiet', '--detach', base);
    run('-c', 'commit.gpgsign=false', 'merge', '--quiet', '--no-ff', '--no-edit', head);
    return run('rev-parse', 'HEAD');
  };
  // Keep the original configuration bytes in the frozen decision fixture.
  const policies = { review: 'other-family', 'second-review': 'other-model', qa: 'any' };
  write({ ...baseFiles, 'temrax.config.json': projectText({ policies }) });
  const base = commit('Base');
  const head = commitOn(
    base,
    { 'src/a.ts': 'export const a = 2;\n', 'ui/screen.ts': 'screen 2;\n' },
    'Delivery',
  );
  const merge = mergeOf(base, head);
  const repository: GateRepository = {
    git: { repository: path, git: testGit },
    base,
    head,
    merge,
    run,
    commitOn,
    mergeOf,
  };
  const contract = await authorizeContract(repository, contractHead());
  const verdicts = gitGovernanceStore(repository.git, 'verdict');
  await verdicts.add(verdict({ base, head }));
  await verdicts.add(verdict({ base, head, role: 'second-review', used: 'astra' }));
  const input: GateInput = {
    git: repository.git,
    subject: { repository: 'temrax/demo', pullRequest: 7, base, head, merge },
    contract,
    green: null,
    verification: null,
    viewOf: fixtureViews(repository.git, reviewView),
  };
  return { repository, input, remove: () => rmSync(folder, { recursive: true, force: true }) };
}
