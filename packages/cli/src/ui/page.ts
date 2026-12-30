// The static file carries its own data. The live shell loads it from its own origin only.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { temraxCommand } from '../cli-name.ts';
import type { CostModel } from './cost-model.ts';

export interface PageData {
  readonly format: 'temrax-ui/1';
  readonly generatedAt: string;
  readonly project: {
    readonly name: string;
    /** `owner/name` on GitHub, for the links to pull requests. */
    readonly github: string | null;
    readonly githubHost?: string;
  };
  /**
   * `collected`: this call collected; `stored`: it did not, and the page shows the journal as it
   * was; `not_set_up`: the main line holds no configuration yet; `unreadable`: nothing was read.
   */
  readonly journal: {
    readonly state: 'collected' | 'stored' | 'not_set_up' | 'unreadable';
    readonly code: string | null;
    readonly message: string | null;
    readonly lastCollection: string | null;
  };
  readonly cost: CostModel | null;
}

const asset = (name: string) => readFileSync(new URL(`./page/${name}`, import.meta.url));
// A browser reads every line end as one line feed before it checks the hash.
const text = (name: string) => asset(name).toString('utf8').replaceAll('\r\n', '\n');
const dataUrl = (type: string, name: string) =>
  `data:${type};base64,${asset(name).toString('base64')}`;
const svg = (name: string) => dataUrl('image/svg+xml', `brand/${name}.svg`);
const hash = (content: string) =>
  `'sha256-${createHash('sha256').update(content, 'utf8').digest('base64')}'`;

const STYLES = ['brand/brand.css', 'brand/temrax-ui.css', 'page.css'];
const SCRIPTS = [
  ...['parts.js', 'figures.js', 'outcomes.js', 'detail.js'],
  ...['cost.js', 'performance.js', 'page.js'],
];

export function renderPage(data: PageData): string {
  return pageDocument(data).html;
}

/** No project bytes or right are present in the unauthenticated shell. */
export function liveShell(): { html: string; policy: string } {
  return pageDocument(null);
}

function pageDocument(data: PageData | null): { html: string; policy: string } {
  const fonts = text('brand/fonts.css').replace(
    /url\("(fonts\/[A-Za-z-]+\.woff2)"\)/gu,
    (_, name: string) => `url("${dataUrl('font/woff2', `brand/${name}`)}")`,
  );
  const style = [fonts, ...STYLES.map(text)].join('\n');
  const application = SCRIPTS.map(text).join('\n');
  const script =
    data === null
      ? [
          "'use strict';",
          text('live.js'),
          'void connectPage(first => {',
          "document.getElementById('data').textContent = JSON.stringify(first);",
          application,
          'return next => applyGeneration(next);',
          `}, ${JSON.stringify(temraxCommand('ui')).replaceAll('<', '\\u003c')});`,
        ].join('\n')
      : `'use strict';\n${application}`;
  const policy = [
    "default-src 'none'",
    `style-src ${hash(style)}`,
    `script-src ${hash(script)}`,
    'font-src data:',
    'img-src data:',
    "base-uri 'none'",
    "form-action 'none'",
    ...(data === null ? ["connect-src 'self'"] : []),
  ].join('; ');
  // `<` never stands in the data, so no value can end the block or start a tag.
  const json = JSON.stringify(data).replaceAll('<', '\\u003c');
  const status =
    data === null
      ? '<div class="tx-wrap tx-muted" id="live-status" role="status">Connecting to the local service…</div>\n'
      : '';
  const offline = data === null ? '' : ' It loads nothing from the network.';
  const footer =
    data === null
      ? 'This page connects only to the local Temrax command. Close the tab or press Ctrl+C in the terminal to stop it.'
      : 'This page is a file on your computer. It sends nothing and stores nothing in the browser.';
  const html = `<!doctype html>
<html lang="en" class="tx" data-theme="dark">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="${data === null ? 'same-origin' : 'no-referrer'}">
<title>Temrax</title>
<link rel="icon" href="${svg('favicon')}" type="image/svg+xml">
<!-- Inter and JetBrains Mono: SIL Open Font License 1.1, https://openfontlicense.org -->
<style>${style}</style>
</head>
<body>
<header class="tx-bar">
<div class="tx-wrap tx-row tx-between">
<div class="ui-brand tx-row">
<img class="tx-logo tx-dark-art" src="${svg('temrax-horizontal-dark')}" width="1212" height="354" alt="Temrax">
<img class="tx-logo tx-light-art" src="${svg('temrax-horizontal-light')}" width="1212" height="354" alt="Temrax">
<span id="project"></span>
</div>
<nav class="ui-areas tx-row tx-screen" id="areas" aria-label="Areas"></nav>
<button class="tx-btn tx-screen" id="theme" type="button"></button>
</div>
</header>
${status}<main class="tx-wrap tx-stack" id="main" tabindex="-1"><noscript>This page needs JavaScript to draw its figures.${offline}</noscript></main>
<footer class="ui-foot tx-wrap tx-muted">${footer}</footer>
<script type="application/json" id="data">${json}</script>
<script>${script}</script>
</body>
</html>
`;
  return { html, policy: policy + "; frame-ancestors 'none'" };
}
