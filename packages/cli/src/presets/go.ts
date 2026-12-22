import { posix } from 'node:path';
import type { PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'Go';
export const markers = ['go.mod', 'go.work'];

const environment = ['GOPATH', 'GOMODCACHE', 'GOCACHE', 'GOPRIVATE', 'XDG_CACHE_HOME', 'APPDATA'];

// ./... stops at the next go.mod. Only the nearest module owns a test.
function modulesOf(paths: readonly string[]) {
  const own = paths.filter(
    (path) => !/(?:^|\/)(?:vendor|testdata|node_modules|[._][^/]*)\//u.test(path),
  );
  const modules = new Map<string, boolean>();
  for (const file of own)
    if (posix.basename(file) === 'go.mod') modules.set(posix.dirname(file), false);
  for (const file of own) {
    if (!/^[^._].*_test\.go$/u.test(posix.basename(file))) continue;
    let folder = posix.dirname(file);
    while (folder !== '.' && !modules.has(folder)) folder = posix.dirname(folder);
    if (modules.has(folder)) modules.set(folder, true);
  }
  return modules;
}

export function commands(project: PresetProject): PresetAnswer {
  const commands: PresetCommand[] = [];
  const untested: string[] = [];
  for (const [folder, tested] of modulesOf(project.paths)) {
    if (!tested) {
      untested.push(folder);
      continue;
    }
    if (/[{}\\]/u.test(folder))
      return `Cannot use Go module folder "${folder}". Name the command with --test-command, --test-format go-json and --test-reports stdout.`;
    commands.push({
      name: 'go-' + (commands.length + 1),
      tool: 'go',
      args: [
        ...(folder === '.' ? [] : ['-C', folder]),
        'test',
        '-json',
        '-count=1',
        '-run=.',
        '-skip=',
        '-short=false',
        './...',
      ],
      format: 'go-json',
      reports: 'stdout',
    });
  }
  if (untested.length)
    return `No tracked Go tests in ${untested.map((folder) => '"' + folder + '"').join(', ')}. To select modules explicitly, name each command with --test-command, --test-format go-json and --test-reports stdout.`;
  return { commands, environment: commands.length ? environment : [] };
}
