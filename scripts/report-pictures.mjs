// Makes the report pictures in docs/images/ from real report comments in the public test
// repository BudgetGate/budgetgate-action-test (#180), so they can follow changes to the report.
//
//   node scripts/report-pictures.mjs            # all pictures, light and dark
//   CHROME=/path/to/chrome node scripts/report-pictures.mjs
//
// Each comment is fetched with the GitHub API and rendered to HTML by GitHub's own Markdown API,
// then photographed with headless Chrome in GitHub's light and dark colours. Nothing private is
// read: the comments, runs and Markdown API are public (set GITHUB_TOKEN to raise the API's rate
// limit of 60 requests an hour; it is only sent to api.github.com). To show a newer run, change
// the comment and run IDs in SOURCES, run the script and commit the PNG files it writes.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const REPO = 'BudgetGate/budgetgate-action-test';
const OUT = join(import.meta.dirname, '..', 'docs', 'images');
const WIDTH = 760;
const SCALE = 1.5;

// The runs shown. `rows` keeps only the first table rows, for a report too tall to read on a
// phone; the picture then says how many rows the full report has.
export const SOURCES = [
  { name: 'report-regression', comment: 6500058093, pr: 11, run: 40898146078 },
  { name: 'report-passing', comment: 6493506793, pr: 7, run: 40853059748 },
  { name: 'report-no-baseline', comment: 7777671330, pr: 27, run: 49844009111, rows: 5 },
  { name: 'report-failed', comment: 6474905442, pr: 1, run: 40728868808 },
  { name: 'report-how-to-read', comment: 6500058093, pr: 11, run: 40898146078, annotate: true },
];

// GitHub's Primer colours for Markdown, light and dark.
const THEMES = {
  light: { bg: '#ffffff', fg: '#1f2328', muted: '#59636e', border: '#d1d9e0', row: '#f6f8fa', link: '#0969da', mark: '#0969da', markFg: '#ffffff' },
  dark: { bg: '#0d1117', fg: '#f0f6fc', muted: '#9198a1', border: '#3d444d', row: '#151b23', link: '#4493f8', mark: '#4493f8', markFg: '#0d1117' },
};

// The legend of the annotated picture; the numbers mark the columns they explain.
const LEGEND = [
  ['Baseline', 'the cost measured on the base branch: the baseline saved by the last default-branch run, or <code>baseline.json</code>.'],
  ['New', 'the cost measured for this pull request.'],
  ['Delta, % Change', 'New minus Baseline, and that as a share of Baseline.'],
  ['% of Cap', "the share of the network's per-transaction limit for that metric the call uses."],
  ['Status', "core's verdict: ❌ REGRESSION fails the check; ✅ OK and 🆕 NEW do not."],
];
// Header cells that get the numbers: Baseline, New, Delta, % of Cap, Status (1-based).
const MARKED = [[3, 1], [4, 2], [5, 3], [7, 4], [8, 5]];

async function api(path, init = {}) {
  const headers = { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...init.headers };
  if (process.env.GITHUB_TOKEN) headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  const res = await fetch(`https://api.github.com${path}`, { ...init, headers });
  if (!res.ok) throw new Error(`${path}: ${res.status} ${await res.text()}`);
  return res;
}

// keepRows cuts a report's table after its first n rows and says how many it had.
export function keepRows(body, n) {
  const lines = body.split('\n');
  const start = lines.findIndex((l) => l.startsWith('|----'));
  if (start < 0) return body;
  let end = start + 1;
  while (end < lines.length && lines[end].startsWith('|')) end++;
  const total = end - start - 1;
  if (total <= n) return body;
  return [...lines.slice(0, start + 1 + n), '', `*… the first ${n} of ${total} rows; the full report is in the pull request.*`, ...lines.slice(end)].join('\n');
}

function page(html, theme, source) {
  const t = THEMES[theme];
  let body = html;
  let legend = '';
  if (source.annotate) {
    let i = 0;
    body = body.replace(/<th([^>]*)>([\s\S]*?)<\/th>/g, (m, attrs, text) => {
      i++;
      const mark = MARKED.find(([col]) => col === i);
      return mark ? `<th${attrs}>${text} <span class="mark">${mark[1]}</span></th>` : m;
    });
    legend = `<ol class="legend">${LEGEND.map(([k, v]) => `<li><b>${k}</b>: ${v}</li>`).join('')}</ol>`;
  }
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
  html, body { margin: 0; background: ${t.bg}; }
  main { box-sizing: border-box; width: max-content; min-width: ${WIDTH}px; max-width: ${WIDTH}px; padding: 16px 20px; color: ${t.fg};
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans", Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji"; }
  h3 { font-size: 1.25em; font-weight: 600; margin: 0 0 12px; }
  p { margin: 0 0 12px; }
  a { color: ${t.link}; text-decoration: none; }
  code { font: 85% ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; background: ${t.row}; border-radius: 6px; padding: .2em .4em; }
  blockquote { margin: 0 0 12px; padding: 0 1em; color: ${t.muted}; border-left: .25em solid ${t.border}; }
  table { border-collapse: collapse; margin: 0 0 12px; font-variant-numeric: tabular-nums; }
  th, td { border: 1px solid ${t.border}; padding: 4px 9px; white-space: nowrap; }
  th { font-weight: 600; }
  tr:nth-child(2n) td { background: ${t.row}; }
  em { color: ${t.muted}; }
  img { vertical-align: middle; }
  .mark { display: inline-block; min-width: 18px; height: 18px; border-radius: 9px; background: ${t.mark}; color: ${t.markFg}; font-size: 12px; line-height: 18px; text-align: center; }
  .legend { margin: 4px 0 8px; padding-left: 0; list-style: none; counter-reset: n; }
  .legend li { counter-increment: n; margin: 0 0 6px; padding-left: 28px; position: relative; }
  .legend li::before { content: counter(n); position: absolute; left: 0; top: 2px; width: 18px; height: 18px; border-radius: 9px; background: ${t.mark}; color: ${t.markFg}; font-size: 12px; line-height: 18px; text-align: center; }
  </style></head><body><main>${body}${legend}</main>
  <script>
    // Chrome's --dump-dom pass reads the size from here, after the badge image has loaded. A table
    // wider than WIDTH widens the picture instead of being cut off.
    addEventListener('load', () => {
      const main = document.querySelector('main');
      main.style.maxWidth = 'none';
      main.style.minWidth = Math.max(${WIDTH}, ...[...main.querySelectorAll('table')].map((t) => t.scrollWidth + 40)) + 'px';
      main.style.width = main.style.minWidth;
      const box = main.getBoundingClientRect();
      document.body.dataset.size = Math.ceil(box.width) + 'x' + Math.ceil(box.height);
    });
  </script></body></html>`;
}

function chrome() {
  if (process.env.CHROME) return process.env.CHROME;
  const candidates = ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  for (const c of candidates) {
    try {
      statSync(c);
      return c;
    } catch {
      // try the next one
    }
  }
  throw new Error('Chrome not found; set CHROME to its path');
}

async function main() {
  const bin = chrome();
  const work = mkdtempSync(join(tmpdir(), 'report-pictures-'));
  const common = ['--headless', '--disable-gpu', '--hide-scrollbars', '--no-first-run', '--no-default-browser-check', `--user-data-dir=${join(work, 'profile')}`, '--virtual-time-budget=10000'];
  try {
    for (const source of SOURCES) {
      const comment = await (await api(`/repos/${REPO}/issues/comments/${source.comment}`)).json();
      const text = source.rows ? keepRows(comment.body, source.rows) : comment.body;
      const html = await (await api('/markdown', { method: 'POST', body: JSON.stringify({ text, mode: 'gfm', context: REPO }) })).text();
      for (const theme of Object.keys(THEMES)) {
        const file = join(work, `${source.name}-${theme}.html`);
        writeFileSync(file, page(html, theme, source));
        const dom = execFileSync(bin, [...common, '--window-size=1600,2000', '--dump-dom', `file://${file}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
        const [width, height] = (/data-size="(\d+)x(\d+)"/.exec(dom) ?? []).slice(1).map(Number);
        if (!width || !height) throw new Error(`${file}: no size`);
        const png = join(OUT, `${source.name}-${theme}.png`);
        execFileSync(bin, [...common, `--window-size=${width},${height}`, `--force-device-scale-factor=${SCALE}`, `--screenshot=${png}`, `file://${file}`], { stdio: 'ignore' });
        const size = readFileSync(png).length;
        console.log(`${png}: ${Math.round(size / 1024)} KB, PR #${source.pr}, run ${source.run}, comment ${comment.html_url}`);
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
