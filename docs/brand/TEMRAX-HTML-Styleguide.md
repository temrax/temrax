# TEMRAX · HTML style guide

**Worker edition 1.0** · 22 December 2026 · Based on TEMRAX Brand Production Package v1.0.0

Use this guide for HTML reports, data tables, tools and application views. Sections 1–5 contain the design decisions. Sections 6–8 supply a working page, CSS and vector masters. The Markdown file works on its own with system font fallbacks. The optional UI kit adds local fonts and an interactive example.

## 1. Worker brief

> Apply the TEMRAX HTML style guide to the requested views. Preserve functionality, data, decisions, identifiers and the host's navigation. Use the supplied SVG artwork and CSS tokens. Share one set of styles across views. Lead with the user's task, show the evidence supporting each result and make the next action clear. Use the table rules in §4. Run the relevant checks in §5 and report any departures, including font substitutions. Treat the example data as fictional. Do not introduce a backend, new actions or status values just to match the sample.

**How to start**

1. Look for the existing theme, shared components and brand files. Reuse matching assets. Paths in this guide are relative to the example page, independent of repository layout.
2. For a new standalone page, start with `index.html` in §6. Use the two stylesheets in §7 and the artwork in §8. The extraction command below writes them into a new folder. Use the same CSS in each new surface.
3. For an existing app, map the roles in §3 to its theme and give the themed root the class `tx`. Scope the global declarations of `brand.css` to that root if other themes share the page. Put `data-theme` on the same element. Keep host behaviour and component semantics.
4. For a single offline HTML file, inline both CSS blocks in order. Convert each SVG file to a base64 `data:image/svg+xml` URL and use it as the corresponding image source. Embed licensed local fonts only when needed. Keep the font notices. Use local files when the host disallows data URLs.

**Optional extraction** · Run with Node.js from the directory containing this Markdown file. Save this block as `extract.mjs`, then run `node extract.mjs`. It reads only the eight named blocks and refuses to overwrite an existing directory. Add `--single` to also build a self-contained `standalone.html` with embedded artwork and system font fallbacks. A worker can also copy the blocks directly.

```js
import { readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const doc = readFileSync("TEMRAX-HTML-Styleguide.md", "utf8").replace(/\r\n/g, "\n");
const files = ["index.html", "brand.css", "temrax-ui.css", "icons/favicon.svg",
  ...["horizontal", "signet"].flatMap(shape => ["dark", "light"].map(
    bg => "logos/svg/temrax-" + shape + "-" + bg + ".svg"))];
const parts = new Map([...doc.matchAll(
  /^<!-- file: ([\w./-]+) -->\n\x60{3}(?:html|css|svg)\n([\s\S]*?)\n\x60{3}$/gm
)].map(([, name, body]) => [name, body]));
for (const name of files) if (!parts.get(name)) throw Error("Missing " + name);
mkdirSync("temrax-example");
for (const name of files) {
  const path = join("temrax-example", name);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, parts.get(name) + (name.endsWith(".svg") ? "" : "\n"), { flag: "wx" });
}
if (process.argv.includes("--single")) {
  let html = parts.get("index.html");
  for (const name of files.filter(n => n.endsWith(".css"))) {
    html = html.replace('<link rel="stylesheet" href="' + name + '">',
      () => "<style>\n" + parts.get(name) + "\n</style>");
  }
  for (const name of files.filter(n => n.endsWith(".svg"))) {
    const uri = "data:image/svg+xml;base64," + Buffer.from(parts.get(name)).toString("base64");
    html = html.replaceAll('"' + name + '"', '"' + uri + '"');
  }
  writeFileSync("temrax-example/standalone.html", html, { flag: "wx" });
}
```

Open `temrax-example/index.html`. For exact offline typography, the optional kit includes `fonts.css`, the `fonts/` folder and the font notices. Load `fonts.css` before `brand.css`. The font binaries are separate from the brand package and this Markdown file.

## 2. Identity and logo

Keep the interface flat and precise. A single orange T, the custom wordmark, a clear page title and aligned data should identify the product at a glance. Use orange for emphasis. Leave enough neutral space around evidence for users to compare rows.

| Context | Treatment |
| --- | --- |
| Running text · branding · command | Temrax · TEMRAX · `temrax` |
| Application header | Horizontal mark without a tagline. Place it at the leading edge, once per page. Use a plain background. |
| Formal brand signature | “Engineered to deliver.” Use the supplied tagline artwork on a cover or introduction with sufficient room. |
| Product narrative | “Agents build. Evidence decides.” Reserve this for explanatory or launch content. Omit slogans in task views. |
| UI language | English, sentence case. Use exact CLI identifiers. Name the event and next action. Follow the requested locale for localised views. |

The suffix describes the **background**. Use `-dark.svg` on Carbon and `-light.svg` on white. Both versions keep the orange T. The chevron and outlined lettering change together. Use the original paths without retyping, redrawing, recolouring, rotating, cropping, shadowing or stretching them. Never substitute a social banner, font, emoji or screenshot.

| Master under `logos/svg/temrax-…` | Minimum visible art | Minimum CSS image width¹ | Recommended use |
| --- | ---: | ---: | --- |
| `horizontal-{dark,light}.svg` | 160 px | 178 px | 192 px in the header |
| `horizontal-tagline-{dark,light}.svg` | 280 px | 311 px | 360 px or wider on an introduction |
| `stacked-{dark,light}.svg` | 120 px | 143 px | Portrait cover |
| `stacked-tagline-{dark,light}.svg` | 220 px | 261 px | Portrait introduction |
| `philosophy-{dark,light}.svg` | 320 px | 359 px | Campaign graphic with the brand identified elsewhere |
| `signet-{dark,light}.svg` | 32 px | 43 px | 48 px compact rail, with an accessible name |
| `icons/favicon.svg` | 16 px tile | 16 px | Browser tab |

¹ Width includes the master artwork's transparent exclusion zone. For example, the horizontal image has a 1212 × 354 viewBox and 1092 units of visible width. At 192 CSS px, approximately 173 px of artwork remain. Keep the built-in 60 units on each side, or 48 for the signet. Set height to auto. Never overlay text or borders on the padding.

Show only one matching image at a time. Give it `alt="Temrax"`, or name the link “Temrax home” and use empty alt text inside. Reflow header controls before switching to a signet. Drop the tagline first. Use a signet alone when the product is already identified. For tighter slots, rearrange the header. Reserve favicon tiles for icon contexts.

The two horizontal masters, two signets and favicon are embedded in §8. Other variants are in the brand package. If a requested variant is unavailable, use the supplied horizontal mark wherever it fits and report the missing variant.

## 3. Colours, type and layout

### Brand colours

Use the semantic properties in components. The canonical palette, font stacks and aliases in `brand.css` come from `tokens/brand.css` and `tokens/brand.tokens.json` in v1.0.0.

| Role | CSS property | Dark | Light |
| --- | --- | --- | --- |
| Canvas | `--temrax-bg` | Carbon `#0D1014` | White `#FFFFFF` |
| Primary text | `--temrax-fg` | White `#FFFFFF` | Carbon `#0D1014` |
| Supporting text | `--temrax-muted` | Titanium `#BFC2C7` | Graphite `#565C65` |
| Links, focus and accent text | `--temrax-accent-text` | Orange `#FF5900` | Deep orange `#B53F00` |
| Decorative dividers | `--temrax-border` | `#30363D` | `#E4E7EB` |
| Signature colour | `--temrax-orange` | `#FF5900` | `#FF5900` |

Use **Carbon text on orange** for the primary button in both themes (6.07∶1). White on orange yields only 3.14∶1. For normal orange text on white, use `#B53F00` (5.71∶1). Reserve the pale dividers for structure. Use `--tx-line` when the boundary is needed to identify a control.

### HTML extensions

These UI defaults extend the brand palette. Adjust them in the shared UI stylesheet when a view requires a new state. Keep the versioned identity tokens unchanged.

| CSS property | Dark | Light | Purpose |
| --- | --- | --- | --- |
| `--tx-soft` | `#161B21` | `#F5F6F8` | Table head and code block |
| `--tx-hover` | `#20262E` | `#EDF0F3` | Row under pointer or focus |
| `--tx-selected` | `#302018` | `#FFF1E9` | Selected row |
| `--tx-line` | `#78828E` | `#737B85` | Control boundary |
| `--tx-ok` | `#77DAB0` | `#116341` | Passed or approved |
| `--tx-warn` | `#FFD17A` | `#815000` | Stale or needs attention |
| `--tx-error` | `#FF9A9F` | `#A91E33` | Failure or invalid input |

- **Theme.** The reference opens in dark mode. Use `data-theme="dark"` or `"light"` on the `.tx` root to force a theme. Omit the attribute to follow the system. Respect an existing user choice. Use the matching logo even when the selected theme differs from the operating system.
- **Surfaces.** Use `--tx-soft` for table heads and code, `--tx-hover` for pointer and focus feedback, and `--tx-selected` for selection. Keep the main background flat. Avoid gradients, glows, glass, oversized hero panels, repeated cards and decorative shadows.
- **Results.** Reserve `--tx-ok`, `--tx-warn` and `--tx-error` for outcomes and validation. Each has a light and dark value in §7. Use a symbol and a readable label together. Keep pending, missing and unknown neutral. Never promote missing evidence to a pass or infer approval from a colour.
- **Structure.** Use a header, one main heading, concise context, then the evidence or task. Use a single orange primary action per task group when there is a clear next step. A read-only report needs no artificial action. Use one outline around a related group.
- **Dimensions.** Work on a 4 px grid. Use gaps of 8, 12, 16, 24, 32 or 40 px. Use 6 px control corners, 8 px panel corners and 1 px rules. Centre the default 1152 px content area with 16–48 px side gutters. Widen data views when useful. Limit narrative text to about 68 characters per line.

### Typography

| Role | Family | Size / line height | Weight |
| --- | --- | --- | ---: |
| Page title | Inter | 30–40 px / 1.15 | 700 |
| Section title | Inter | 22 px / 1.3 | 600 |
| Body · subsection | Inter | 16 px / 1.5 · 16 px / 1.4 | 400 · 600 |
| Table data · row title | Inter | 14 px / 1.45 | 400 · 600 |
| Controls · actions | Inter | 14 px / 1.4 | 500 · 600 |
| Column head · short category | Inter | 12 px / 1.4–1.5, tracked uppercase | 600 |
| IDs, CLI, paths, durations and numeric columns | JetBrains Mono | 14 px / 1.5, tabular figures | 400 |

Sizes assume a 16 px browser default. Use rem units and allow zoom. The outlined logo is independent of these fonts. Prefer locally served [Inter](https://rsms.me/inter/) and [JetBrains Mono](https://www.jetbrains.com/lp/mono/). Keep the fallback stacks in §7 and retain the licence files with distributed fonts. Avoid runtime CDN dependencies in reports.

## 4. Component behaviour

### Evidence tables

A reader should be able to scan the result column, locate the affected item, then establish why the decision was made.

| Part | Worker rule |
| --- | --- |
| Structure | Use a named section, optional toolbar, focusable scroll region and native table. Add a meaningful caption, `scope="col"` headers and `scope="row"` for the identifying cell. Keep reading order meaningful. |
| Columns | Lead with the identifying item and outcome. Follow with evidence or reason. Put comparable values and timestamps together. Keep row actions at the trailing edge. Omit empty action columns. |
| Header | Use the soft surface and sticky column headings in the local scroll region. Use clear units, such as “Duration (s)” and “Recorded (UTC)”. Wrap case-sensitive units and identifiers in `.tx-case`. |
| Rows | Left-align text. Give row names more weight. Use fine horizontal separators, no vertical grid and no permanent striping. Default padding is 12 × 16 px. Use `.tx-dense` on the table for 8 × 16 px where scan density matters. Allow wrapped rows to grow. |
| Numbers | Right-align both header and cells with `.tx-num`. Use stable precision and tabular numerals. Sort values using their actual types. Distinguish zero from missing, pending and inapplicable. Supply an accessible explanation for a dash. |
| Status | Use text with a distinct symbol. Keep raw reason codes available in `code`. A successful test run can be stale for the current change. Show the reason and next valid action. Do not conflate test results with merge eligibility. |
| Long content | Wrap paths, hashes and explanations in `.tx-long`. Keep the complete value accessible and copyable. A shortened display needs an accessible way to reveal the full value. Tooltips alone are insufficient. |
| Sorting | Put a real button in each sortable header. Set `aria-sort` on the active header only. Change its arrow and accessible direction together. Preserve focus, search and selection. Leave static headers plain. |
| Filtering | Label controls. Show the visible count against the total in a polite live region. Keep the current filter visible and provide a way to reset it. Scope exports clearly to all or visible rows. |
| Selection | Use a labelled checkbox per item. Set `data-selected="true"` on its row while checked. The tint and orange edge supplement the checkbox. Keep keyboard focus visible independently. No pointer cursor on inert rows. |
| Responsive | At narrow widths, wrap the toolbar first. Let the table region scroll horizontally. Preserve the table, headings and relevant data. Keep horizontal scrolling inside the table or code region. |
| Print | Use light artwork and ink, remove controls and scroll caps, repeat headers, preserve labels and reasons. Check actual output for clipped columns. Split unusually wide tables deliberately. |

### Inputs, actions and states

Use native buttons for actions, links for navigation and visible labels for form fields. Keep control height at least 40 px and primary touch controls at least 44 px. Pair field errors with `aria-invalid="true"` and `aria-describedby`. Never use placeholder text as the only label. Underline inline links. Keep decorative icons out of the accessibility tree.

| Situation | Show | Behaviour |
| --- | --- | --- |
| Loading | “Loading checks…” | Mark the region busy. Announce completion and keep existing rows visible during refresh. |
| Empty source | “No checks recorded.” | Explain the next available step if one exists. |
| Filtered empty | “No checks match these filters.” | Keep the column headers and filters. Offer “Clear filters”. |
| Failed request | “Could not load checks.” | Preserve the query. Offer retry only when wired to a real action. |
| Stale result | “Base branch changed after verification.” | Show the reason code and explain how to refresh the evidence. |
| Disabled action | Short explanation near the control | Use a native disabled state and keep the explanation reachable. |

Use native `button` elements with `.tx-btn.tx-primary` for the next action and `.tx-btn` for secondary actions. Keep destructive actions explicit. In a toolbar, keep filters with the content they narrow. For navigation, label the current page with `aria-current="page"` and a visible underline. For CLI output, put `code` inside a focusable `pre` and preserve line breaks.

Use existing product labels. The examples below show presentation patterns only.

```html
<label class="tx-field" for="branch">Base branch
  <input class="tx-input" id="branch" aria-invalid="true" aria-describedby="branch-error">
</label>
<p class="tx-error" id="branch-error">Enter a branch name.</p>
<div class="tx-note tx-warn">
  <strong>Evidence is stale</strong>
  <p>Verify the updated change before merging.</p>
</div>
```

## 5. Acceptance checks

- [ ] Compare against the original artwork. One matching logo is visible at a time, with clear space and correct minimum width. Verify explicit dark, explicit light and the host's supported system mode.
- [ ] At 320, 768 and 1440 CSS px and 200% zoom, all content remains reachable. Only intended regions scroll sideways. Try a long path, an unbroken identifier, a large number, a missing value and zero.
- [ ] Check the fonts actually rendered, including a run with unavailable fonts. A portable report should open offline without requests for remote assets.
- [ ] Tab through controls and the table region. Confirm visible focus, sensible order, keyboard sorting and accurate accessible names. Confirm header and cell associations. Preserve a text explanation of each state.
- [ ] Check ordinary text at 4.5∶1 or better, essential control boundaries and focus at 3∶1 or better against adjacent surfaces. Check hover, selected and error states in both themes.
- [ ] For implemented interactions, check counts and sorting after filtering, reset from no matches and verify exports. For reports, inspect print output. Preserve the underlying data and decision logic.

## 6. Reference page

This is the smallest complete example. Replace the illustrative report with actual content. The repository can use its own component boundaries. The following filenames match the extraction block in §1.

### `index.html`

<!-- file: index.html -->
```html
<!doctype html>
<html lang="en" class="tx" data-theme="dark">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Merge evidence · Temrax</title>
  <link rel="icon" href="icons/favicon.svg" type="image/svg+xml">
  <link rel="stylesheet" href="brand.css">
  <link rel="stylesheet" href="temrax-ui.css">
</head>
<body>
  <header class="tx-bar">
    <div class="tx-wrap tx-row tx-between">
      <img class="tx-logo tx-dark-art" src="logos/svg/temrax-horizontal-dark.svg"
           width="1212" height="354" alt="Temrax">
      <img class="tx-logo tx-light-art" src="logos/svg/temrax-horizontal-light.svg"
           width="1212" height="354" alt="Temrax">
      <span class="tx-muted tx-mono">Example · PR #184</span>
    </div>
  </header>
  <main class="tx-wrap tx-stack">
    <div class="tx-intro">
      <p class="tx-kicker">Sample report</p>
      <h1>Merge evidence</h1>
      <p class="tx-muted">The base branch changed after the tests ran. Verify the updated change before merging.</p>
    </div>
    <section class="tx-panel" aria-labelledby="checks">
      <h2 class="tx-pad" id="checks">Checks</h2>
      <div class="tx-scroll" role="region" aria-labelledby="checks" tabindex="0">
        <table class="tx-table">
          <caption class="tx-sr">Evidence for pull request 184</caption>
          <thead>
            <tr>
              <th scope="col">Check</th><th scope="col">Result</th>
              <th scope="col">Evidence</th><th scope="col" class="tx-num">Duration <span class="tx-case">(s)</span></th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <th scope="row">Unit tests</th>
              <td><span class="tx-state tx-warn"><span aria-hidden="true">△</span>Stale</span></td>
              <td class="tx-long">Base branch changed · <code>verify_stale</code></td>
              <td class="tx-num">86.4</td>
            </tr>
            <tr>
              <th scope="row">Code review</th>
              <td><span class="tx-state tx-ok"><span aria-hidden="true">✓</span>Approved</span></td>
              <td class="tx-long">Both required reviewers approved the change.</td>
              <td class="tx-num"><span aria-hidden="true">—</span><span class="tx-sr">Not applicable</span></td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </main>
</body>
</html>
```

## 7. Shared CSS

### 7.1 Brand tokens

Use the existing package stylesheet if it matches. The following is the v1.0.0 source. Keep brand changes in the versioned source.

#### `brand.css`

<!-- file: brand.css -->
```css
/* TEMRAX brand tokens v1.0.0 */
:root {
  --temrax-orange: #FF5900;
  --temrax-carbon: #0D1014;
  --temrax-white: #FFFFFF;
  --temrax-titanium: #BFC2C7;
  --temrax-text-secondary-light: #565C65;
  --temrax-orange-text-light: #B53F00;
  --temrax-border-light: #E4E7EB;
  --temrax-border-dark: #30363D;
  --temrax-font-sans: Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --temrax-font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Consolas, monospace;
  --temrax-font-weight-regular: 400;
  --temrax-font-weight-medium: 500;
  --temrax-font-weight-semibold: 600;
  --temrax-font-weight-bold: 700;
  --temrax-bg: var(--temrax-white);
  --temrax-fg: var(--temrax-carbon);
  --temrax-muted: var(--temrax-text-secondary-light);
  --temrax-accent-text: var(--temrax-orange-text-light);
  --temrax-border: var(--temrax-border-light);
}
@media (prefers-color-scheme: dark) {
  :root { --temrax-bg: var(--temrax-carbon); --temrax-fg: var(--temrax-white); --temrax-muted: var(--temrax-titanium); --temrax-accent-text: var(--temrax-orange); --temrax-border: var(--temrax-border-dark); }
}
[data-theme="light"] { --temrax-bg: var(--temrax-white); --temrax-fg: var(--temrax-carbon); --temrax-muted: var(--temrax-text-secondary-light); --temrax-accent-text: var(--temrax-orange-text-light); --temrax-border: var(--temrax-border-light); }
[data-theme="dark"] { --temrax-bg: var(--temrax-carbon); --temrax-fg: var(--temrax-white); --temrax-muted: var(--temrax-titanium); --temrax-accent-text: var(--temrax-orange); --temrax-border: var(--temrax-border-dark); }
```

### 7.2 HTML component styles

Load these rules after the tokens. The reference uses modern CSS including `light-dark()`. For older embedded renderers, resolve the light and dark values into explicit theme selectors at build time. Keep the same aliases, focus treatment and artwork switch.

#### `temrax-ui.css`

<!-- file: temrax-ui.css -->
```css
/* TEMRAX HTML 1.0 · load after brand.css. Put .tx on the themed root. */
.tx {
  color-scheme: light dark;
  --tx-soft: light-dark(#F5F6F8, #161B21);
  --tx-hover: light-dark(#EDF0F3, #20262E);
  --tx-selected: light-dark(#FFF1E9, #302018);
  --tx-line: light-dark(#737B85, #78828E);
  --tx-ok: light-dark(#116341, #77DAB0);
  --tx-warn: light-dark(#815000, #FFD17A);
  --tx-error: light-dark(#A91E33, #FF9A9F);
  --tx-gap: clamp(1rem, 4vw, 3rem);
  --tx-radius: 6px;
  background: var(--temrax-bg);
  color: var(--temrax-fg);
  font: 400 1rem/1.5 var(--temrax-font-sans);
  overflow-wrap: anywhere;
}
.tx[data-theme="dark"] { color-scheme: dark }
.tx[data-theme="light"] { color-scheme: light }
html.tx body { margin: 0 }
.tx, .tx *, .tx *::before, .tx *::after { box-sizing: border-box }
.tx :where(h1,h2,h3,p,pre) { margin: 0 }
.tx :where(h1,h2,h3) { text-wrap: balance; letter-spacing: -.025em }
.tx h1 { font: 700 clamp(1.875rem, 4vw, 2.5rem)/1.15 var(--temrax-font-sans) }
.tx h2 { font: 600 1.375rem/1.3 var(--temrax-font-sans) }
.tx h3 { font: 600 1rem/1.4 var(--temrax-font-sans) }
.tx :where(code,kbd,samp,pre,.tx-mono,.tx-num) {
  font: 400 .875rem/1.5 var(--temrax-font-mono);
  font-variant-numeric: tabular-nums;
}
.tx :where(pre) {
  max-width: 100%; padding: 1rem; border-radius: var(--tx-radius);
  background: var(--tx-soft); overflow: auto; white-space: pre;
}
.tx .tx-case { text-transform: none; letter-spacing: normal }
.tx .tx-muted { color: var(--temrax-muted) }
.tx .tx-kicker {
  display: flex; align-items: center; gap: .625rem;
  text-transform: uppercase; letter-spacing: .1em;
  font: 600 .75rem/1.5 var(--temrax-font-sans); color: var(--temrax-muted);
}
.tx .tx-kicker::before { content: ""; width: 1.5rem; height: 3px; background: var(--temrax-orange) }
.tx a { color: var(--temrax-accent-text); text-underline-offset: .2em }
.tx a:hover { text-decoration-thickness: 2px }
.tx :focus-visible { outline: 2px solid var(--temrax-accent-text); outline-offset: 3px }
.tx [hidden] { display: none !important }
.tx .tx-sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%) }
.tx .tx-wrap { width: min(100% - 2 * var(--tx-gap), 72rem); margin-inline: auto }
.tx .tx-bar { border-bottom: 1px solid var(--temrax-border) }
.tx .tx-bar > .tx-row { min-height: 4.75rem; padding-block: .5rem }
.tx .tx-row { display: flex; align-items: center; gap: .75rem; flex-wrap: wrap }
.tx .tx-between { justify-content: space-between }
.tx .tx-stack { display: grid; grid-template-columns: minmax(0, 1fr); gap: 1.5rem; padding-block: 2.5rem }
.tx .tx-intro { display: grid; gap: .625rem; max-width: 68ch }
.tx .tx-logo { display: block; flex: none; width: 192px; height: auto }
.tx .tx-dark-art { display: none }
@media (prefers-color-scheme: dark) {
  .tx .tx-dark-art { display: block }
  .tx .tx-light-art { display: none }
}
.tx[data-theme="dark"] .tx-dark-art, .tx[data-theme="light"] .tx-light-art { display: block }
.tx[data-theme="dark"] .tx-light-art, .tx[data-theme="light"] .tx-dark-art { display: none }

.tx :is(.tx-btn,.tx-input) {
  display: inline-flex; align-items: center; gap: .5rem; min-height: 2.5rem;
  max-width: 100%; min-width: 0; padding: .5rem .875rem; border-radius: var(--tx-radius);
  font: 500 .875rem/1.4 var(--temrax-font-sans); border: 1px solid var(--tx-line);
  background: var(--temrax-bg); color: var(--temrax-fg);
}
.tx .tx-btn { font-weight: 600; cursor: pointer; justify-content: center; text-decoration: none }
.tx .tx-btn:hover:not(:disabled) { background: var(--tx-hover) }
.tx .tx-btn.tx-primary { background: var(--temrax-orange); color: var(--temrax-carbon); border-color: transparent }
.tx .tx-btn.tx-primary:hover:not(:disabled) { background: #FF7226; border-color: var(--temrax-carbon) }
.tx .tx-btn:active:not(:disabled) { box-shadow: inset 0 0 0 1px currentColor }
.tx .tx-btn:disabled, .tx .tx-input:disabled {
  background: var(--tx-soft); color: var(--temrax-muted); border: 1px dashed var(--tx-line); cursor: not-allowed;
}
.tx .tx-input::placeholder { color: var(--temrax-muted); opacity: 1 }
.tx .tx-input[aria-invalid="true"] { border-color: var(--tx-error) }
.tx .tx-field { display: grid; gap: .375rem; font-size: .875rem; font-weight: 500 }
.tx .tx-panel { border: 1px solid var(--temrax-border); border-radius: 8px; min-width: 0 }
.tx .tx-pad { padding: 1rem 1.25rem }
.tx .tx-state { display: inline-flex; align-items: center; gap: .4rem; font-weight: 500; white-space: nowrap }
.tx .tx-state > span { font: 600 1rem/1 var(--temrax-font-sans); width: 1.125rem; text-align: center }
.tx .tx-ok { color: var(--tx-ok) }
.tx .tx-warn { color: var(--tx-warn) }
.tx .tx-error { color: var(--tx-error) }
.tx .tx-note { padding: 1rem; background: var(--tx-soft); border-inline-start: 3px solid currentColor }
.tx .tx-note p { color: var(--temrax-fg) }

.tx .tx-scroll { overflow: auto; max-height: 65vh; scroll-padding-top: 3.5rem; border-radius: inherit }
.tx .tx-table { width: 100%; border-spacing: 0; font-size: .875rem; line-height: 1.45; text-align: left }
.tx .tx-table :is(th,td) { padding: .75rem 1rem; vertical-align: middle; border-bottom: 1px solid var(--temrax-border) }
.tx .tx-table thead th {
  position: sticky; top: 0; z-index: 1; background: var(--tx-soft); color: var(--temrax-muted);
  text-align: left; font: 600 .75rem/1.4 var(--temrax-font-sans);
  letter-spacing: .065em; text-transform: uppercase; white-space: nowrap;
}
.tx .tx-table tbody th { min-width: 8rem; text-align: left; font-weight: 600 }
.tx .tx-table tr > .tx-num { text-align: right; white-space: nowrap }
.tx .tx-table .tx-long { min-width: 14rem; overflow-wrap: anywhere }
.tx .tx-table tbody tr:last-child > * { border-bottom: 0 }
.tx .tx-table tbody tr:is(:hover,:focus-within) { background: var(--tx-hover) }
.tx .tx-table tbody tr[data-selected="true"] { background: var(--tx-selected) }
.tx .tx-table tr[data-selected="true"] > :first-child { box-shadow: inset 3px 0 var(--temrax-orange) }
.tx .tx-table.tx-dense :is(td,th) { padding-block: .5rem }
.tx .tx-sort {
  display: inline-flex; gap: .5rem; align-items: center; cursor: pointer; min-height: 2rem;
  color: inherit; font: inherit; letter-spacing: inherit; text-transform: inherit;
  border: 0; background: transparent; margin-block: -.375rem; padding: 0;
}
.tx .tx-sort:hover { text-decoration: underline; text-underline-offset: .3em }
.tx [aria-sort] .tx-sort { color: var(--temrax-accent-text) }
@media (max-width: 40rem) {
  .tx .tx-stack { padding-block: 1.5rem; gap: 1rem }
  .tx .tx-pad { padding: .875rem }
  .tx .tx-table :is(th,td) { padding-inline: .75rem }
  .tx .tx-input { font-size: 1rem }
}
@media (pointer: coarse) {
  .tx :is(.tx-input,.tx-btn) { min-height: 44px }
  .tx .tx-sort { min-height: 44px; margin-block: 0 }
}
@media (forced-colors: active) {
  .tx :focus-visible { outline-color: Highlight }
  .tx .tx-btn { border: 1px solid ButtonText }
  .tx .tx-table tr[data-selected="true"] > :first-child { border-inline-start: 3px solid Highlight }
}
@media print {
  .tx, .tx[data-theme] {
    color-scheme: light; --temrax-bg: #FFFFFF; --temrax-fg: #0D1014;
    --temrax-muted: #565C65; --temrax-accent-text: #B53F00; --temrax-border: #E4E7EB;
  }
  .tx .tx-light-art { display: block !important }
  .tx .tx-dark-art, .tx .tx-screen { display: none !important }
  .tx .tx-wrap { width: 100% }
  .tx .tx-scroll { max-height: none; overflow: visible }
  .tx .tx-table thead th { position: static; white-space: normal }
  .tx .tx-table .tx-long, .tx .tx-table tbody th { min-width: 0 }
  .tx .tx-table tr { break-inside: avoid }
  .tx .tx-table :is(td,th) { padding: .4rem; font-size: .75rem }
  .tx .tx-sort { color: var(--temrax-fg); display: inline; white-space: normal }
}
```

## 8. Original web artwork

These exact SVGs come from `temrax-brand-v1.0.0/`. Save each separately and use it through `img` or `link`. This also isolates internal title and description IDs. File paths below match §6.

### `logos/svg/temrax-horizontal-dark.svg`

<!-- file: logos/svg/temrax-horizontal-dark.svg -->
```svg
<svg xmlns="http://www.w3.org/2000/svg" width="1212" height="354" viewBox="0 0 1212 354" role="img" aria-labelledby="title desc"><title id="title">TEMRAX horizontal / dark</title><desc id="desc">Transparent logo; select the appropriate background. All lettering is outlined.</desc><g transform="translate(60 60) scale(1)"><path d="M 24 0 H 296 L 283 36 L 157 99 L 154 147 L 206 179 L 192 234 H 52 L 93 68 H 0 Z" fill="#FF5900" fill-rule="evenodd"/><path d="M 263 67 L 255 96 L 203 124 L 248 150 V 178 L 175 135 V 112 Z" fill="#FFFFFF" fill-rule="evenodd"/><g transform="translate(322 53) scale(1)"><g transform="translate(0 0) scale(1)"><path d="M0 0H109V29H71V128H38V29H0Z" fill="#FFFFFF" fill-rule="evenodd"/></g><g transform="translate(123 0) scale(1)"><path d="M0 0H98V28H32V50H90V77H32V99H99V128H0Z" fill="#FFFFFF" fill-rule="evenodd"/></g><g transform="translate(237 0) scale(1)"><path d="M0 0H31L68 55L106 0H136V128H105V53L74 98H62L30 53V128H0Z" fill="#FFFFFF" fill-rule="evenodd"/></g><g transform="translate(388 0) scale(1)"><path d="M0 0H57C88 0 105 16 105 41C105 61 94 73 78 80L112 128H74L45 84H32V128H0Z M32 28V56H55C67 56 73 51 73 42C73 33 67 28 55 28Z" fill="#FFFFFF" fill-rule="evenodd"/></g><g transform="translate(505 0) scale(1)"><path d="M48 0H87L132 128H97L88 102H42L32 128H0Z M52 75H78L65 33Z" fill="#FFFFFF" fill-rule="evenodd"/></g><g transform="translate(642 0) scale(1)"><path d="M0 0H37L64 37L91 0H128L85 63L128 128H90L64 89L36 128H0L43 63Z" fill="#FFFFFF" fill-rule="evenodd"/></g></g></g></svg>
```

### `logos/svg/temrax-horizontal-light.svg`

<!-- file: logos/svg/temrax-horizontal-light.svg -->
```svg
<svg xmlns="http://www.w3.org/2000/svg" width="1212" height="354" viewBox="0 0 1212 354" role="img" aria-labelledby="title desc"><title id="title">TEMRAX horizontal / light</title><desc id="desc">Transparent logo; select the appropriate background. All lettering is outlined.</desc><g transform="translate(60 60) scale(1)"><path d="M 24 0 H 296 L 283 36 L 157 99 L 154 147 L 206 179 L 192 234 H 52 L 93 68 H 0 Z" fill="#FF5900" fill-rule="evenodd"/><path d="M 263 67 L 255 96 L 203 124 L 248 150 V 178 L 175 135 V 112 Z" fill="#0D1014" fill-rule="evenodd"/><g transform="translate(322 53) scale(1)"><g transform="translate(0 0) scale(1)"><path d="M0 0H109V29H71V128H38V29H0Z" fill="#0D1014" fill-rule="evenodd"/></g><g transform="translate(123 0) scale(1)"><path d="M0 0H98V28H32V50H90V77H32V99H99V128H0Z" fill="#0D1014" fill-rule="evenodd"/></g><g transform="translate(237 0) scale(1)"><path d="M0 0H31L68 55L106 0H136V128H105V53L74 98H62L30 53V128H0Z" fill="#0D1014" fill-rule="evenodd"/></g><g transform="translate(388 0) scale(1)"><path d="M0 0H57C88 0 105 16 105 41C105 61 94 73 78 80L112 128H74L45 84H32V128H0Z M32 28V56H55C67 56 73 51 73 42C73 33 67 28 55 28Z" fill="#0D1014" fill-rule="evenodd"/></g><g transform="translate(505 0) scale(1)"><path d="M48 0H87L132 128H97L88 102H42L32 128H0Z M52 75H78L65 33Z" fill="#0D1014" fill-rule="evenodd"/></g><g transform="translate(642 0) scale(1)"><path d="M0 0H37L64 37L91 0H128L85 63L128 128H90L64 89L36 128H0L43 63Z" fill="#0D1014" fill-rule="evenodd"/></g></g></g></svg>
```

### `logos/svg/temrax-signet-dark.svg`

<!-- file: logos/svg/temrax-signet-dark.svg -->
```svg
<svg xmlns="http://www.w3.org/2000/svg" width="392" height="330" viewBox="0 0 392 330" role="img" aria-labelledby="title desc"><title id="title">TEMRAX signet / dark</title><desc id="desc">Transparent logo; select the appropriate background. All lettering is outlined.</desc><g transform="translate(48 48) scale(1)"><path d="M 24 0 H 296 L 283 36 L 157 99 L 154 147 L 206 179 L 192 234 H 52 L 93 68 H 0 Z" fill="#FF5900" fill-rule="evenodd"/><path d="M 263 67 L 255 96 L 203 124 L 248 150 V 178 L 175 135 V 112 Z" fill="#FFFFFF" fill-rule="evenodd"/></g></svg>
```

### `logos/svg/temrax-signet-light.svg`

<!-- file: logos/svg/temrax-signet-light.svg -->
```svg
<svg xmlns="http://www.w3.org/2000/svg" width="392" height="330" viewBox="0 0 392 330" role="img" aria-labelledby="title desc"><title id="title">TEMRAX signet / light</title><desc id="desc">Transparent logo; select the appropriate background. All lettering is outlined.</desc><g transform="translate(48 48) scale(1)"><path d="M 24 0 H 296 L 283 36 L 157 99 L 154 147 L 206 179 L 192 234 H 52 L 93 68 H 0 Z" fill="#FF5900" fill-rule="evenodd"/><path d="M 263 67 L 255 96 L 203 124 L 248 150 V 178 L 175 135 V 112 Z" fill="#0D1014" fill-rule="evenodd"/></g></svg>
```

### `icons/favicon.svg`

<!-- file: icons/favicon.svg -->
```svg
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512" role="img" aria-labelledby="title desc"><title id="title">TEMRAX icon</title><desc id="desc">Orange T and white chevron on carbon.</desc><rect x="0" y="0" width="512" height="512" rx="64" fill="#0D1014"/><g transform="translate(43.52 88.0259) scale(1.43568)"><path d="M 24 0 H 296 L 283 36 L 157 99 L 154 147 L 206 179 L 192 234 H 52 L 93 68 H 0 Z" fill="#FF5900" fill-rule="evenodd"/><path d="M 263 67 L 255 96 L 203 124 L 248 150 V 178 L 175 135 V 112 Z" fill="#FFFFFF" fill-rule="evenodd"/></g></svg>
```
