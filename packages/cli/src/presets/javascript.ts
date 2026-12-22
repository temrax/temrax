// JavaScript and TypeScript beside another technology. A project with only Node keeps its own
// adapter.
import { commandWords } from '../commands/command-line.ts';
import type { PresetAnswer, PresetProject } from './types.ts';

export const title = 'JavaScript';
export const markers = ['package.json'];

const otherRunners = ['jest', 'mocha', 'ava', 'karma', 'jasmine', 'tap', '@playwright/test'];
const example =
  'Name its test command, for example --test-command "npx --no-install jest --reporters=jest-junit" --test-reports "junit.xml".';

export function commands({ read }: PresetProject): PresetAnswer {
  let manifest: Record<string, Record<string, unknown> | undefined>;
  try {
    manifest = JSON.parse(read('package.json') ?? '') ?? {};
  } catch {
    return `Its package.json is unreadable. ${example}`;
  }
  const used = { ...manifest['dependencies'], ...manifest['devDependencies'] };
  const command = (args: readonly string[], tool: string, file: string): PresetAnswer => ({
    commands: [{ name: 'javascript', tool, args, format: 'junit-xml', reports: [{ files: file }] }],
    environment: [],
  });
  const script = manifest['scripts']?.['test'];
  if (typeof script === 'string' && /^node\s/u.test(script)) {
    const [, ...args] = commandWords(script) ?? [];
    if (args.includes('--test') && !args.some((arg) => arg.startsWith('--test-reporter'))) {
      const file = '{reports}/node.xml';
      const reporter = ['--test-reporter=junit', `--test-reporter-destination=${file}`];
      return command([...reporter, ...args], 'node', file);
    }
  }
  if (Object.hasOwn(used, 'vitest')) {
    const file = '{reports}/vitest.xml';
    const args = ['--no-install', 'vitest', 'run', '--reporter=junit', `--outputFile=${file}`];
    return command(args, 'npx', file);
  }
  const runner = otherRunners.find((name) => Object.hasOwn(used, name));
  if (runner !== undefined) return `Temrax has no preset for ${runner} yet. ${example}`;
  // `npm init` writes a script that only says that there is no test.
  if (script === undefined || /no test specified/u.test(String(script)))
    return { commands: [], environment: [] };
  return `Temrax does not know the test script of its package.json. ${example}`;
}
