// Meta shop events + /collection?p= links + server Purchase, end to end. Loads Meta's real pixel script (needs internet) but
// catches every request it makes, so nothing reaches Meta; the Conversions API is a stand-in. Starts its own server.
//   node scripts/test-meta.mjs
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { sendPurchase, metaPhone } from '../server/meta.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const ok = (name, pass, detail = '') => results.push({ name, pass: !!pass, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
const eq = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const sha = (v) => createHash('sha256').update(v).digest('hex');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- stand-in Conversions API
const capi = { got: [], fail: false };
const fake = createServer(async (req, res) => {
  let b = ''; for await (const c of req) b += c;
  const f = new URLSearchParams(b);
  capi.got.push({ url: req.url, token: f.get('access_token'), code: f.get('test_event_code'), ev: JSON.parse(f.get('data'))[0] });
  res.writeHead(capi.fail ? 400 : 200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(capi.fail ? { error: { message: 'Invalid token secret-token' } } : { events_received: 1 }));
}).listen(0);
await new Promise((r) => fake.once('listening', r));

const PORT = 4300 + Math.floor(Math.random() * 400), B = `http://localhost:${PORT}`;
const META = { META_CAPI_TOKEN: 'secret-token', META_CAPI_TEST_CODE: 'TEST1', META_API_BASE: `http://localhost:${fake.address().port}` };
const child = spawn('node', ['scripts/serve.mjs', String(PORT)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...META,
  PGLITE_DIR: mkdtempSync(join(tmpdir(), 'arsh-meta-')), DATABASE_URL: '', SMTP_USER: '', SMTP_PASS: '', RESEND_API_KEY: '', SITE_URL: '', ADMIN_EMAIL: 'owner@test.local', ADMIN_PASSWORD: 'owner-pass-12345' } });
let browser;
const done = async (code) => { await browser?.close().catch(() => {}); child.kill(); fake.close(); process.exit(code); };
setTimeout(() => { console.error('gave up after 110 s'); done(1); }, 110000).unref();
try {
  await new Promise((r) => child.stdout.on('data', (d) => String(d).includes('ARSH →') && r()));
  const call = async (path, method = 'GET', body, headers = {}) => { const r = await fetch(B + path, { method, headers: { 'Content-Type': 'application/json', ...headers }, body: body && JSON.stringify(body), redirect: 'manual' }); return { r, b: await r.json().catch(() => null) }; };
  const login = await call('/api/admin/login', 'POST', { email: 'owner@test.local', password: 'owner-pass-12345' });
  const A = { cookie: login.r.headers.get('set-cookie').split(';')[0], 'X-Arsh-Admin': '1' };
  await call('/api/admin/launch', 'POST', { phase: 'open' }, A);
  await call('/api/admin/settings', 'PATCH', { shopOpen: true, paymentMethods: ['bank'] }, A);
  for (const it of JSON.parse(readFileSync(join(ROOT, 'server/seed/collection.json'), 'utf8')).items) {
    const r = await call('/api/admin/products', 'POST', { name: it.name, slug: it.slug, article: it.article, fit: it.fit, wash: it.wash, price: 0, edition_size: 25, image: it.image, status: 'active', variants: [{ size: '28', stock: 5 }, { size: '30', stock: 5 }] }, A);
    if (!r.r.ok) throw new Error(`${it.slug}: ${JSON.stringify(r.b)}`);
  }
  const testCookie = (await call('/test', 'GET', undefined, A)).r.headers.get('set-cookie').split(';')[0];

  // ---- browser: automation flag hidden, or Meta's script sends nothing at all
  browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', args: ['--disable-blink-features=AutomationControlled'] });
  const visit = async (opt = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: 'reduce', userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36' });
    await ctx.addCookies([{ name: 'arsh_test', value: testCookie.slice(testCookie.indexOf('=') + 1), url: B }]);
    const hits = [], errors = [];
    await ctx.route((u) => u.hostname !== 'localhost', async (route) => {
      const u = new URL(route.request().url());
      if (u.hostname === 'connect.facebook.net' && !opt.blocked) return route.continue();
      if (opt.blocked) return route.abort();
      if (u.pathname.startsWith('/tr')) {
        const raw = route.request().postData() || '';
        const p = new URLSearchParams(u.search), multi = [...raw.matchAll(/name="([^"]+)"\r\n\r\n([\s\S]*?)\r\n--/g)];
        if (multi.length) for (const m of multi) p.set(m[1], m[2]); else if (raw) for (const [k, v] of new URLSearchParams(raw)) p.set(k, v);
        const cd = {}; for (const [k, v] of p) { const m = /^cd\[(.+)\]$/.exec(k); if (m) cd[m[1]] = v; }
        if (p.get('ev')) hits.push({ ev: p.get('ev'), eid: p.get('eid'), cd, dl: p.get('dl') });
        return route.fulfill({ status: 200, contentType: 'image/gif', headers: { 'access-control-allow-origin': '*' }, body: '' });
      }
      return route.abort();
    });
    const page = await ctx.newPage(); page.on('pageerror', (e) => errors.push(e.message));
    return { ctx, page, hits, errors, of: (ev) => hits.filter((h) => h.ev === ev) };
  };
  const until = async (fn, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await fn()) return true; await wait(100); } return false; };
  const ids = (h) => JSON.parse(h.cd.content_ids);
  const base = (h) => h.cd.currency === 'PKR' && h.cd.content_type === 'product';

  const buy = async () => {
    const s = await visit(), { page, of } = s;
    await page.goto(`${B}/collection?utm_source=ig&utm_campaign=comet%20one&p=araz`);
    ok('?p=araz opens Araz on load', await until(() => page.locator('#detail[open]').count()) && (await page.locator('#detail-name').textContent()) === 'Araz');
    await until(() => of('ViewContent').length); await wait(800);
    ok('one PageView and one ViewContent on the ad link', of('PageView').length === 1 && of('ViewContent').length === 1, s.hits.map((h) => h.ev));
    await page.click('#detail-close');
    const q = () => new URL(page.url()).searchParams;
    await until(() => !q().has('p'), 2000);
    ok('closing removes p and keeps utm', !q().has('p') && q().get('utm_source') === 'ig' && q().get('utm_campaign') === 'comet one', page.url());
    await page.locator('.card__btn', { hasText: 'Hiraeth' }).click();
    ok('clicking a card sets p and keeps utm', q().get('p') === 'hiraeth' && q().get('utm_source') === 'ig', page.url());
    await wait(1200);
    ok('changing the address adds no PageView', of('PageView').length === 1, of('PageView').length);
    ok('the pixel script really wraps replaceState here', await page.evaluate(() => Object.hasOwn(history, 'replaceState')));
    await page.click('#detail-add'); await wait(400);
    ok('no AddToCart before a size is chosen', of('AddToCart').length === 0);
    await page.locator('#detail-sizes label').first().click();
    await page.click('#detail-add');
    await until(() => of('AddToCart').length); await wait(500);
    const a = of('AddToCart');
    ok('AddToCart once: slug, name, price, quantity', a.length === 1 && base(a[0]) && eq(ids(a[0]), ['hiraeth']) && a[0].cd.content_name === 'Hiraeth' && a[0].cd.value === '1000' && a[0].cd.num_items === '1', a);
    ok('adding to the bag closes the panel and clears p', !q().has('p'));
    await page.locator('.bag__qty button').nth(1).click();
    await until(() => of('AddToCart').length > 1);
    ok('+ in the bag counts as one more AddToCart', of('AddToCart').length === 2);
    await page.goto(`${B}/checkout`);
    await until(() => of('InitiateCheckout').length);
    await page.selectOption('#f-country', 'Pakistan'); await page.evaluate(() => document.querySelector('#f-country').dispatchEvent(new Event('change', { bubbles: true }))); await wait(600);
    const i = of('InitiateCheckout');
    ok('InitiateCheckout once: slugs, items, subtotal', i.length === 1 && base(i[0]) && eq(ids(i[0]), ['hiraeth']) && i[0].cd.num_items === '2' && i[0].cd.value === '2000', i);
    for (const [k, v] of Object.entries({ name: 'Meta Test', email: 'Meta.Test@Example.com', phone: '0300 1234567', line1: '1 Test Street', city: 'Lahore' })) await page.fill(`#checkout [name=${k}]`, v);
    let fail = true;
    await page.route('**/api/orders', (r) => (fail ? (fail = false, r.fulfill({ status: 500, json: { error: 'boom' } })) : r.continue()));
    await page.click('#place'); await until(async () => (await page.locator('#checkout-status').textContent()) === 'boom');
    await page.click('#place'); await page.waitForURL(/\/order\?/);
    await until(() => of('Purchase').length); await wait(800);
    const p = of('AddPaymentInfo');
    ok('AddPaymentInfo once, even after a failed try', p.length === 1 && base(p[0]) && p[0].cd.value === '2000' && p[0].cd.payment_method === 'bank', p);
    const number = q().get('n'), token = q().get('t'), total = (await call(`/api/orders/lookup?n=${number}&t=${token}`)).b.total;
    const b = of('Purchase');
    ok('Purchase once: order total, items, order number as event id', b.length === 1 && base(b[0]) && b[0].cd.value === String(total) && eq(ids(b[0]), ['hiraeth']) && b[0].cd.num_items === '2' && b[0].cd.order_id === number && b[0].eid === number, b);
    await page.goto(`${B}/order?n=${number}&t=${token}&new=1`); await page.waitForSelector('#order-view:not([hidden])'); await wait(1200);
    ok('opening the thank-you link again does not repeat it', of('Purchase').length === 1);
    ok('no page errors', !s.errors.length, s.errors);
    return { number, token, total };
  };

  const order = (extra = {}) => ({ paymentMethod: 'bank', items: [{ variantId: extra.variantId, quantity: 1 }], customer: { name: 'Api Test', email: 'api@example.com', phone: '+92 300 7654321', address: { line1: '1 Road', city: 'Lahore', country: 'Pakistan' } } });
  const back = async () => { // coming back from Safepay, and an ordinary visit
    const shop = (await call('/api/shop', 'GET', undefined, { cookie: testCookie })).b;
    const v = shop.products.find((p) => p.slug === 'mehr').variants[0].id;
    const mk = async () => (await call('/api/orders', 'POST', order({ variantId: v }), { cookie: testCookie })).b;
    const [one, two, three] = [await mk(), await mk(), await mk()];
    const s = await visit();
    const go = async (o, extra) => { await s.page.goto(`${B}/order?n=${o.number}&t=${o.token}${extra}`); await s.page.waitForSelector('#order-view:not([hidden])'); await wait(1000); };
    await go(one, ''); await go(two, '&payment=cancelled');
    ok('no Purchase on an ordinary visit or a cancelled card payment', s.of('Purchase').length === 0);
    await go(three, '&payment=pending');
    ok('Purchase when back from Safepay', s.of('Purchase').length === 1 && s.of('Purchase')[0].eid === three.number);
  };
  const blocked = async () => {
    const s = await visit({ blocked: true });
    await s.page.route('**/js/pixel.js', (r) => r.abort());
    await s.page.goto(`${B}/collection?p=mehr`); await s.page.waitForSelector('#detail[open]');
    await s.page.locator('#detail-sizes label').first().click(); await s.page.click('#detail-add'); await s.page.waitForSelector('.bag[open]');
    await s.page.goto(`${B}/collection?p=nope`); await s.page.waitForSelector('.card'); await wait(300);
    ok('shop works with the pixel blocked; unknown p is ignored', !s.errors.length && !(await s.page.locator('#detail[open]').count()), s.errors);
  };
  const [bought] = await Promise.all([buy(), back(), blocked()]);

  // ---- marking paid in the admin
  const row = (await call(`/api/admin/orders?q=${bought.number}`, 'GET', undefined, A)).b.orders[0];
  let d = (await call(`/api/admin/orders/${row.id}`, 'PATCH', { paymentStatus: 'paid' }, A)).b;
  const g = capi.got[0];
  ok('marking paid sends one server Purchase with the same event id', capi.got.length === 1 && g.ev.event_name === 'Purchase' && g.ev.event_id === bought.number && g.url === '/v27.0/4739197586321822/events', g);
  ok('server value, currency and items match the browser', g.ev.custom_data.value === bought.total && g.ev.custom_data.currency === 'PKR' && eq(g.ev.custom_data.content_ids, ['hiraeth']) && g.ev.custom_data.num_items === 2, g.ev);
  ok('email and phone are hashed, nothing readable is sent', g.ev.user_data.em[0] === sha('meta.test@example.com') && g.ev.user_data.ph[0] === sha('923001234567') && !/example\.com|1234567|Meta Test/.test(JSON.stringify(g.ev)), g.ev.user_data);
  ok('browser string sent, order link token is not', /Chrome\/140/.test(g.ev.user_data.client_user_agent) && !JSON.stringify(g.ev).includes(bought.token));
  ok('test order carries the test code; history says sent', g.code === 'TEST1' && d.events.some((e) => e.message === 'Meta: purchase sent'), d.events);
  await call(`/api/admin/orders/${row.id}`, 'PATCH', { note: 'x' }, A);
  ok('other edits send nothing', capi.got.length === 1);
  capi.fail = true;
  await call(`/api/admin/orders/${row.id}`, 'PATCH', { paymentStatus: 'unpaid' }, A);
  d = (await call(`/api/admin/orders/${row.id}`, 'PATCH', { paymentStatus: 'paid' }, A)).b;
  ok('Meta refusing does not stop the order being marked paid, and the token is not shown', d.order.payment_status === 'paid' && d.events.some((e) => /Meta: not sent \(Invalid token …\)/.test(e.message)) && !JSON.stringify(d.events).includes('secret-token'), d.events);
  capi.fail = false;

  // ---- the rules, directly
  Object.assign(process.env, META); capi.got = [];
  const o = { number: 'ARSH-1', email: 'a@b.co', phone: '+44 20 7946 0000', address: { country: 'United Kingdom' }, total: 5, created_at: new Date(), user_agent: 'UA', is_test: false };
  ok('a real order is sent without the test code', await sendPurchase(o, [], B) === 'Meta: purchase sent' && capi.got[0].code === null);
  ok('older than 48 hours: not sent', /48 hours/.test(await sendPurchase({ ...o, created_at: new Date(Date.now() - 49 * 3600e3) }, [], B)) && capi.got.length === 1);
  ok('order without a browser string: not sent', /before this was set up/.test(await sendPurchase({ ...o, user_agent: '' }, [], B)) && capi.got.length === 1);
  delete process.env.META_CAPI_TEST_CODE;
  ok('test order without a test code: not sent', /test order/.test(await sendPurchase({ ...o, is_test: true }, [], B)) && capi.got.length === 1);
  delete process.env.META_CAPI_TOKEN;
  ok('no token: off', await sendPurchase(o, [], B) === null && capi.got.length === 1);
  const ph = [metaPhone('0300 1234567'), metaPhone('+92 300 1234567'), metaPhone('0092-300-1234567'), metaPhone('923001234567'), metaPhone('3001234567'), metaPhone('+44 20 7946 0000', 'United Kingdom'), metaPhone('020 7946 0000', 'United Kingdom')];
  ok('phone numbers get their country code', eq(ph, [...Array(5).fill('923001234567'), '442079460000', '']), ph);
} catch (err) { ok('test run finished', false, err.stack); }
for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.pass ? '' : `  (${r.detail.slice(0, 700)})`}`);
console.log(`\n${results.filter((r) => r.pass).length}/${results.length} passed`);
await done(results.every((r) => r.pass) ? 0 : 1);
