// A failure's detail as it may leave the process: the queue run's line, `queue-run.json` and report
// are public (the run's artifact and job summary), and the local gate's line is copied into pull
// request texts. A detail comes from Git's first error line, the supervisor's helper failure or an
// error's message, and any of these can name a path below the user's home, an identifier or a
// value of the environment. Each is replaced by a placeholder before the detail is shortened, so
// nothing is cut in half before it is recognised.

const MAX_LENGTH = 300;
/** Environment values shorter than this are too common to name anything (`1`, `true`, `C:`). */
const MIN_VALUE = 8;
/** The shortest start of a value, cut off at the end of the text by a bound upstream, replaced. */
const MIN_PREFIX = 3;
/** Control and format characters of any plane: C0, DEL, C1, and bidirectional and zero-width marks. */
const CONTROL = /[\p{Cc}\p{Cf}]/gu;
/** A UUID, also inside a name such as `job_<UUID>`: no hexadecimal digit on either side. */
const UUID =
  /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?![0-9a-f])/giu;
/** The start of a UUID that a bound cut off at the end of the text. */
const UUID_START = /(?<![0-9a-f])[0-9a-f]{8}-[0-9a-f-]*$/iu;
/** Tokens of the platform's command line tool, whatever variable or name held them. */
const PLATFORM_TOKEN = /(?:gh[opsur]|github_pat)_[A-Za-z0-9_]*/gu;
/** A home folder on Windows, macOS or Linux, up to the next separator: a user's name may hold spaces. */
const HOME_FOLDER = /[A-Za-z]:[\\/]+Users[\\/]+[^\\/]+|\/(?:home|Users)\/[^/]+/giu;

/** Every environment value of at least eight characters, in both slash forms, longest first. */
function valueForms(
  environment: Readonly<Record<string, string | undefined>>,
): readonly [string, string][] {
  const forms: [string, string][] = [];
  for (const [name, value] of Object.entries(environment)) {
    if (typeof value !== 'string' || value.length < MIN_VALUE) continue;
    for (const form of new Set([value, value.replaceAll('\\', '/')])) forms.push([name, form]);
  }
  return forms.sort(([, left], [, right]) => right.length - left.length);
}

/**
 * `text` made public: control and format characters become spaces; every environment value of at
 * least eight characters becomes `<NAME>` (longest first, in both slash forms), and so does a start
 * of such a value of at least three characters that ends the text (where a bound upstream cut it);
 * every UUID, and a UUID's start that ends the text, becomes `<id>`; every platform token `<token>`;
 * every home folder `<home>`. Only then is the result shortened to 300 characters.
 */
export function publicDetail(
  text: string,
  environment: Readonly<Record<string, string | undefined>>,
): string {
  let detail = text.replace(CONTROL, ' ');
  const forms = valueForms(environment);
  for (const [name, form] of forms) detail = detail.split(form).join(`<${name}>`);
  cut: for (const [name, form] of forms)
    for (let length = form.length - 1; length >= MIN_PREFIX; length -= 1)
      if (detail.endsWith(form.slice(0, length))) {
        detail = `${detail.slice(0, -length)}<${name}>`;
        break cut;
      }
  return detail
    .replace(UUID, '<id>')
    .replace(UUID_START, '<id>')
    .replace(PLATFORM_TOKEN, '<token>')
    .replace(HOME_FOLDER, '<home>')
    .slice(0, MAX_LENGTH);
}

/** The records of unknown validity with each detail made public. */
export function publicViews<T extends { readonly detail: string }>(
  views: readonly T[],
  environment: Readonly<Record<string, string | undefined>>,
): T[] {
  return views.map((view) => ({ ...view, detail: publicDetail(view.detail, environment) }));
}
