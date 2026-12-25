// Settings of `.git/config` that ordinary projects have. Each one that passes has its reason: no program
// starts by it, and nothing that Temrax reads changes. The keys and their readers were looked up in the
// documentation and the source of Git 2.56.1.

/** Key, a value that Git acts on, and why it is no danger. */
export const HARMLESS: readonly (readonly [string, string, string])[] = [
  ['pull.rebase', 'true', 'only `git pull` reads it, and Temrax never pulls'],
  ['pull.ff', 'only', 'only `git pull` reads it, and Temrax never pulls'],
  [
    'fetch.prune',
    'true',
    'a fetch of Temrax names each ref, and Git ends without one that the remote does not have',
  ],
  ['fetch.pruneTags', 'true', 'only a fetch that names no ref acts on it'],
  ['rerere.enabled', 'true', 'it acts on conflicts in a working tree, and merge-tree has none'],
  [
    'rerere.autoUpdate',
    'true',
    'it stages what rerere resolved, and Temrax has nothing to resolve',
  ],
  ['push.default', 'current', 'it chooses what a push without a ref sends, and Temrax sends none'],
  ['push.autoSetupRemote', 'true', 'only `git push` reads it, and Temrax never pushes'],
  ['push.followTags', 'true', 'only `git push` reads it, and Temrax never pushes'],
  [
    'commit.gpgSign',
    'true',
    '`git commit-tree` does not read it, and the guarded calls write with no other',
  ],
  ['commit.template', 'no-such-file', 'only `git commit` reads it'],
  ['commit.verbose', 'true', 'only `git commit` reads it'],
  ['maintenance.auto', 'true', 'the default of Git, and a fetch of Temrax switches it off'],
  ['maintenance.strategy', 'incremental', 'only `git maintenance run` reads it'],
  ['lfs.repositoryformatversion', '0', 'only Git LFS reads it, as the number of its own format'],
  ['gui.wmstate', 'zoomed', 'only the window of `git gui` reads it'],
  ['gui.encoding', 'utf-8', 'only the windows of `git gui` and `gitk` read it'],
];

/** Neighbours of the harmless ones that can start a program, or whose effect is in doubt. */
export const DOUBTFUL: readonly (readonly [string, string])[] = [
  // `git merge` reads both as well, and a strategy is a program named `git-merge-<name>`.
  ['pull.twohead', 'example'],
  ['pull.octopus', 'example'],
  ['fetch.recurseSubmodules', 'true'],
  ['push.gpgSign', 'true'],
  ['push.recurseSubmodules', 'on-demand'],
  ['commit.cleanup', 'verbatim'],
  ['maintenance.prefetch.enabled', 'true'],
  // No Git reads this one. Nobody knows what a later one does with it.
  ['rerere.example', 'true'],
  ['guitool.Example.cmd', 'example-tool'],
  // They change what Git answers to Temrax.
  ['diff.algorithm', 'histogram'],
  ['log.showSignature', 'true'],
];
