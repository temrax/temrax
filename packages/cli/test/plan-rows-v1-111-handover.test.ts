// Trial QA plan rows (12, 13, 14, 15, 16, 17, 19, 21, and join delta) for V1.111.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { resolveConfig } from '@temrax/core/config';
import { run } from '../src/cli.ts';
import { deliverProject } from './support/deliver-command.ts';
import { platformChecks } from '../src/doctor-vcs.ts';
import type { Host } from '../src/host.ts';
import { EXIT } from '../src/outcome.ts';
import { skillFiles } from '../src/skills.ts';
import { accountHome } from './support/account-home.ts';
import {
  mergePolicy,
  noRead,
  pullRule,
  settings as mergeSettings,
} from './support/deliver-protected.ts';
import { realDelivery, ruleInMemory } from './support/protected-rows.ts';
import { setup } from './support/delivery.ts';
import { VERIFIED_PROJECT } from './support/claim-7.ts';
import { git, NAME } from './support/gate-world.ts';
import { typedIn } from './support/typed-in.ts';
import {
  adapter,
  branchRules,
  classicRule,
  defaultBranchAnswer,
  landingAnswer,
  ok,
  platform,
  records,
} from '../../vcs-github/test/support/world.ts';
import { makeHost } from './support/world.ts';
import { usePlainSupervisor } from './support/plain-supervisor.ts';

usePlainSupervisor();

test('row 12, row 13, row 14: exact 0/1/5/6/8 checks, overlapping checks, 1-commit disabled settings, null methods, and release/2.x branch', async (t) => {
  const at = await setup(t, 'pass', 'release/2.x');
  accountHome(t, at.world.host.home);
  const ruleset = (...nodes: object[]) => ({
    ...branchRules(),
    rules: { totalCount: nodes.length, nodes },
  });
  const checkRule = (...names: string[]) => ({
    type: 'REQUIRED_STATUS_CHECKS',
    parameters: { requiredStatusChecks: names.map((context) => ({ context })) },
  });

  // Row 12: exact 0, 1, 5 (no "and 0 more"), 6 ("and 1 more"), 8 ("and 3 more"), and classic+ruleset overlap deduplication.
  const checkCases = [
    [ruleset(checkRule()), 'passed checks', /and \d+ more/u],
    [ruleset(checkRule('ci')), 'the passed check "ci"', /and \d+ more/u],
    [
      ruleset(checkRule('c1', 'c2', 'c3', 'c4', 'c5')),
      'the passed checks "c1", "c2", "c3", "c4", "c5"',
      /and \d+ more/u,
    ],
    [
      ruleset(checkRule('c1', 'c2', 'c3', 'c4', 'c5', 'c6')),
      'the passed checks "c1", "c2", "c3", "c4", "c5" and 1 more',
      /"c6"/u,
    ],
    [
      ruleset(checkRule('c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8')),
      'the passed checks "c1", "c2", "c3", "c4", "c5" and 3 more',
      /"c6"/u,
    ],
    [
      {
        ...branchRules([], {
          ...classicRule('requiresStatusChecks'),
          requiredStatusCheckContexts: ['dup', 'classic-only'],
        }),
        rules: { totalCount: 1, nodes: [checkRule('dup', 'ruleset-only')] },
      },
      'the passed checks "dup", "ruleset-only", "classic-only"',
      /and \d+ more/u,
    ],
  ] as const;
  for (const [index, [rules, expected, forbidden]] of checkCases.entries()) {
    at.remote.rules = rules;
    at.remote.merges = mergeSettings(true, true, true);
    const line = index === 0 ? await realDelivery(at) : await ruleInMemory(t, at);
    assert.equal(line.exit, EXIT.passed);
    const { hint, next, outcome } = line;
    assert.equal(outcome, 'verified');
    assert.ok(hint.includes(`They ask at least for: ${expected}.`), hint);
    assert.doesNotMatch(hint, forbidden);
    // Row 14: non-main default branch with slash appears cleanly in next.collect and hint.
    assert.equal(
      next.collect,
      `temrax observe --fetch --main refs/remotes/origin/release/2.x --github-repository ${NAME} --github-pull-request 7`,
    );
    assert.ok(hint.includes('First check that release/2.x still points to'), hint);
  }

  // Row 12 & Row 13: 1-commit branch with all three merge settings disabled -> "this branch has 1 commit" & next.merge: null.
  at.remote.rules = branchRules();
  at.remote.merges = mergeSettings(false, false, false);
  const allOff = await realDelivery(at);
  assert.equal(allOff.exit, EXIT.passed);
  assert.equal(allOff.outcome, 'verified');
  assert.equal(allOff.next.merge, null);
  assert.match(allOff.hint, /and this branch has 1 commit\./u);
  assert.match(allOff.hint, /They leave no way to merge that Temrax can name/u);

  // Row 13: merge-only + linear history, and rebase-only + signed commits -> next.merge: null.
  for (const [rules, merges] of [
    [branchRules(['REQUIRED_LINEAR_HISTORY']), mergeSettings(false, true, false)],
    [branchRules([], classicRule('requiresLinearHistory')), mergeSettings(false, true, false)],
    [branchRules(['REQUIRED_SIGNATURES']), mergeSettings(false, false, true)],
    [branchRules([], classicRule('requiresCommitSignatures')), mergeSettings(false, false, true)],
  ] as const) {
    at.remote.rules = rules;
    at.remote.merges = merges;
    // The forbidden flags are checked in the entire delivered JSON, including other messages.
    const line = await realDelivery(at);
    assert.equal(line.exit, EXIT.passed);
    assert.ok(line.next && line.hint);
    assert.equal(line.outcome, 'verified');
    assert.equal(line.next.merge, null);
    assert.match(line.hint, /They leave no way to merge that Temrax can name/u);
    assert.doesNotMatch(JSON.stringify(line), /--admin|--auto/u);
  }
  assert.equal(at.service.advances().length, 0);
});

test('row 15, row 16, row 17: red gate & draft under protected rules, init on renamed repo, missing_repository token precedence', async (t) => {
  // Row 15: red standalone gate under protected rules blocks with verification_failed / red_evidence, exit 1, no next.merge.
  const red = await setup(t, 'red');
  red.remote.rules = pullRule('SQUASH');
  const redExit = await run(
    [
      'gate',
      '--repository',
      red.world.work,
      '--repository-name',
      NAME,
      '--pull-request',
      '7',
      '--vcs',
      'github',
      '--gh',
      red.target.gh,
      '--git',
      red.target.repo.git,
    ],
    red.hostFor([red.row]),
  );
  assert.equal(redExit, EXIT.domainBlocked);
  assert.equal(red.world.last().outcome, 'blocked');
  assert.equal(red.world.last().reason, 'verification_failed');
  assert.equal(red.world.last().verification, 'red_evidence');
  assert.equal(red.world.last().next, undefined);
  assert.equal(red.service.advances().length, 0);

  // Row 15: initial draft PR under protected rules gives pull_refused, exit 3, 0 test starts.
  const counted = await setup(t, 'counted');
  counted.remote.rules = pullRule('SQUASH');
  await assert.rejects(
    deliverProject(counted.hostFor([{ ...counted.row, draft: true }]), counted.target),
    { code: 'pull_refused' },
  );
  assert.equal(existsSync(join(counted.world.world.root, 'starts')), false);

  // Row 16: flag-free temrax init on a renamed repository (owner-only, repo-only, both) refuses
  // checkout_refused with the new canonical name and replacement command, writing no setup files.
  const initWorld = makeHost(t);
  const initDir = join(initWorld.root, 'init-repo');
  const ghBin = join(initWorld.root, 'fake-gh-bin');
  mkdirSync(initDir, { recursive: true });
  mkdirSync(ghBin, { recursive: true });
  writeFileSync(join(ghBin, process.platform === 'win32' ? 'gh.exe' : 'gh'), '', { mode: 0o755 });
  git(initDir, ['init', '--quiet', '--initial-branch', 'main']);
  writeFileSync(
    join(initDir, 'package.json'),
    JSON.stringify({ name: 'toy', private: true, scripts: { test: 'node --test' } }),
  );
  git(initDir, ['add', 'package.json']);
  git(initDir, ['commit', '-qm', 'Start']);
  git(initDir, ['remote', 'add', 'origin', `https://github.com/${NAME}.git`]);
  const tip = git(initDir, ['rev-parse', 'HEAD']).trim();
  let canonical = NAME;
  const initService = platform({
    read: noRead,
    defaultBranch: () => ({ exit: 0, stdout: defaultBranchAnswer('main', tip, canonical) }),
  });
  const initHost: Host = {
    ...initWorld.host,
    environment: {
      ...initWorld.host.environment,
      PATH: `${ghBin}${delimiter}${initWorld.host.environment.PATH ?? ''}`,
    },
    github: () => initService.runner,
  };
  typedIn(t, initDir);
  for (const renamed of ['new-owner/temrax', 'temrax/new-name', 'new-owner/new-name'] as const) {
    canonical = renamed;
    const exit = await run(['init'], initHost);
    assert.equal(exit, EXIT.refused, renamed);
    const line = JSON.parse(initWorld.lines.at(-1)!);
    assert.equal(line.refusal, 'checkout_refused', renamed);
    assert.equal(
      line.message,
      `This repository is called ${renamed} on GitHub now, and "origin" still has its old name. Run: git remote set-url origin "https://github.com/${renamed}.git" Then start again.`,
    );
    assert.equal(existsSync(join(initDir, 'temrax.config.json')), false, renamed);
    assert.equal(existsSync(join(initDir, 'AGENTS.md')), false, renamed);
  }
  // Case-only difference in canonical name proceeds past rename check (does not give checkout_refused).
  canonical = NAME.toUpperCase();
  const caseExit = await run(['init'], {
    ...initHost,
    execution: () => {
      throw new Error('stopped at launcher');
    },
  });
  assert.equal(caseExit, EXIT.refused);
  assert.notEqual(JSON.parse(initWorld.lines.at(-1)!).refusal, 'checkout_refused');

  // Row 17: missing_repository with GH_TOKEN alone, GITHUB_TOKEN alone, and BOTH (GH_TOKEN wins, no value leaked).
  counted.remote.missing = true;
  const secret = 'synthetic-token-never-real-value';
  for (const [env, expectedVar] of [
    [{ GH_TOKEN: secret, GITHUB_TOKEN: undefined }, 'GH_TOKEN'],
    [{ GH_TOKEN: undefined, GITHUB_TOKEN: secret }, 'GITHUB_TOKEN'],
    [{ GH_TOKEN: secret, GITHUB_TOKEN: secret }, 'GH_TOKEN'],
  ] as const) {
    const host = counted.hostFor([counted.row]);
    let message = '';
    let code = '';
    await deliverProject(
      { ...host, environment: { ...host.environment, ...env } },
      counted.target,
    ).catch((err: { code?: string; message?: string }) => {
      code = err.code ?? '';
      message = err.message ?? '';
    });
    assert.equal(code, 'github_unavailable');
    assert.ok(message.includes(`variable ${expectedVar} of this shell`), message);
    assert.equal(message.includes(secret), false);
  }
  assert.equal(existsSync(join(counted.world.world.root, 'starts')), false);
});

test('row 19: doctor --vcs github distinguishes rebase-only (fast-forward), merge-only (fast-forward), and all-disabled (hand-over)', async () => {
  const single = resolveConfig({ project: '{"schemaVersion":7}' });
  for (const [merges, expectedPath] of [
    [mergeSettings(false, false, true), 'fast-forward'],
    [mergeSettings(false, true, false), 'fast-forward'],
    [mergeSettings(true, false, false), 'hand-over'],
    [mergeSettings(false, false, false), 'hand-over'],
  ] as const) {
    const payload = {
      data: {
        repository: {
          viewerPermission: 'WRITE',
          mergeQueue: null,
          ...merges,
          defaultBranchRef: {
            name: 'release/2.x',
            target: { oid: 'a'.repeat(40) },
            ...branchRules(['DELETION', 'NON_FAST_FORWARD']),
          },
        },
      },
    };
    const host = {
      github: () => ({
        run: async (args: readonly string[]) =>
          args.includes('/user')
            ? { exit: 0, stdout: new Uint8Array() }
            : { exit: 0, stdout: Buffer.from(JSON.stringify(payload)) },
      }),
    } as unknown as Host;
    const [check] = await platformChecks(host, { gh: 'gh', repository: NAME }, [single]);
    assert.equal(check!.id, 'vcs.github.settings');
    assert.equal(check!.status, 'passed');
    assert.equal(check!.detail.path, expectedPath);
    assert.equal(check!.detail.target, 'release/2.x');
  }
});

test('row 21: temrax ui outcomes page renders merge-on-GitHub guidance for 1 and 2 unfetched decisions and omits it for 0', () => {
  const readPage = (name: string) =>
    readFileSync(new URL(`../src/ui/page/${name}`, import.meta.url), 'utf8');
  const render = (unfetched: number) => {
    const tree = runInNewContext(
      `
      const h = (tag, attrs, ...children) => ({ tag, attrs, children: children.flat() });
      const code = (text) => ({ tag: 'code', text });
      const command = (text) => ({ tag: 'command', text });
      const plural = (count, one, many = count === 1 ? one : one + 's') => count + ' ' + (count === 1 ? one : many);
      ${readPage('figures.js')};
      ${readPage('outcomes.js')};
      fetchFirst();
      `,
      { DATA: { cost: { unfetched }, journal: { state: 'ok' } } },
    );
    const flatten = (node: unknown): string => {
      if (node === null || node === undefined) return '';
      if (typeof node === 'string') return node;
      if (Array.isArray(node)) return node.map(flatten).join('');
      const obj = node as { text?: string; children?: unknown[] };
      return `${obj.text ?? ''}${flatten(obj.children ?? [])}`;
    };
    return tree === null ? null : flatten(tree);
  };

  assert.equal(render(0), null);
  const one = render(1);
  assert.ok(one !== null);
  assert.match(one, /1 pull request/u);
  assert.match(one, /Where the rules leave the merge to GitHub, merge there first\./u);

  const two = render(2);
  assert.ok(two !== null);
  assert.match(two, /2 pull requests/u);
  assert.match(two, /Where the rules leave the merge to GitHub, merge there first\./u);
});

test('join delta (rows 06, 17, 20): graft-immune commitShape, GH_TOKEN vs SSO/proxy_auth, and pre-V1.111 SHIP skill upgrade', async (t) => {
  // Row 06 × #682: a forged info/grafts file cannot disguise a 2-commit branch or merge commit as 1 plain commit.
  const { local, commit, git: runGit, base } = records(t);
  const first = commit({ 'a.txt': 'v1\n' }, [base]);
  const twoCommits = commit({ 'a.txt': 'v2\n' }, [first]);
  const side = commit({ 'b.txt': 'side\n' }, [base]);
  const mergeHead = commit({ 'a.txt': 'v1\n', 'b.txt': 'side\n' }, [first, side]);
  mkdirSync(join(local.repository, 'info'), { recursive: true });
  writeFileSync(
    join(local.repository, 'info', 'grafts'),
    `${twoCommits} ${base}\n${mergeHead} ${base}\n`,
  );
  // Plain Git is fooled by info/grafts into counting 1 commit and 0 merges.
  assert.equal(runGit(['rev-list', '--count', twoCommits, `^${base}`]), '1');
  assert.equal(runGit(['rev-list', '--count', '--min-parents=2', mergeHead, `^${base}`]), '0');

  for (const [head, merges, label] of [
    [twoCommits, mergeSettings(true, false, false), '2 commits under squash-only'],
    [mergeHead, mergeSettings(false, false, true), 'merge commit under rebase-only'],
  ] as const) {
    const tree = runGit(['rev-parse', `${head}^{tree}`]);
    const gh = platform({
      read: noRead,
      landing: () => {
        const answer = landingAnswer(base, head, false);
        Object.assign(answer.data.repository, merges);
        return ok(JSON.stringify(answer));
      },
      advance: () => ok('{}'),
    });
    const res = await adapter(gh.runner, local).fastForward!({ id: 7, base, head, tree });
    assert.equal(res.outcome, 'verified', label);
    assert.equal(gh.advances().length, 0, label);
  }

  // Row 17 × #502: with GH_TOKEN set, SSO (403) and proxy_auth (407) keep their own diagnosis,
  // while auth (401) names GH_TOKEN and never leaks its value.
  const at = await setup(t, 'counted');
  const secret = 'synthetic-join-token-never-real';
  for (const [reply, expected, forbidden] of [
    [
      {
        exit: 1,
        stdout: Buffer.from(
          JSON.stringify({
            message: 'Resource protected by organization SAML enforcement',
          }),
        ),
      },
      /single sign-on \(SSO\).*gh repo view/u,
      /GH_TOKEN|gh auth login|synthetic-join-token/u,
    ],
    [
      {
        exit: 1,
        stdout: Buffer.from(JSON.stringify({ status: '407' })),
      },
      /HTTP 407/u,
      /GH_TOKEN|gh auth login|synthetic-join-token/u,
    ],
    [
      {
        exit: 1,
        stdout: Buffer.from(JSON.stringify({ message: 'Bad credentials' })),
      },
      /variable GH_TOKEN of this shell/u,
      /gh auth login|synthetic-join-token/u,
    ],
  ] as const) {
    const baseHost = at.hostFor([at.row]);
    let code = '';
    let message = '';
    await deliverProject(
      {
        ...baseHost,
        environment: { ...baseHost.environment, GH_TOKEN: secret },
        github: () => ({ run: async () => reply }),
      },
      at.target,
    ).catch((error: { code?: string; message?: string }) => {
      code = error.code ?? '';
      message = error.message ?? '';
    });
    assert.equal(code, 'github_unavailable');
    assert.match(message, expected);
    assert.doesNotMatch(message, forbidden);
  }
  assert.equal(existsSync(join(at.world.world.root, 'starts')), false);

  // Row 20 × #502: pre-V1.111 SHIP skill (without `--main refs/remotes/origin/<default branch>`)
  // upgrades cleanly on LF and CRLF, repeats as a no-op, and refuses a 1-character edit.
  const shipPaths = [
    '.claude/skills/temrax-ship/SKILL.md',
    '.agents/skills/temrax-ship/SKILL.md',
  ] as const;
  const currentShip = new Map(skillFiles.map((entry) => [entry.name, entry.text]));
  const ship140 = new Map(skillFiles.map((entry) => [entry.name, entry.previous[0]!]));
  const preV111 = (name: string) =>
    ship140
      .get(name)!
      .replace(
        '\n\nUse `temrax image check --image <file> --expect <claim>` for a visible risk that assertions cannot cover.\nFor a QA image demand, have the test record the exact claim and run `temrax image check --from-tests` after verification.',
        '',
      )
      .replace('--main refs/remotes/origin/<default branch> ', '');
  for (const eol of ['\n', '\r\n'] as const) {
    const world = makeHost(t);
    const repo = join(world.root, 'upgrade');
    mkdirSync(repo);
    git(repo, ['init', '--quiet', '--initial-branch', 'main']);
    writeFileSync(
      join(repo, 'package.json'),
      JSON.stringify({ name: 'toy', scripts: { test: 'node --test' } }) + '\n',
    );
    writeFileSync(
      join(repo, 'sum.test.js'),
      "import test from 'node:test';\ntest('ok', () => {});\n",
    );
    for (const path of shipPaths) {
      const full = join(repo, path);
      mkdirSync(join(full, '..'), { recursive: true });
      const text = preV111(path);
      writeFileSync(full, eol === '\r\n' ? text.replaceAll('\n', '\r\n') : text);
    }
    git(repo, ['add', '.']);
    git(repo, ['commit', '-qm', 'Seed pre-V1.111 ship skills']);
    assert.equal(await run(['init', '--repository', repo], world.host), EXIT.passed);
    const first = JSON.parse(world.lines.at(-1)!);
    for (const path of shipPaths) {
      assert.ok(first.changed.includes(path), path);
      const written = readFileSync(join(repo, path), 'utf8');
      assert.equal(written.includes('\r\n'), eol === '\r\n', path);
      assert.equal(written.replaceAll('\r\n', '\n'), currentShip.get(path), path);
    }
    assert.equal(await run(['init', '--repository', repo], world.host), EXIT.passed);
    assert.deepEqual(JSON.parse(world.lines.at(-1)!).changed, []);
  }
  // Edited pre-V1.111 SHIP skill must still refuse with init_conflict without overwriting.
  const editedWorld = makeHost(t);
  const editedRepo = join(editedWorld.root, 'edited');
  mkdirSync(editedRepo);
  git(editedRepo, ['init', '--quiet', '--initial-branch', 'main']);
  writeFileSync(
    join(editedRepo, 'package.json'),
    JSON.stringify({ name: 'toy', scripts: { test: 'node --test' } }) + '\n',
  );
  writeFileSync(
    join(editedRepo, 'sum.test.js'),
    "import test from 'node:test';\ntest('ok', () => {});\n",
  );
  const editedPath = shipPaths[0];
  const editedText = preV111(editedPath) + '\nLocal team note.\n';
  mkdirSync(join(editedRepo, editedPath, '..'), { recursive: true });
  writeFileSync(join(editedRepo, editedPath), editedText);
  git(editedRepo, ['add', '.']);
  git(editedRepo, ['commit', '-qm', 'Edited pre-V1.111 ship skill']);
  assert.equal(await run(['init', '--repository', editedRepo], editedWorld.host), EXIT.refused);
  assert.equal(JSON.parse(editedWorld.lines.at(-1)!).refusal, 'init_conflict');
  assert.equal(readFileSync(join(editedRepo, editedPath), 'utf8'), editedText);
});

test('an owner keeps a queued pull request even after all checks pass', async (t) => {
  const at = await setup(t, 'pass', true, {
    configText: mergePolicy('owner'),
    files: VERIFIED_PROJECT,
  });
  accountHome(t, at.world.host.home);
  at.remote.rules = pullRule('SQUASH');
  const answer = await realDelivery(at);
  assert.equal(answer.exit, EXIT.passed, JSON.stringify(answer));
  assert.equal(answer.outcome, 'verified');
  assert.equal(answer.next.merge, null);
  assert.match(answer.hint, /operation\.merge/u);
  assert.deepEqual(at.service.enqueues(), []);
  assert.deepEqual(at.service.advances(), []);
  at.onLanding(() => {
    at.remote.tip = at.row.head;
  });
  const moved = await realDelivery(at);
  assert.notEqual(moved.exit, EXIT.passed, JSON.stringify(moved));
  assert.deepEqual(at.service.enqueues(), []);
  assert.deepEqual(at.service.advances(), []);
});
