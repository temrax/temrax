// Local example data only. Exports reflect the current filter and order.
const get = id => document.getElementById(id);
const table = get("evidence");
const body = table.tBodies[0];
const rows = Array.from(body.rows);
const headers = Array.from(table.tHead.rows[0].cells);
const query = get("query"), filter = get("filter");
const value = cell => cell.dataset.value ?? cell.textContent.trim();
const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const sortArrow = '<path d="M8 14V2M3 7l5-5 5 5"/>';
const bothArrows = '<path d="M5 14V2L1.5 5.5M11 2v12l3.5-3.5"/>';

function sortRows(index, ascending) {
  const direction = ascending ? "ascending" : "descending";
  for (const th of headers) {
    th.removeAttribute("aria-sort");
    const icon = th.querySelector("svg");
    if (icon) icon.innerHTML = th.cellIndex === index ? sortArrow : bothArrows;
  }
  headers[index].setAttribute("aria-sort", direction);
  rows.sort((a,b) => {
    const left = value(a.cells[index]), right = value(b.cells[index]);
    if (!left || !right) return Number(!left) - Number(!right);
    const order = index === 3 ? Number(left) - Number(right) : collator.compare(left, right);
    return (ascending ? 1 : -1) * order || collator.compare(value(a.cells[0]), value(b.cells[0]));
  });
  body.append(...rows);
}
for (const th of headers) {
  th.querySelector("button")?.addEventListener("click", () => {
    sortRows(th.cellIndex, th.getAttribute("aria-sort") !== "ascending");
  });
}
function showRows() {
  const term = query.value.trim().toLowerCase();
  let count = 0;
  for (const row of rows) {
    const fields = Array.from(row.cells, value);
    row.hidden = !fields.join(" ").toLowerCase().includes(term) || (!!filter.value && filter.value !== fields[1]);
    if (!row.hidden) count++;
  }
  get("empty").hidden = count > 0;
  get("count").textContent = count + " of " + rows.length + " checks";
  get("csv").disabled = count === 0;
}
query.addEventListener("input", showRows);
filter.addEventListener("change", showRows);
get("reset").addEventListener("click", () => {
  query.value = filter.value = "";
  showRows();
  query.focus();
});
get("density").addEventListener("change", event => {
  table.classList.toggle("tx-dense", event.target.checked);
});
get("theme").addEventListener("click", () => {
  const root = document.documentElement;
  const dark = root.dataset.theme === "light";
  root.dataset.theme = dark ? "dark" : "light";
  get("theme").querySelector("span").textContent = dark ? "Light" : "Dark";
  get("theme").setAttribute("aria-label", "Switch to " + (dark ? "light" : "dark") + " theme");
});
get("csv").addEventListener("click", () => {
  const fields = [headers.map(cell => cell.textContent.trim()), ...rows.filter(row => !row.hidden).map(row => Array.from(row.cells, value))];
  const csv = fields.map(row => row.map(v => '"' + v.replaceAll('"', '""') + '"').join(",")).join("\r\n");
  const url = URL.createObjectURL(new Blob([csv], {type: "text/csv;charset=utf-8"}));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "temrax-example-checks.csv";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1500);
});
for (const button of document.querySelectorAll(".swatches button")) {
  const label = button.querySelector("code"), hex = label.textContent;
  let reset;
  button.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(hex);
      label.textContent = "Copied";
      get("copyStatus").textContent = "Copied " + hex;
      clearTimeout(reset);
      reset = setTimeout(() => { label.textContent = hex; }, 1300);
    } catch {
      const range = document.createRange();
      range.selectNodeContents(label);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      get("copyStatus").textContent = "Value selected. Use the copy shortcut.";
      button.querySelector("span").textContent = "Press Ctrl/Cmd + C";
      setTimeout(() => { button.querySelector("span").textContent = button.dataset.name; }, 1800);
    }
  });
}
sortRows(0, true);
showRows();
