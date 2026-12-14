// Playwright check for the Meta Pixel: PageView on load, Lead only after a successful new sign-up (once),
// no Lead for "already on the list" or a failed submission, ViewContent with content_name on a product panel,
// and the form still works with the pixel blocked.
// usage: npm run dev (or the preview server), then: node scripts/test-pixel.mjs [baseUrl]   (step 5 signs in as the local owner)
import { chromium } from 'playwright-core';

const B = process.argv[2] || 'http://localhost:4180';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const browser = await chromium.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' });
const results = [];
const ok = (name, pass, detail = '') => { results.push({ name, pass: !!pass, detail }); };

// Meta's pixel sends nothing from an automated browser (navigator.webdriver), so here every fbq() call is recorded in
// the page instead; the network requests themselves were captured in a normal browser session (see the report).
function track(page) {
  const hits = [];
  page.route('**/js/pixel.js', async (route) => {
    const res = await route.fetch();
    const spy = `;(function(){var o=window.fbq;window.fbq=function(){var a=[].slice.call(arguments);window.__pixelLog&&window.__pixelLog(a);return o.apply(this,arguments)};for(var k in o)window.fbq[k]=o[k];})();\n`;
    const body = (await res.text()).replace("fbq('init'", spy + "fbq('init'");
    route.fulfill({ response: res, body });
  });
  page.exposeFunction('__pixelLog', (a) => {
    if (a[0] === 'track') hits.push({ ev: a[1], id: '4739197586321822', cd: a[2] ? Object.entries(a[2]).map(([k, v]) => `cd[${k}]=${Array.isArray(v) ? JSON.stringify(v) : v}`).join(' ') : '', url: `fbq('track', '${a[1]}'${a[2] ? ', ' + JSON.stringify(a[2]) : ''})` });
  });
  return hits;
}
async function fillAndSubmit(page, email) {
  await page.locator('#seal').click(); await wait(2600);
  await page.fill('#wl-name', 'Pixel Test');
  await page.fill('#wl-email', email);
  await page.fill('#wl-phone', '+92 300 1234567');
  await page.selectOption('#wl-interest', 'The product');
  await page.locator('#wl-consent').check({ force: true });
  const resp = page.waitForResponse((r) => r.url().includes('/api/waitlist') && r.request().method() === 'POST');
  await page.locator('#wl-submit').click();
  const r = await resp; await wait(3000);
  return r.status();
}

// 1. New sign-up: PageView on load, then exactly one Lead after the server says OK.
const email = `pixel-test-${Date.now()}@example.com`;
let ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
let page = await ctx.newPage(); let hits = track(page);
await page.goto(B + '/waitlist'); await wait(3000);
const beforeSubmit = hits.map((h) => h.ev);
ok('PageView fires on /waitlist load', beforeSubmit.includes('PageView'), beforeSubmit.join(','));
ok('no Lead before submitting', !beforeSubmit.includes('Lead'), beforeSubmit.join(','));
const status = await fillAndSubmit(page, email);
const evs = hits.map((h) => h.ev);
ok('sign-up endpoint returned OK', status === 200, status);
ok('Lead fires after the successful sign-up', evs.includes('Lead'), evs.join(','));
ok('Lead fires exactly once', evs.filter((e) => e === 'Lead').length === 1, evs.join(','));
ok('PageView comes before Lead', evs.indexOf('PageView') > -1 && evs.indexOf('PageView') < evs.indexOf('Lead'), evs.join(','));
console.log('\nPixel calls during the new sign-up (in order):');
for (const h of hits) console.log(`  ev=${h.ev}  id=${h.id}  ${h.url}`);
await ctx.close();

// 2. Same email again: the server answers "already on the list" -> no Lead.
ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
page = await ctx.newPage(); hits = track(page);
await page.goto(B + '/waitlist'); await wait(3000);
await fillAndSubmit(page, email);
ok('no Lead when already on the list', !hits.some((h) => h.ev === 'Lead'), hits.map((h) => h.ev).join(','));
await ctx.close();

// 3. Server error -> no Lead.
ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
page = await ctx.newPage(); hits = track(page);
await page.route('**/api/waitlist', (r) => r.request().method() === 'POST' ? r.fulfill({ status: 500, contentType: 'application/json', body: '{"error":"boom"}' }) : r.continue());
await page.goto(B + '/waitlist'); await wait(3000);
await fillAndSubmit(page, `pixel-err-${Date.now()}@example.com`);
ok('no Lead when the sign-up fails', !hits.some((h) => h.ev === 'Lead'), hits.map((h) => h.ev).join(','));
await ctx.close();

// 4. Pixel blocked (ad blocker): no fbq, the form still completes and shows the ticket.
ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
page = await ctx.newPage();
await page.route(/facebook\.(net|com)|\/js\/pixel\.js/, (r) => r.abort());
const errors = []; page.on('pageerror', (e) => errors.push(e.message));
await page.goto(B + '/waitlist'); await wait(3000);
const st = await fillAndSubmit(page, `pixel-blocked-${Date.now()}@example.com`);
const ticket = await page.locator('.ticket').count();
ok('form works with the pixel blocked', st === 200 && ticket === 1 && !errors.length, `status=${st} ticket=${ticket} errors=${errors.join('|')}`);
await ctx.close();

// 5. ViewContent with content_name when a product panel opens (home page; needs the full site visible).
ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
await ctx.request.post(B + '/api/admin/login', { data: { email: 'owner@arsh.local', password: 'ownerpass12345' } });
await ctx.request.get(B + '/test');
page = await ctx.newPage(); hits = track(page);
await page.goto(B + '/'); await page.waitForFunction(() => window.__arsh?.cat, null, { timeout: 30000 }); await wait(2000);
await page.evaluate(async () => { const c = window.__arsh.cat; window.__arsh.scroll.to(c.yForS(2), { immediate: true }); await new Promise((r) => setTimeout(r, 1500)); c.looks[c.activeIndex()].btn.click(); });
await wait(3000);
const vc = hits.find((h) => h.ev === 'ViewContent');
ok('PageView fires on the home page', hits.some((h) => h.ev === 'PageView'));
ok('ViewContent fires with content_name when a product opens', vc && /cd\[content_name\]=Araz/.test(vc.cd), vc ? vc.cd : 'none');
console.log('\nEVIDENCE — product panel:'); for (const h of hits) console.log(`  ev=${h.ev}  ${h.cd}`);
await ctx.close();

await browser.close();
console.log('');
for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.pass ? '' : `  (${r.detail})`}`);
console.log(`\n${results.filter((r) => r.pass).length}/${results.length} passed`);
process.exit(results.every((r) => r.pass) ? 0 : 1);
