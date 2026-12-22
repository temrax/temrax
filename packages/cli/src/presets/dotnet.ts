import { noPreset } from './types.ts';

export const title = '.NET';
export const markers = ['*.sln', '*.slnx', '*.csproj', '*.fsproj', '*.vbproj'];
export const commands = noPreset(
  'dotnet test --logger junit --results-directory {reports}',
  '{reports}/*.xml',
);
