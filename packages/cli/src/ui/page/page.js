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
const progress = h('p', { class: 'tx-muted', role: 'status' });
const pending = () => Number.isFinite(DATA.refreshing) && location.protocol === 'file:';
function updateTime() {
  const now = Date.now();
  const elapsed = now - DATA.refreshing;
  const running = pending() && elapsed >= 0 && elapsed < 15 * 60_000;
  if (firstCollection()) {
    progress.textContent = running
      ? 'First collection running…'
      : 'No complete observation yet. Run temrax ui to collect again.';
  } else {
    const at = DATA.journal.lastCollection ?? DATA.generatedAt;
    const minutes = Math.max(0, Math.floor((now - Date.parse(at)) / 60_000));
    const status = running
      ? 'Updating…'
      : pending()
        ? 'Update not confirmed. Showing the last complete observation.'
        : DATA.journal.state === 'stored'
          ? 'Not refreshed.'
          : 'Saved observation.';
    progress.textContent = `${status} Collected ${utc(at)} UTC · ${plural(minutes, 'minute')} ago`;
  }
  if (running) setTimeout(() => location.reload(), elapsed < 30_000 ? 2000 : 5000);
  else if (!firstCollection()) setTimeout(updateTime, 30_000);
}

function show() {
  if (firstCollection()) {
    main.replaceChildren(progress);
    return;
  }
  const { area, rest, query } = placeOf(location.hash);
  document.title = `${area.title} · Temrax`;
  showAreas(area);
  const drawn = drawArea(area, rest, query).flat(Infinity);
  main.replaceChildren(...(DATA.cost ? [progress] : []), ...drawn.filter((node) => node !== null));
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
if (firstCollection() || DATA.cost) updateTime();
show();
toRow();
