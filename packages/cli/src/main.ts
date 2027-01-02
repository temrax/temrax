#!/usr/bin/env node
export const CLI_NAME = 'temrax';

/** The version `engines` names in the manifest. */
export const NEEDED_NODE = '24.12.0';

/**
 * What a user of an older Node.js hears, or `null`. An older one cannot read the other files and does
 * not even know `import.meta.main`. So this file imports nothing at its top and keeps to a syntax that
 * every Node.js from 18 on reads.
 */
export function olderNode(version: string): string | null {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const [neededMajor = 0, neededMinor = 0] = NEEDED_NODE.split('.').map(Number);
  if (major > neededMajor || (major === neededMajor && minor >= neededMinor)) return null;
  return `Temrax needs Node.js ${neededMajor}.${neededMinor} or newer; this is ${version}. Install it from https://nodejs.org or with your version manager, then start again.`;
}

// Include module loading in the hook's input budget. The background writer needs neither the
// other commands nor the host's temporary directory, launcher or terminal.
async function hook(argv: string[]): Promise<number> {
  const at = new Date();
  const deadline = performance.now() + 1700;
  try {
    const { observeHook } = await import('./observe-hook.ts');
    return await observeHook(
      argv,
      {
        platform: process.platform,
        environment: process.env,
        stdin: () => process.stdin,
        now: () => at,
      },
      deadline,
    );
  } catch {
    // A failure to load observation must also leave the client alone.
    return 0;
  }
}

const older = olderNode(process.versions.node);
if (older !== null) {
  // The hook of a client never disturbs it. Everything else is refused as a call that cannot start.
  if (process.argv[2] !== 'observe' || process.argv[3] !== 'hook') {
    process.stderr.write(`${older}\n`);
    process.exitCode = 3;
  }
} else if (import.meta.main) {
  // Keep the current folder out of Windows program lookup, including in hooks and children.
  if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';
  const argv = process.argv.slice(2);
  if (argv[0] === 'observe' && argv[1] === 'hook') process.exitCode = await hook(argv.slice(2));
  else {
    const { processHost } = await import('./host.ts');
    const host = processHost();
    if (process.stdout.isTTY) {
      const { terminalStart } = await import('./progress.ts');
      terminalStart(host, argv);
    }
    const { run } = await import('./cli.ts');
    process.exitCode = await run(argv, host);
  }
}
