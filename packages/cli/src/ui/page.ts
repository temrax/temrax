// The self-contained file and the local service share the same page and rendering code.
import { temraxCommand } from '../cli-name.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AgentsPageData } from './agents-model.ts';
import type { CostModel } from './cost-model.ts';
import type { OverviewSummary } from './overview-model.ts';

export interface PageData {
  readonly format: 'temrax-ui/1';
  readonly generatedAt: string;
  readonly collectedAt?: string | null;
  readonly collectionStartedAt?: string;
  readonly project: {
    readonly name: string;
    /** `owner/name` on GitHub, for the links to pull requests. */
    readonly github: string | null;
    readonly githubHost?: string;
    /** Whether `temrax ui` was started with `--repository` (without storing any host path). */
    readonly startedWithRepository?: boolean;
  };
  /**
   * `collected`: this call collected; `stored`: it did not, and the page shows the journal as it
   * was; `not_set_up`: the main line holds no configuration yet; `unreadable`: nothing was read.
   */
  readonly journal: {
    readonly state: 'collected' | 'stored' | 'not_set_up' | 'unreadable' | 'loading';
    readonly code: string | null;
    readonly message: string | null;
    readonly lastCollection: string | null;
    readonly place?: string;
  };
  readonly overview?: OverviewSummary | null;
  readonly cost: CostModel | null;
  readonly agents?: AgentsPageData | null;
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
  ...['overview.js', 'cost.js', 'performance.js', 'agents.js', 'router.js', 'page.js'],
];

/** The body is kept verbatim across a refresh. Never allow a tag in this inert block. */
export const encodePage = (value: unknown) => JSON.stringify(value).replaceAll('<', '\\u003c');

export interface FilePage extends PageData {
  readonly statusFor?: string | undefined;
  readonly saved?: { readonly team: boolean; readonly digest: string };
}

export const openingOf = (data: FilePage) => ({
  ...data,
  cost: null,
  outcomeCount: data.cost?.outcomes.length ?? 0,
});

// Readers of the file still find one application/json block, with the entire observation.
export const openingTag = '<script type="application/vnd.temrax.opening+json" id="opening">';
export const dataTag = '<script type="application/json" id="data">';

function documentHead(live: boolean) {
  const fonts = text('brand/fonts.css').replace(
    /url\("(fonts\/[A-Za-z-]+\.woff2)"\)/gu,
    (_, name: string) => `url("${dataUrl('font/woff2', `brand/${name}`)}")`,
  );
  const style = [fonts, ...STYLES.map(text)].join('\n');
  const application = SCRIPTS.map(text).join('\n');
  const script = live
    ? [
        "'use strict';",
        text('live.js'),
        'void connectPage((first, live) => {',
        'const LIVE = live;',
        "document.getElementById('data').textContent = JSON.stringify(first);",
        application,
        'return next => applyGeneration(next);',
        `}, ${JSON.stringify(temraxCommand('ui')).replaceAll('<', '\\u003c')});`,
      ].join('\n')
    : `'use strict';\nconst LIVE = null;\n${application}`;
  const policy = [
    "default-src 'none'",
    `style-src ${hash(style)}`,
    `script-src ${hash(script)}`,
    'font-src data:',
    'img-src data:',
    "base-uri 'none'",
    "form-action 'none'",
    ...(live ? ["connect-src 'self'"] : []),
  ].join('; ');
  const status = live
    ? '<div class="tx-wrap tx-muted" id="live-status" role="status">Connecting to the local service…</div>\n'
    : '';
  const offline = live ? '' : ' It loads nothing from the network.';
  const footer = live
    ? 'This page connects only to the local Temrax command. Close the tab or press Ctrl+C in the terminal to stop it.'
    : 'This page is a file on your computer. It sends nothing and stores nothing in the browser.';
  const before = `<!doctype html>
<html lang="en" class="tx" data-theme="dark">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="referrer" content="${live ? 'same-origin' : 'no-referrer'}">
<title>Temrax</title>
<link rel="icon" href="${svg('favicon')}" type="image/svg+xml">
<!-- Temrax page, copyright The Temrax authors, Apache-2.0, https://www.apache.org/licenses/LICENSE-2.0 · Inter © 2016 The Inter Project Authors · JetBrains Mono © 2020 The JetBrains Mono Project Authors · SIL Open Font License 1.1 · https://openfontlicense.org/ -->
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
`;
  const run = `<script>${script}</script>`;
  const end = '\n</body>\n</html>\n';
  return { before, run, end, policy };
}

/** No project bytes or right are present in the unauthenticated shell. */
export function liveShell(): { html: string; policy: string } {
  const { before, run, end, policy } = documentHead(true);
  return {
    html: before + dataTag + 'null</script>\n' + run + end,
    policy: policy + "; frame-ancestors 'none'",
  };
}

/** Only inert JSON goes between these two parts. The script can draw a summary before reading details. */
export function pageFrame(opening: ReturnType<typeof openingOf> | null) {
  const { before, run, end } = documentHead(false);
  if (opening) {
    return {
      before: `${before}${openingTag}${encodePage(opening)}</script>\n${run}${dataTag}`,
      after: '</script>' + end,
    };
  }
  return { before: before + dataTag, after: `</script>\n${run}${end}` };
}

export function renderPage(data: FilePage): string {
  const frame = pageFrame(data.saved && data.cost ? openingOf(data) : null);
  return frame.before + encodePage(data) + frame.after;
}
