// Canary values for the privacy cases. They are built at run time from visibly invented parts, so
// no source file holds a host path, a secret shape or an identifier of the session form.
const back = String.fromCharCode(92);
const drive = `${String.fromCharCode(67)}:`;
const at = String.fromCharCode(64);
const repeat = (unit: string, length: number) =>
  unit.repeat(Math.ceil(length / unit.length)).slice(0, length);
const mixed = (length: number) => repeat('Cn4ry7Tk9Q', length);
const hex = (digit: string, length: number) => digit.repeat(length);
const uuidOf = (a: string, b: string) =>
  [hex(a, 8), hex(b, 4), hex(a, 4), hex(b, 4), hex(a, 12)].join('-');

export const canaries = Object.freeze({
  winpath: [drive, 'Users', 'canary-person', 'private', 'plan.txt'].join(back),
  'winpath-fwd': [drive, 'Users', 'canary-person', 'private', 'plan.txt'].join('/'),
  'winpath-spaces': [drive, 'Users', 'Canary Person', 'My Notes', 'plan.txt'].join(back),
  posixhome: ['', 'home', 'canary-person', 'private', 'plan.txt'].join('/'),
  share: back + back + ['canary-host', 'share', 'plan.txt'].join(back),
  tilde: ['~', 'private', 'canary-plan.txt'].join('/'),
  fileurl: `file:///${drive}/Users/canary-person/plan.txt`,
  weburl: 'https://canary.example.invalid/docs/plan',
  uuid: uuidOf('a', 'b'),
  uuid2: uuidOf('c', 'd'),
  UUID: uuidOf('a', 'b').toUpperCase(),
  sk: `${'s'}k-${mixed(30)}`,
  ghp: `${'gh'}p_${mixed(30)}`,
  aws: `${'AK'}IA${repeat('CANARY7Q', 16)}`,
  pem: `${'-'.repeat(5)}BEGIN ${'PRIVATE'} KEY${'-'.repeat(5)}`,
  bearer: `${'Bea'}rer ${mixed(24)}`,
  urlcred: `https://canary-user:canary-pass${at}host.example.invalid/x`,
  urlquery: 'https://host.example.invalid/x?key=canary',
  jwt: `${'ey'}J${mixed(20)}.${'ey'}J${mixed(24)}.${mixed(30)}`,
  email: `canary.person${at}example.invalid`,
  longtoken: mixed(40),
  assign: `${'pass'}word=canary-value`,
});

/** Replaces `{{name}}` placeholders in every string of a JSON value. */
export function expand<T>(value: T): T {
  if (typeof value === 'string')
    return value.replace(/\{\{([A-Za-z0-9-]+)\}\}/gu, (whole, name: string) => {
      const canary = (canaries as Readonly<Record<string, string>>)[name];
      if (canary === undefined) throw new Error(`Unknown placeholder ${whole}`);
      return canary;
    }) as T;
  if (Array.isArray(value)) return value.map(expand) as T;
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item)])) as T;
  return value;
}
