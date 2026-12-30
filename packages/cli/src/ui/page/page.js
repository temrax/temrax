// The frame: navigation, theme and which area is shown. The address holds the state, nothing else.
const main = document.getElementById('main');
const root = document.documentElement;

/** `#/area/part?name=value`: the area, the parts of its path and what it shows. */
function placeOf(hash) {
  const [path, query] = hash.split('?', 2);
  const [, id, ...rest] = path.split('/');
  const found = AREAS.find((item) => item.id === id);
  try {
    return {
      area: found ?? AREAS[0],
      rest: found ? rest.map(decodeURIComponent) : [],
      query: new URLSearchParams(query),
    };
  } catch {
    return { area: AREAS[0], rest: [], query: new URLSearchParams() };
  }
}

/** The navigation. Each area is linked as the reader left it. */
function showAreas(current) {
  document
    .getElementById('areas')
    .replaceChildren(
      ...AREAS.map((area) =>
        h(
          'a',
          { href: area.address, 'aria-current': area === current ? 'page' : null },
          area.title,
        ),
      ),
    );
}

// A file can reopen itself, but does not ask a server or store anything in the browser.
// A killed writer leaves the last complete figures here. Even then the reloads must end.
const firstCollection = () => DATA.journal.state === 'loading';
const compact = () => Number.isInteger(DATA.outcomeCount) && DATA.cost === null;
const progress = h('p', { class: 'tx-muted', role: 'status' });
const fromFile = location.protocol === 'file:';
const pending = () => Number.isFinite(DATA.refreshing);
function collectionAge(at, now) {
  if (!at || !Number.isFinite(Date.parse(at))) return 'Collection time unknown.';
  const minutes = Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
  return `Collected ${utc(at)} UTC · ${plural(minutes, 'minute')} ago`;
}

function updateTime() {
  const now = Date.now();
  const elapsed = now - DATA.refreshing;
  const running = pending() && elapsed >= 0 && elapsed < 15 * 60_000;
  if (firstCollection()) {
    progress.textContent = running
      ? 'First collection running…'
      : 'No complete observation yet. Run temrax ui to collect again.';
  } else {
    const at = DATA.collectedAt ?? DATA.journal.lastCollection;
    const status = running
      ? 'Updating…'
      : pending()
        ? 'Update not confirmed. Showing the last complete observation.'
        : DATA.journal.state === 'stored'
          ? 'Not refreshed.'
          : 'Saved observation.';
    progress.textContent = `${status} ${collectionAge(at, now)}`;
  }
  if (running) setTimeout(() => location.reload(), elapsed < 30_000 ? 2000 : 5000);
  else if (!firstCollection() && typeof setTimeout === 'function') {
    const at = Date.parse(DATA.collectedAt ?? DATA.journal.lastCollection);
    if (Number.isFinite(at)) setTimeout(updateTime, 60_000 - (Math.max(0, now - at) % 60_000));
  }
}

function show() {
  if (firstCollection()) {
    main.replaceChildren(...(fromFile ? [progress] : []));
    return;
  }
  if (compact() && !DATA.overview) {
    main.replaceChildren(
      ...(fromFile ? [progress] : []),
      h('strong', { class: 'ui-value' }, plural(DATA.outcomeCount, 'recorded outcome')),
    );
    return;
  }
  const { area, rest, query } = placeOf(location.hash);
  document.title = `${area.title} · Temrax`;
  showAreas(area);
  const drawn = (area.draw ? area.draw(rest, query) : drawArea(area, rest, query)).flat(Infinity);
  main.replaceChildren(
    ...(fromFile && (DATA.cost || compact()) ? [progress] : []),
    ...drawn.filter((node) => node !== null),
  );
}

/** Replaces the active generation in place and redraws the current area. */
function applyGeneration(nextData) {
  if (typeof nextData === 'object' && nextData !== null) {
    Object.assign(DATA, nextData);
    COST = DATA.cost;
    MATRIX = COST?.matrix ?? [];
    RESULTS.earlier[2] = COST?.proofsStarted ? 'Checks passed (before 1.6.0)' : 'Checks passed';
  }
  document.getElementById('project').textContent = DATA.project.name;
  show();
}

const theme = document.getElementById('theme');
function setTheme(name) {
  root.dataset.theme = name;
  const other = name === 'dark' ? 'light' : 'dark';
  theme.textContent = other === 'light' ? 'Light' : 'Dark';
  theme.setAttribute('aria-label', `Switch to ${other} theme`);
}
theme.addEventListener('click', () => setTheme(root.dataset.theme === 'dark' ? 'light' : 'dark'));
setTheme(root.dataset.theme);

document.getElementById('project').textContent = DATA.project.name;
/** Goes to the row that the address names. Without one there is nothing to go to. */
function toRow() {
  const row = main.querySelector('.ui-linked');
  row?.querySelector('button').focus({ preventScroll: true });
  row?.scrollIntoView();
  return row !== null;
}
addEventListener('hashchange', () => {
  show();
  if (toRow()) return;
  document.getElementById('title')?.focus({ preventScroll: true });
  scrollTo(0, 0);
});
if (fromFile && (firstCollection() || DATA.cost || compact())) updateTime();
show();
toRow();

// Keep the full file usable while a refresh runs, including when the writer was interrupted.
if (compact()) {
  addEventListener(
    'DOMContentLoaded',
    () => {
      const full = JSON.parse(document.getElementById('data').textContent);
      applyGeneration(full);
      toRow();
    },
    { once: true },
  );
}
