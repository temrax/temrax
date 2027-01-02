// An advisory for the first checkout check. A file in a report says nothing about how
// many of its tests the tool selected. An absent file need not be an omitted test.
import { lstatSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { TestCommandConfig } from '@temrax/schema/config';
import { hasFixedSecret } from '@temrax/schema/json-text';
import { readXml } from './commands/formats/xml.ts';

function explicitFiles(repository: string, config: string, tracked: ReadonlySet<string>) {
  const path = join(repository, config);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > 256 * 1024) return [];
  const root = readXml(readFileSync(path));
  if (
    root.name !== 'phpunit' ||
    root.attributes.has('defaultTestSuite') ||
    root.children.some((child) => child.name === 'groups')
  )
    return [];

  const files = new Set<string>();
  for (const group of root.children) {
    if (group.name !== 'testsuites') continue;
    for (const suite of group.children) {
      if (suite.name !== 'testsuite') continue;
      if (suite.children.some((item) => item.name === 'exclude')) return [];
      for (const item of suite.children) {
        if (item.name !== 'file' || item.attributes.size || item.children.length) continue;
        const file = item.text.trim().replace(/^\.\//u, '');
        if (
          file.length <= 180 &&
          /^(?:[\w-]+\/)*[\w.-]+\.php$/u.test(file) &&
          tracked.has(file) &&
          !hasFixedSecret([file])
        )
          files.add(file);
      }
    }
  }
  return [...files];
}

export function phpUnitFiles(
  repository: string,
  command: TestCommandConfig,
  paths: readonly string[],
) {
  const args = command.args ?? [];
  const config = args[3];
  if (
    (command.cwd ?? '.') !== '.' ||
    command.tool !== 'php' ||
    command.format !== 'junit-xml' ||
    !args[0]?.endsWith('/phpunit') ||
    args[1] !== '--do-not-cache-result' ||
    args[2] !== '--configuration' ||
    !config ||
    !['phpunit.xml', 'phpunit.xml.dist', 'phpunit.dist.xml'].includes(config) ||
    args[4] !== '--log-junit' ||
    args.length !== 6 ||
    !paths.includes(config)
  )
    return;
  const tracked = new Set(paths);
  let expected: string[];
  try {
    expected = explicitFiles(repository, config, tracked);
  } catch {
    // A missing or unreadable configuration is for PHPUnit to diagnose.
    return;
  }
  if (!expected.length) return;

  const missing = new Set(expected);
  let complete = true;
  let seen = 0;
  return {
    record(file: string | undefined) {
      if (!complete) return;
      const path = file && relative(repository, resolve(repository, file)).split(sep).join('/');
      if (!path || !tracked.has(path)) {
        complete = false;
        return;
      }
      seen++;
      missing.delete(path);
    },
    notice(count: number) {
      if (!complete || seen !== count || !seen || !missing.size) return;
      const first = missing.values().next().value!;
      const rest = missing.size > 1 ? ' and ' + (missing.size - 1) + ' more' : '';
      return `The PHPUnit reports for this run do not mention ${first}${rest}.`;
    },
  };
}
