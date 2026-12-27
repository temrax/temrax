import type { Obligation } from '@temrax/verify';
import { lstatSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
  clientAdvice,
  isEmptyReadOnlyDirectory,
  macAdvice,
  type ClientHost,
} from './mac-advice.ts';
import { checkoutOf } from './observe-root.ts';
import { CliRefusal } from './outcome.ts';

// The caller owns its checkout and with it every folder of this name (`checkout-owner.ts`). A single
// invocation owns the reports from listing through evidence, including retries. What one that was ended hard
// leaves here goes with the next verification.
export function verificationReports(
  host: ClientHost = { platform: process.platform, environment: process.env },
) {
  let folder: string | undefined;
  return {
    open(own: string) {
      if (folder) return folder;
      const parent = realpathSync.native(dirname(own));
      const checkout = checkoutOf(parent);
      if (checkout !== null) {
        if (host.platform === 'linux') {
          const advice = clientAdvice(host);
          if (advice) throw new CliRefusal('verify_refused', advice);
          if (isEmptyReadOnlyDirectory(join(checkout, '.git')))
            throw new CliRefusal('verify_refused', macAdvice(host, 'reports'));
        }
        throw new CliRefusal(
          'verify_refused',
          'Verification reports need private state outside the checkout.',
        );
      }
      return (folder = mkdtempSync(join(parent, `${basename(own)}-`)));
    },
    [Symbol.dispose]() {
      if (
        folder &&
        lstatSync(folder, { throwIfNoEntry: false })?.isDirectory() &&
        realpathSync.native(folder) === folder
      )
        rmSync(folder, { recursive: true, force: true, maxRetries: 3 });
    },
  };
}

// Bind only the installed reporters' exact destinations. Plans, step identities and
// evidence continue to use checkout-relative names, even for a workspace member.
export function reportArguments(
  root: string,
  { step, report }: Obligation,
): readonly string[] | null {
  const { cwd, args } = step.command;
  const prefix = cwd === '.' ? '' : cwd + '/';
  if (!report || !report.path.startsWith(prefix) || !step.outputs.includes(report.path))
    return null;
  const name = report.path.slice(prefix.length);
  if (step.runner === 'command')
    return step.outputs.length === 1 && args.length === 1 && args[0] === `--report=${name}`
      ? [`--report=${join(root, ...report.path.split('/'))}`]
      : null;
  if (!/^\.temrax\/reports\/[a-z][a-z0-9_-]{0,63}\.(?:xml|json)$/u.test(name)) return null;
  if (report.stdout) return step.runner === 'playwright' && step.outputs.length === 1 ? args : null;
  const targets = new Map<string, string>();
  switch (step.runner) {
    case 'node':
      targets.set('--test-reporter-destination', name);
      break;
    case 'pytest':
      targets.set('--junitxml', name);
      break;
    case 'vitest':
      targets.set('--outputFile.junit', name);
      targets.set('--outputFile.json', name.replace(/\.xml$/u, '.results.json'));
      break;
    default:
      return null;
  }
  if (!name.endsWith('.xml') || step.outputs.length !== targets.size) return null;
  const bound = [...args];
  for (const [flag, file] of targets) {
    if (!step.outputs.includes(prefix + file)) return null;
    const index = args.findIndex((arg) => arg.startsWith(flag + '='));
    if (
      index < 0 ||
      args[index] !== flag + '=' + file ||
      args.slice(index + 1).some((arg) => arg.startsWith(flag + '='))
    )
      return null;
    bound[index] = flag + '=' + join(root, prefix, file);
  }
  if (step.runner === 'pytest') {
    const cacheDir = join(root, ...report.path.replace(/\.xml$/u, '.cache').split('/'));
    bound.push('-o', `cache_dir=${cacheDir}`);
  }
  return bound;
}

/**
 * Bind per-step external state for a listing command so listing and execution share the same
 * private pytest cache outside the checkout.
 */
export function listingArguments(
  root: string,
  step: Obligation['step'],
  listing: { readonly args: readonly string[] },
): readonly string[] {
  if (step.runner !== 'pytest' || step.outputs.length !== 1) return listing.args;
  const reportPath = step.outputs[0]!;
  const prefix = step.command.cwd === '.' ? '' : step.command.cwd + '/';
  if (!reportPath.startsWith(prefix)) return listing.args;
  const name = reportPath.slice(prefix.length);
  if (!/^\.temrax\/reports\/[a-z][a-z0-9_-]{0,63}\.xml$/u.test(name)) return listing.args;
  const cacheDir = join(root, ...reportPath.replace(/\.xml$/u, '.cache').split('/'));
  return [...listing.args, '-o', `cache_dir=${cacheDir}`];
}
