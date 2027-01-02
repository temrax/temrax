import type { Files } from './test-command.ts';

export const node = (scripts: object, runner: string): Files => ({
  'web/package.json': JSON.stringify({
    name: 'web',
    scripts,
    devDependencies: { [runner]: '1.0.0' },
  }),
  'web/package-lock.json': '{"lockfileVersion":3}',
  'web/test/sum.test.js': "test('sum', () => {});\n",
});

export const folderExamples = [
  ['web', 'npx', node({ test: 'jest && echo done' }, 'jest')],
  ['web', 'npx', node({ test: 'node build.js | mocha' }, 'mocha')],
  ['svc', 'go', { 'svc/go.mod': 'module example.org/x\n', 'svc/x.go': 'package x\n' }],
  [
    'my app',
    'dotnet',
    { 'my app/A.csproj': '<Project Sdk="Microsoft.NET.Sdk" />\n', 'my app/A.cs': 'class A {}\n' },
  ],
] as [string, string, Files][];

export const goFiles = {
  'svc/go.mod': 'module example.org/x\n',
  'svc/x_test.go': 'package x\n\nimport "testing"\n\nfunc TestX(t *testing.T) {}\n',
  'svc/test/e2e/y_test.go': 'package e2e\n\nimport "testing"\n\nfunc TestY(t *testing.T) {}\n',
};

export const source = 'package demo\nimport "testing"\nfunc TestDemo(t *testing.T) {}\n';

export const modules = {
  'go.mod': 'module example.com/demo\n',
  'unit/main_test.go': source,
  'e2e/main_test.go': source,
  'more tools/go.mod': 'module example.com/tools\n',
  'more tools/main_test.go': source,
};
