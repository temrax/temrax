// Shared pieces of the page. Every value becomes a text node or an attribute, never markup.
const DATA = JSON.parse(document.getElementById('data').textContent);
/** The areas that exist, in the order of the navigation. Each file of an area adds its own. */
const AREAS = [];

function h(tag, attributes, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (value === undefined || value === null || value === false) continue;
    if (name.startsWith('on')) node.addEventListener(name.slice(2), value);
    else node.setAttribute(name, value === true ? '' : String(value));
  }
  node.append(...children.flat(Infinity).filter((child) => child !== null && child !== undefined));
  return node;
}

const code = (text) => h('code', null, text);
const muted = (...children) => h('p', { class: 'tx-muted' }, children);
/** `2026-12-22 14:06`, in UTC like every time on the page. */
const utc = (at) => new Date(at).toISOString().slice(0, 16).replace('T', ' ');

const nothing = () => [
  h('span', { class: 'tx-muted', 'aria-hidden': true }, '–'),
  h('span', { class: 'tx-sr' }, 'none recorded'),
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
function command(text) {
  const shown = code(text);
  const button = h('button', { class: 'tx-btn', type: 'button' }, 'Copy command');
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

/** When the page was made and whether its figures are fresh. */
function standing() {
  // The live status above the figures also covers a stopped service.
  if (document.documentElement?.dataset?.connection)
    return [muted(`Generated ${utc(DATA.generatedAt)} UTC`), setupDay(), undecidableShared()];
  const command = globalThis.location?.protocol === 'file:' ? 'temrax ui --file' : 'temrax ui';
  const { state, code: reason, lastCollection } = DATA.journal;
  const line = muted(`Generated ${utc(DATA.generatedAt)} UTC · run `, code(command), ' to refresh');
  if (state !== 'stored') return [line, setupDay(), undecidableShared()];
  if (reason === 'busy')
    return [
      line,
      note('Another collection is still running', [
        'After a delivery, Temrax collects in the background. ',
        lastCollection === null
          ? 'Nothing was stored before, so costs are missing here. '
          : `These figures are from ${utc(lastCollection)} UTC. `,
        'Run ',
        code(command),
        ' again in some minutes.',
      ]),
      undecidableShared(),
    ];
  return [
    line,
    note('Not refreshed', [
      'The collection stopped with ',
      code(reason),
      '. These figures show the journal as it was',
      lastCollection === null ? '.' : ` after the collection of ${utc(lastCollection)} UTC.`,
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
    `Temrax was set up on ${day(setup.setUpAt)}. Sessions last used before ${day(setup.since)} are not read.`,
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
