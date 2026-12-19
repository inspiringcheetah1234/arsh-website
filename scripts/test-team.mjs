// Team page: the reel follows scroll, arrow keys, grid jump, black-and-white portraits, reduced motion, mobile.
//   npm run dev   then   node scripts/test-team.mjs       (screenshots → scripts/screenshots/team-*.png)
import { chromium } from 'playwright-core';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'screenshots');
mkdirSync(OUT, { recursive: true });
const BASE = process.env.URL || 'http://localhost:4173';
const CHROME = process.env.CHROMIUM_PATH || ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
const team = JSON.parse(readFileSync(join(HERE, '..', 'public', 'data', 'team.json'), 'utf8'));
const N = team.members.length;
const TICKETS = team.members.every((m) => m.ticket); // finished crew tickets: shown whole, in colour
const K = Math.min(3, N - 2), J = Math.min(5, N - 1); // a middle person, and one to jump to
const results = [], errors = [];
const ok = (name, pass, detail = '') => results.push({ name, pass: !!pass, detail: String(detail) });
const browser = await chromium.launch({ executablePath: CHROME });
const watch = (p, tag) => {
  p.on('console', (m) => { if (m.type() === 'error') errors.push(`${tag}: ${m.text()}`); });
  p.on('pageerror', (e) => errors.push(`${tag}: ${e.message}`));
};
const active = (p) => p.evaluate(() => window.__team.active());
const settle = (p, i) => p.waitForFunction((i) => window.__team.active() === i, i, { timeout: 8000 }).then(() => p.waitForTimeout(500));

for (const [vp, name] of [[{ width: 1440, height: 900 }, 'desktop'], [{ width: 390, height: 844 }, 'mobile']]) {
  const c = await browser.newContext({ viewport: vp, deviceScaleFactor: name === 'mobile' ? 2 : 1, isMobile: name === 'mobile', hasTouch: name === 'mobile' });
  const p = await c.newPage();
  watch(p, name);
  await p.goto(BASE + '/team');
  await p.waitForFunction(() => window.__team);
  await p.waitForTimeout(600);
  ok(`${name}: every member has a card and a tile`, (await p.locator('.member').count()) === N && (await p.locator('.tile').count()) === N);
  if (TICKETS) ok(`${name}: tickets load, whole and in colour`, await p.evaluate(async () => { const t = [...document.querySelectorAll('.member__ticket')]; await Promise.all(t.map((i) => i.decode())); return t.length > 0 && t.every((i) => { const r = i.getBoundingClientRect(); return i.alt && getComputedStyle(i).filter === 'none' && Math.abs(i.offsetWidth / i.offsetHeight - 0.75) < 0.02 && i.offsetHeight < innerHeight; }); }));
  ok(`${name}: reel is pinned`, await p.evaluate(() => window.__team.pinned()));
  if (!TICKETS) ok(`${name}: every portrait is black and white with alt text`, await p.evaluate(() => [...document.querySelectorAll('.member__photo img, .tile img')].every((i) => getComputedStyle(i).filter.includes('grayscale(1)') && i.alt.startsWith('Portrait of'))));
  await p.evaluate((k) => window.__team.goTo(k), K);
  await settle(p, K);
  const centred = await p.evaluate((k) => { const r = document.querySelectorAll('.member')[k].getBoundingClientRect(); return Math.abs((r.left + r.right) / 2 - innerWidth / 2); }, K);
  ok(`${name}: the active card sits in the centre`, centred < 12, centred);
  ok(`${name}: neighbours are ghosted`, await p.evaluate((k) => { const m = document.querySelectorAll('.member'); return Number(m[k].style.opacity) > 0.95 && Number(m[k + 1].style.opacity) < 0.5; }, K));
  ok(`${name}: counter follows`, (await p.textContent('#reel-count')).startsWith(`0${K + 1} /`));
  await p.screenshot({ path: join(OUT, `team-${name}-reel.png`) });
  ok(`${name}: no name breaks mid-word`, await p.evaluate(() => [...document.querySelectorAll('.member__name')].every((n) => n.scrollWidth <= n.clientWidth + 1 && n.textContent.split(' ').every((w) => { const r = document.createRange(); r.selectNodeContents(n); return r.getClientRects().length <= n.textContent.split(' ').length; }))));
  if (N >= 4) {
  await p.evaluate(() => document.querySelector('.everyone').scrollIntoView());
  await p.waitForTimeout(500);
  ok(`${name}: grid portraits keep 4:5`, await p.evaluate(() => { const r = document.querySelector('.tile img').getBoundingClientRect(); return Math.abs(r.width / r.height - 0.8) < 0.02; }));
  await p.screenshot({ path: join(OUT, `team-${name}-grid.png`) });
  await p.locator('.tile').nth(J).click();
  await settle(p, J);
  ok(`${name}: a grid tile jumps to that person`, (await active(p)) === J);
  } else ok(`${name}: no grid for a small crew`, !(await p.locator('.everyone').isVisible()));
  ok(`${name}: no sideways page scroll`, !(await p.evaluate(() => document.documentElement.scrollWidth > innerWidth)));
  if (name === 'desktop') {
    await p.evaluate((k) => window.__team.goTo(k), K);
    await settle(p, K);
    await p.keyboard.press('ArrowRight');
    await settle(p, K + 1);
    ok('desktop: arrow keys step through the reel', (await active(p)) === K + 1);
  }
  await c.close();
}

// Reduced motion: a plain strip, nothing pinned
{
  const c = await browser.newContext({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  const p = await c.newPage();
  watch(p, 'reduced');
  await p.goto(BASE + '/team');
  await p.waitForFunction(() => window.__team);
  ok('reduced motion: no pinning, the strip scrolls sideways', await p.evaluate(() => {
    const t = document.getElementById('reel-track');
    return !window.__team.pinned() && t.scrollWidth > t.clientWidth && getComputedStyle(t).overflowX === 'auto';
  }));
  await c.close();
}

// Linked from the landing page
{
  const p = await browser.newPage();
  await p.goto(BASE + '/');
  ok('landing page links to the team', (await p.locator('a[href="/team"]').count()) >= 2);
  await p.close();
}

await browser.close();
console.log(JSON.stringify({ results, errors }, null, 2));
process.exitCode = results.every((r) => r.pass) && !errors.length ? 0 : 1;
