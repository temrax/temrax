export function withoutCurrentDirectoryExecutables(
  environment: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  if (process.platform !== 'win32') return environment;
  return {
    ...Object.fromEntries(
      Object.entries(environment).filter(
        ([name]) => name.toLowerCase() !== 'nodefaultcurrentdirectoryinexepath',
      ),
    ),
    NoDefaultCurrentDirectoryInExePath: '1',
  };
}
