// The discovery fixtures have a local HEAD, no remote and no configuration pinned on main.
export function localInitRead(
  args: readonly string[],
  done: (error: null | { code: number }, out: Buffer) => void,
) {
  if (
    args.includes('for-each-ref') &&
    (args.at(-1) === 'refs/remotes/origin/HEAD' ||
      (args.at(-2) === 'refs/remotes/origin/' && args.at(-1) === 'refs/heads/'))
  )
    done(null, Buffer.alloc(0));
  else if (
    (args.includes('symbolic-ref') && args.at(-1) === 'refs/remotes/origin/HEAD') ||
    (args.includes('config') && args.at(-1) === 'remote.origin.url') ||
    (args.includes('rev-parse') && args.at(-1)?.startsWith('refs/'))
  )
    done({ code: 1 }, Buffer.alloc(0));
  else return false;
  return true;
}
