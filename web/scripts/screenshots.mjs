// Drives the running stack (docker compose up) with Playwright and saves the README screenshots.
// Expects a fresh database: `docker compose down -v && docker compose up -d --wait` first.
import { chromium } from 'playwright';
import { readFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, '../../docs/screenshots');
const docs = join(here, '../../docs');
mkdirSync(out, { recursive: true });
const WEB = process.env.WEB_URL ?? 'http://localhost:3004';
const API = process.env.API_URL ?? 'http://localhost:3003';

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 960 }, deviceScaleFactor: 1.5 });
const shot = (name, opts = {}) => page.screenshot({ path: join(out, name), ...opts });

async function textPage(title, text, name) {
  const p = await browser.newPage({ viewport: { width: 1200, height: 700 }, deviceScaleFactor: 1.5 });
  const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  await p.setContent(`<body style="margin:0;background:#0d1117;color:#e6edf3;font:13px/1.45 ui-monospace,Consolas,monospace;padding:20px 26px">
    <div style="color:#58a6ff;font:600 15px system-ui;margin-bottom:12px">${title}</div><pre style="margin:0;white-space:pre">${esc}</pre></body>`);
  const h = await p.evaluate(() => document.body.scrollHeight);
  await p.setViewportSize({ width: 1200, height: Math.min(h + 10, 1800) });
  await p.screenshot({ path: join(out, name) });
  await p.close();
}

async function textShots() {
// benchmark and EXPLAIN output as terminal-style images
  const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');
  await textPage('python -m reconcile eval   (synthetic month, 112 ground-truth groups)', strip(readFileSync(join(docs, 'benchmark.txt'), 'utf8')), '08-benchmark.png');
  const explain = strip(readFileSync(join(docs, 'explain-queries.txt'), 'utf8')).split('\n');
  await textPage('EXPLAIN (ANALYZE, BUFFERS): candidate queries on 126k lines per side', explain.slice(0, 20).join('\n') + '\n' + explain.slice(20, 52).join('\n'), '09-explain-analyze.png');
  
  
}

if (process.env.ONLY_TEXT) {
  await textShots();
  await browser.close();
  process.exit(0);
}

await page.goto(WEB);
await page.getByRole('button', { name: 'Load sample month' }).click();
await page.getByText('Sample month loaded').waitFor({ timeout: 60000 });
await page.waitForFunction(() => !document.querySelector('.toolbar .muted') && document.querySelector('.stats-grid'));
await page.waitForTimeout(400);
await shot('01-sample-loaded.png', { clip: { x: 0, y: 0, width: 1440, height: 480 } });

await page.getByRole('button', { name: 'Run reconciliation' }).click();
await page.getByText(/Run \d+ finished/).waitFor({ timeout: 120000 });
await page.waitForTimeout(600);
await shot('02-after-run-tier-breakdown.png', { fullPage: false });

// review queue: a mixed bag of cards (amount+date, embedding, LLM referee)
await page.locator('.card').first().scrollIntoViewIfNeeded();
await page.evaluate(() => window.scrollTo(0, document.querySelector('.tabs').getBoundingClientRect().top + window.scrollY - 10));
await page.waitForTimeout(300);
await shot('03-review-queue.png');

// matched tab: look at a split (1-N) card
await page.getByRole('button', { name: /^Matched/ }).click();
await page.waitForTimeout(300);
const split = page.locator('.card', { has: page.locator('.t-split') }).first();
await split.scrollIntoViewIfNeeded();
await split.screenshot({ path: join(out, '04-split-match-1-to-n.png') });
const exact = page.locator('.card', { has: page.locator('.t-exact') }).first();
await exact.screenshot({ path: join(out, '04b-exact-match.png') });

// reject the least confident proposal: the lines come back and the pair is remembered
await page.getByRole('button', { name: /^Review queue/ }).click();
await page.waitForTimeout(300);
const before = await page.locator('.tabs b').first().innerText();
await page.locator('.card.pending_review').first().getByRole('button', { name: 'Reject' }).click();
await page.waitForFunction((b) => document.querySelector('.tabs b').innerText !== b, before);
await page.waitForTimeout(400);
await shot('05-after-reject.png', { clip: { x: 0, y: 0, width: 1440, height: 700 } });

// unmatched tab: nearest ledger entries by embedding, and a balanced manual match
await page.getByRole('button', { name: /^Unmatched/ }).click();
await page.waitForTimeout(400);
await page.locator('button.link', { hasText: 'similar' }).first().click();
await page.waitForSelector('.suggest');
const amounts = await page.evaluate(() => {
  const read = (sel) => [...document.querySelectorAll(sel)].map((el) => el.querySelector('.ln-top b').textContent.trim());
  return { bank: read('.cols > div:first-child label.pick'), ledger: read('.cols > div:last-child label.pick') };
});
const shared = amounts.bank.findIndex((a) => amounts.ledger.includes(a));
if (shared >= 0) {
  await page.locator('.cols > div:first-child label.pick').nth(shared).locator('input').check();
  await page.locator('.cols > div:last-child label.pick').nth(amounts.ledger.indexOf(amounts.bank[shared])).locator('input').check();
}
await page.evaluate(() => window.scrollTo(0, 0));
await page.waitForTimeout(300);
await shot('06-unmatched-suggestions-manual.png', { fullPage: false });

// API documentation
await page.goto(`${API}/docs`);
await page.waitForSelector('.swagger-ui');
await page.waitForTimeout(800);
await shot('07-swagger-ui.png', { clip: { x: 0, y: 0, width: 1440, height: 960 } });

await textShots();

await browser.close();
console.log('screenshots written to', out);
