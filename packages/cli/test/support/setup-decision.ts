// Direct setup-decision helper calling `findProjects`, `notingNotRun` and `recognizedCommands`
// without creating a Git repository or running the full `temrax init` CLI.
import { lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import type { TestContext } from 'node:test';
import type { TestCommandConfig } from '@temrax/schema/config';
import { recognizedCommands } from '../../src/commands/setup.ts';
import { CliRefusal, EXIT } from '../../src/outcome.ts';
import {
  findProjects,
  notingNotRun,
  type FoundProject,
  type TestsNotRun,
} from '../../src/presets/index.ts';
import { writeFiles, type Files } from './test-command.ts';

function stackOf(root: string): 'node' | 'python' | 'mixed' | 'unknown' {
  const has = (file: string) => lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile();
  const node = has('package.json');
  const python = has('pyproject.toml') || has('pytest.ini') || has('requirements.txt');
  return node && python ? 'mixed' : python ? 'python' : node ? 'node' : 'unknown';
}

export function decideProject(t: TestContext, files: Files) {
  const folder = mkdtempSync(join(tmpdir(), 'temrax-setup-decision-'));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  writeFiles(folder, files);
  const paths = Object.keys(files).sort();
  const own = stackOf(folder);
  const adapter = own === 'node' || own === 'python' ? own : null;
  // Match `JSON.parse(lines.at(-1)!)` returned by `project(t, files).init()` so callers keep every assertion verbatim.
  let lastStack: {
    readonly adapter: 'command' | 'node' | 'python' | 'mixed' | 'unknown';
    readonly commands?: readonly TestCommandConfig[];
    readonly environment?: readonly string[];
  } = { adapter: own };
  return {
    stack: () => lastStack,
    async init(): Promise<{ exit: number; answer: any }> {
      const notRun: TestsNotRun[] = [];
      const realRoot = realpathSync.native(folder);
      const readMarker = (path: string): string | null => {
        try {
          const file = join(realRoot, ...path.split('/'));
          const stat = lstatSync(file);
          if (!stat.isFile() || stat.size > 256 * 1024) return null;
          const between = relative(realRoot, realpathSync.native(file));
          if (between.startsWith('..') || isAbsolute(between)) return null;
          return readFileSync(file, 'utf8');
        } catch {
          return null;
        }
      };
      const inferred = new Set<TestsNotRun>();
      const tracked: readonly FoundProject[] = notingNotRun(
        findProjects(paths, readMarker),
        notRun,
        inferred,
      );
      try {
        const result = recognizedCommands(folder, paths, adapter, tracked);
        const extraNotRun = result.notRun ?? [];
        const coveredByExtra = (item: TestsNotRun) =>
          extraNotRun.some(
            (extra) =>
              extra.technology === item.technology &&
              (extra.folder === '.' ||
                item.folder === extra.folder ||
                item.folder.startsWith(`${extra.folder}/`)),
          );
        const mergedNotRun = [
          ...notRun.filter((item) => !inferred.has(item) || !coveredByExtra(item)),
          ...extraNotRun,
        ];
        if (result.setup === null) {
          lastStack = { adapter: own };
          return {
            exit: EXIT.passed,
            answer: {
              stack: own,
              notCovered: result.notCovered,
              ...(mergedNotRun.length > 0 ? { notRun: mergedNotRun } : {}),
              notes: result.notes,
            },
          };
        }
        lastStack = {
          adapter: 'command',
          commands: result.setup.commands,
          ...(result.setup.environment.length > 0 ? { environment: result.setup.environment } : {}),
        };
        return {
          exit: EXIT.passed,
          answer: {
            stack: 'command',
            commands: result.setup.commands,
            // As `init` does: with a command setup, only the folders without tests are not covered.
            notCovered: result.setup.withoutTests ?? [],
            ...(mergedNotRun.length > 0 ? { notRun: mergedNotRun } : {}),
            notes: result.notes,
          },
        };
      } catch (error) {
        if (error instanceof CliRefusal) {
          return {
            exit: EXIT.refused,
            answer: {
              refusal: error.code,
              message: error.message,
            },
          };
        }
        throw error;
      }
    },
  };
}
