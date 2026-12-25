#!/usr/bin/env node
export const CLI_NAME = 'temrax';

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

if (import.meta.main) {
  // Keep the current folder out of Windows program lookup, including in hooks and children.
  if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';
  const argv = process.argv.slice(2);
  if (argv[0] === 'observe' && argv[1] === 'hook') process.exitCode = await hook(argv.slice(2));
  else {
    const { run } = await import('./cli.ts');
    const { processHost } = await import('./host.ts');
    process.exitCode = await run(argv, processHost());
  }
}
