// Shared pieces of the page. Every value becomes a text node or an attribute, never markup.
const DATA = JSON.parse(
  document.getElementById('opening')?.textContent || document.getElementById('data').textContent,
);
/** The areas that exist, in the order of the navigation. Each file of an area adds its own. */
const AREAS = [];

function h(tag, attributes, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true && !name.startsWith('aria-') ? '' : String(value));
  }
  node.append(...children.flat(Infinity).filter((child) => child !== null && child !== undefined));
  return node;
}

const code = (text) => h('code', null, text);
const muted = (...children) => h('p', { class: 'tx-muted' }, children);
/** `2026-12-22 14:06`, in UTC like every time on the page. */
const utc = (at) => new Date(at).toISOString().slice(0, 16).replace('T', ' ');

const nothing = (label = 'none recorded') => [
  h('span', { class: 'tx-muted', 'aria-hidden': true }, '–'),
  h('span', { class: 'tx-sr' }, label),
];
const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const tag = (text) => h('span', { class: 'ui-tag' }, text);
const sub = (...children) => h('span', { class: 'ui-sub' }, children);
const unknown = () => h('span', { class: 'tx-muted' }, 'unknown');

/** A setup, the same at every place: the model as it is recorded and its effort beside it. */
function setup({ model, effort }) {
  return h(
    'span',
    { class: 'ui-setup' },
    h('span', { class: 'ui-model' }, model),
    ' ',
    effort === null
      ? h('span', { class: 'ui-no-effort' }, 'effort not recorded')
      : h('span', { class: 'ui-effort' }, effort),
  );
}

/** `2 h 10 min`. */
function lasted(seconds) {
  const minutes = Math.round(seconds / 60);
  if (minutes < 1) return '< 1 min';
  if (minutes < 60) return `${minutes} min`;
  if (minutes < 2880) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
  const hours = Math.round(minutes / 60);
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}

const COMPACT = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });
const tokenCount = ({ count, open }) => `${open ? '≥ ' : ''}${COMPACT.format(count)}`;

/** One command to copy. The page itself never runs or writes anything. */
function command(text, { label = 'Copy command' } = {}) {
  const shown = code(text);
  const button = h('button', { class: 'tx-btn', type: 'button' }, label);
  const answer = h('span', { class: 'tx-muted', role: 'status' });
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(text);
      answer.textContent = 'Copied';
    } catch {
      getSelection().selectAllChildren(shown);
      answer.textContent = 'Selected. Use the copy shortcut.';
    }
  });
  return h('div', { class: 'ui-command tx-row' }, h('pre', { tabindex: 0 }, shown), button, answer);
}

function note(title, ...children) {
  return h(
    'div',
    { class: 'tx-note tx-warn' },
    h('strong', null, title),
    children.map((child) => h('p', null, child)),
  );
}

/** The page's state, then what the main line names and this computer has no record of. */
const standing = () => [...pageState(), DATA.cost?.unrecorded ? muted(DATA.cost.unrecorded) : null];

/** When the page was made and whether its figures are fresh. */
function pageState() {
  if (document.documentElement?.dataset?.connection)
    return [muted('Generated ' + utc(DATA.generatedAt) + ' UTC'), setupDay(), undecidableShared()];
  const { state, code: reason, message, lastCollection } = DATA.journal;
  const at = DATA.collectedAt ?? lastCollection;
  const time = at ? `Figures from ${utc(at)} UTC.` : 'Collection time unknown.';
  const started = DATA.collectionStartedAt;
  const line = started
    ? [
        muted(
          `${time} A new collection started at ${utc(started)} UTC. Reload this page in a few minutes, or when the terminal says it is done.`,
        ),
        muted('If the command was stopped, run ', code('temrax ui'), ' again.'),
      ]
    : muted(
        DATA.cost ? `${time} ` : '',
        state === 'collected' || state === 'loading' ? 'Generated ' : 'Attempted ',
        `${utc(DATA.generatedAt)} UTC · run `,
        code('temrax ui'),
        ' to refresh',
      );
  if (state === 'collected' || state === 'loading') return [line, setupDay(), undecidableShared()];
  const title = reason === 'busy' ? 'Another collection is still running' : 'Not refreshed';
  const help =
    reason === 'busy'
      ? (at
          ? `These figures are from ${utc(at)} UTC. `
          : 'Nothing was stored before, so costs are missing here. ') +
        'Run temrax ui again in some minutes.'
      : message || 'Check the repository and run temrax ui again.';
  return [
    line,
    note(title, [
      reason === 'busy' ? '' : ['The collection stopped with ', code(reason), '. '],
      help,
    ]),
    undecidableShared(),
  ];
}

const day = (at) => utc(at).slice(0, 10);

/** What was before Temrax can belong to no change that it delivered. */
function setupDay() {
  const setup = DATA.cost?.setup ?? null;
  if (setup === null) return null;
  return muted(
    `Temrax was set up on ${day(setup.setUpAt)} UTC. Sessions last used before ${utc(setup.since)} UTC are not read.`,
  );
}

/** Responses of multi-project sessions that could not be assigned here; never added as money. */
function undecidableShared() {
  const count = DATA.cost?.undecidableSharedUsage ?? 0;
  if (count === 0) return null;
  return muted(
    `Not counted: ${plural(count, 'response')} from sessions used in other projects could not be assigned to this project.`,
  );
}
