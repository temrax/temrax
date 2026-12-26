// Python beside another technology. A project with only Python keeps its own adapter.
import type { PresetAnswer, PresetProject } from './types.ts';

export const title = 'Python';
export const markers = ['pyproject.toml', 'pytest.ini', 'requirements.txt', 'setup.py'];

const testFile = /(?:^|\/)(?:test_[^/]*|[^/]*_test)\.py$/u;

export function commands({ paths }: PresetProject): PresetAnswer {
  if (!paths.some((path) => testFile.test(path)))
    return { commands: [], environment: [], keepAdapter: true };
  return {
    commands: [
      {
        name: 'python',
        tool: 'python',
        args: ['-B', '-m', 'pytest', '-p', 'no:cacheprovider', '--junitxml={reports}/pytest.xml'],
        format: 'junit-xml',
        reports: [{ files: '{reports}/pytest.xml' }],
      },
    ],
    environment: [],
    keepAdapter: true,
  };
}
