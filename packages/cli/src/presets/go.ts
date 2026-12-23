import { posix } from 'node:path';
import type { PresetAnswer, PresetCommand, PresetProject } from './types.ts';

export const title = 'Go';
export const markers = ['go.mod', 'go.work'];

const environment = ['GOPATH', 'GOMODCACHE', 'GOCACHE', 'GOPRIVATE', 'XDG_CACHE_HOME', 'APPDATA'];

// Go test functions executed by `go test -run=.`: Test* (except TestMain), Example*, Fuzz*.
// A following letter must not be lowercase a-z (matching cmd/go's isTest rule).
const runnableGoTest =
  /^[ \t]*func[ \t]+(?:Test(?!Main\b)(?:[^a-z(\s][^(\s]*)?|Example(?:[^a-z(\s][^(\s]*)?|Fuzz(?:[^a-z(\s][^(\s]*)?)[ \t]*\(/mu;

function stripGoCommentsAndStrings(source: string): string {
  let out = '';
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === '`') {
      i += 1;
      while (i < source.length && source[i] !== '`') {
        if (source[i] === '\n') out += '\n';
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < source.length && source[i] !== quote && source[i] !== '\n') {
        if (source[i] === '\\') i += 2;
        else i += 1;
      }
      if (source[i] === quote) i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const hasRunnableGoTest = (source: string) =>
  runnableGoTest.test(stripGoCommentsAndStrings(source));

// ./... stops at the next go.mod. Only the nearest module owns a test.
function modulesOf({ paths, read }: PresetProject) {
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
    if (!modules.has(folder) || modules.get(folder)) continue;
    const source = read(file);
    if (source === null || hasRunnableGoTest(source)) modules.set(folder, true);
  }
  return modules;
}

export function commands(project: PresetProject): PresetAnswer {
  const commands: PresetCommand[] = [];
  const untested: string[] = [];
  for (const [folder, tested] of modulesOf(project)) {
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
  return {
    commands,
    environment: commands.length ? environment : [],
    ...(untested.length ? { withoutTests: untested } : {}),
  };
}
