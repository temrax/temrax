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

function show() {
  const { area, rest, query } = placeOf(location.hash);
  document.title = `${area.title} · Temrax`;
  showAreas(area);
  const drawn = (area.draw ? area.draw(rest, query) : drawArea(area, rest, query)).flat(Infinity);
  main.replaceChildren(...drawn.filter((node) => node !== null));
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
show();
toRow();
