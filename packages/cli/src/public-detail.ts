// A failure's detail as it may leave the process: the queue run's line, `queue-run.json` and report
// are public (the run's artifact and job summary), and the local gate's line is copied into pull
// request texts. A detail comes from Git's first error line, the supervisor's helper failure or an
// error's message, and any of these can name a path below the user's home, an identifier or a
// value of the environment. Each is replaced by a placeholder before the detail is written.

const MAX_LENGTH = 300;
/** Environment values shorter than this are too common to name anything (`1`, `true`, `C:`). */
const MIN_VALUE = 8;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/giu;
/** Tokens of the platform's command line tool, whatever variable held them. */
const PLATFORM_TOKEN = /\b(?:gh[opsur]|github_pat)_[A-Za-z0-9_]{16,}/gu;
/** A home folder on Windows, macOS or Linux, with the user's name in it. */
const HOME_FOLDER = /\b[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s'"`]+|\/(?:home|Users)\/[^/\s'"`]+/giu;

/**
 * `text` with every environment value of at least eight characters replaced by `<NAME>` (longest
 * first, in both slash forms), every UUID by `<id>`, every platform token by `<token>` and every
 * home folder left by `<home>`; then bounded to 300 characters without control characters.
 */
export function publicDetail(
  text: string,
  environment: Readonly<Record<string, string | undefined>>,
): string {
  let detail = text;
  const values = Object.entries(environment)
    .filter((entry): entry is [string, string] => typeof entry[1] === 'string')
    .filter(([, value]) => value.length >= MIN_VALUE)
    .sort(([, left], [, right]) => right.length - left.length);
  for (const [name, value] of values)
    for (const form of new Set([value, value.replaceAll('\\', '/')]))
      detail = detail.split(form).join(`<${name}>`);
  return detail
    .replace(UUID, '<id>')
    .replace(PLATFORM_TOKEN, '<token>')
    .replace(HOME_FOLDER, '<home>')
    .replace(/[\u0000-\u001f\u007f]/gu, ' ')
    .slice(0, MAX_LENGTH);
}

/** The records of unknown validity with each detail made public. */
export function publicViews<T extends { readonly detail: string }>(
  views: readonly T[],
  environment: Readonly<Record<string, string | undefined>>,
): T[] {
  return views.map((view) => ({ ...view, detail: publicDetail(view.detail, environment) }));
}
