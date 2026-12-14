// Safepay checkout, end to end against a stand-in Safepay (no network, no real keys):
// session + passport → checkout URL, return page re-checks the tracker, webhook signature, retry, failure undo.
//   node scripts/test-safepay.mjs
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---- stand-in Safepay
const mock = { paid: new Set(), sessions: [], passports: 0, down: false, n: 0 };
const fake = createServer(async (req, res) => {
  let body = ''; for await (const c of req) body += c;
  const json = (code, o) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (req.headers['x-sfpy-merchant-secret'] !== 'test-secret') return json(401, { status: { errors: ['unauthorized'] } });
  if (mock.down) return json(500, { status: { errors: ['down'] } });
  if (req.method === 'POST' && req.url === '/order/payments/v3/') {
    const b = JSON.parse(body); const token = `track_${++mock.n}`;
    mock.sessions.push({ ...b, token });
    return json(200, { data: { tracker: { token, state: 'TRACKER_STARTED' } }, status: { message: 'success' } });
  }
  if (req.method === 'POST' && req.url === '/client/passport/v1/token') { mock.passports++; return json(200, { data: 'tbt_test' }); }
  const m = req.url.match(/^\/reporter\/api\/v1\/payments\/(.+)$/);
  if (req.method === 'GET' && m) return json(200, { data: { tracker: { token: m[1], state: mock.paid.has(m[1]) ? 'TRACKER_ENDED' : 'TRACKER_STARTED' } } });
  json(404, {});
}).listen(0);
await new Promise((r) => fake.once('listening', r));

Object.assign(process.env, {
  PGLITE_DIR: mkdtempSync(join(tmpdir(), 'arsh-safepay-')), SAFEPAY_ENV: 'sandbox', SAFEPAY_API_KEY: 'sec_test', SAFEPAY_SECRET_KEY: 'test-secret',
  SAFEPAY_WEBHOOK_SECRET: 'whsec_test', SAFEPAY_API_BASE: `http://localhost:${fake.address().port}`, ADMIN_EMAIL: 'owner@test.local', ADMIN_PASSWORD: 'owner-pass-12345',
});
delete process.env.VERCEL;
const { handle } = await import('../server/api.js');
const { q, one } = await import('../server/db.js');
const { seedCatalogue } = await import('../server/cli.js');
await seedCatalogue();

const site = createServer((req, res) => handle(req, res)).listen(0);
await new Promise((r) => site.once('listening', r));
const B = `http://localhost:${site.address().port}`;
const results = [];
const ok = (name, pass, detail = '') => results.push({ name, pass: !!pass, detail });
const call = async (path, opt = {}) => {
  const r = await fetch(B + path, { redirect: 'manual', ...opt, headers: { 'Content-Type': 'application/json', ...(opt.headers || {}) } });
  const t = await r.text(); let b = t; try { b = JSON.parse(t); } catch { /* text */ }
  return { r, b };
};

const login = await call('/api/admin/login', { method: 'POST', body: JSON.stringify({ email: 'owner@test.local', password: 'owner-pass-12345' }) });
const A = { cookie: login.r.headers.get('set-cookie').split(';')[0], 'X-Arsh-Admin': '1' };
await call('/api/admin/launch', { method: 'POST', headers: A, body: JSON.stringify({ phase: 'open' }) });
await call('/api/admin/settings', { method: 'PATCH', headers: A, body: JSON.stringify({ shopOpen: true, paymentMethods: ['cod', 'safepay'] }) });

const shop = (await call('/api/shop')).b;
ok('shop lists Safepay when keys are set and it is ticked', shop.paymentMethods.includes('safepay'), shop.paymentMethods);
const variant = shop.products[0].variants.find((v) => v.available);
const stockOf = async () => (await one('SELECT stock FROM variants WHERE id = $1', [variant.id])).stock;
const stock0 = await stockOf();
const orderBody = (pm = 'safepay') => JSON.stringify({ paymentMethod: pm, items: [{ variantId: variant.id, quantity: 1 }],
  customer: { name: 'Pay Tester', email: 'pay@example.com', phone: '+92 300 1234567', address: { line1: 'House 1, Gulberg', city: 'Lahore' } } });

// 1. place a Safepay order
const placed = await call('/api/orders', { method: 'POST', body: orderBody() });
const o = placed.b;
const url = new URL(o.redirect || 'http://x');
const sess = mock.sessions.at(-1);
ok('order placed, answer carries the Safepay redirect', placed.r.status === 200 && o.paymentMethod === 'safepay' && /\/embedded\//.test(o.redirect), JSON.stringify(o).slice(0, 200));
ok('checkout URL has tracker, tbt, sandbox environment, hosted source', url.searchParams.get('tracker') === sess.token && url.searchParams.get('tbt') === 'tbt_test' && url.searchParams.get('environment') === 'sandbox' && url.searchParams.get('source') === 'hosted', url.search);
ok('return and cancel URLs carry the order in the path', /\/api\/safepay\/return\/ARSH-\d+\/[\w-]+$/.test(url.searchParams.get('redirect_url')) && /\/api\/safepay\/cancel\//.test(url.searchParams.get('cancel_url')), url.searchParams.get('redirect_url'));
const row = await one('SELECT * FROM orders WHERE number = $1', [o.number]);
ok('session amount is the order total in paisa', sess.amount === row.total * 100 && sess.currency === 'PKR' && sess.metadata.order_id === o.number, `${sess.amount} vs ${row.total}`);
ok('order saved unpaid with its tracker', row.payment_status === 'unpaid' && row.payment_method === 'safepay' && row.safepay_tracker === sess.token);
ok('no order email before payment', !(await one("SELECT 1 FROM email_log WHERE subject LIKE $1", [`%${o.number}%`])));

// 2. back from Safepay before Safepay says paid → pending, still unpaid
const ret = new URL(url.searchParams.get('redirect_url'));
let back = await call(`${ret.pathname}?tracker=${sess.token}`);
ok('return without payment → order page, payment=pending', back.r.status === 302 && /payment=pending/.test(back.r.headers.get('location')), back.r.headers.get('location'));
ok('a forged ?tracker on the return does not mark it paid', (await one('SELECT payment_status FROM orders WHERE number = $1', [o.number])).payment_status === 'unpaid');

// 3. order page offers "pay by card"
const look = (await call(`/api/orders/lookup?n=${o.number}&t=${o.token}`)).b;
ok('order page can retry card payment', look.canPayByCard === true && look.paymentMethod === 'safepay');

// 4. Safepay says paid → return marks it paid and sends the emails once
mock.paid.add(sess.token);
back = await call(`${ret.pathname}?tracker=${sess.token}`);
const paidRow = await one('SELECT * FROM orders WHERE number = $1', [o.number]);
ok('return after payment → order page, order paid', /new=1/.test(back.r.headers.get('location')) && paidRow.payment_status === 'paid', back.r.headers.get('location'));
const mails = (await one("SELECT count(*)::int AS n FROM email_log WHERE subject LIKE $1", [`%${o.number}%`])).n;
ok('confirmation email sent once payment is confirmed', mails >= 1, mails);
await call(`${ret.pathname}?tracker=${sess.token}`);
ok('coming back twice sends no second email', (await one("SELECT count(*)::int AS n FROM email_log WHERE subject LIKE $1", [`%${o.number}%`])).n === mails);
ok('a wrong token on the return is refused', (await call(`/api/safepay/return/${o.number}/wrong-token`)).r.status === 404);

// 5. webhook: bad signature refused, good one marks a second order paid
const second = (await call('/api/orders', { method: 'POST', body: orderBody() })).b;
const tr2 = mock.sessions.at(-1).token;
const event = JSON.stringify({ type: 'payment.succeeded', version: '2.0.0', data: { tracker: tr2, state: 'PAID', amount: 0, currency: 'PKR', metadata: { order_id: second.number, source: 'hosted' } } });
const sig = createHmac('sha512', 'whsec_test').update(event).digest('hex');
const bad = await call('/api/safepay/webhook', { method: 'POST', body: event, headers: { 'X-SFPY-SIGNATURE': 'deadbeef' } });
ok('webhook with a bad signature → 401', bad.r.status === 401, bad.r.status);
const early = await call('/api/safepay/webhook', { method: 'POST', body: event, headers: { 'X-SFPY-SIGNATURE': sig } });
ok('signed webhook while Safepay still says unpaid → acknowledged, not paid', early.r.status === 200 && (await one('SELECT payment_status FROM orders WHERE number = $1', [second.number])).payment_status === 'unpaid');
mock.paid.add(tr2);
const good = await call('/api/safepay/webhook', { method: 'POST', body: event, headers: { 'X-SFPY-SIGNATURE': sig } });
ok('signed webhook after payment → order paid', good.r.status === 200 && (await one('SELECT payment_status FROM orders WHERE number = $1', [second.number])).payment_status === 'paid', good.r.status);

// 6. retry button: new session for an unpaid order
const third = (await call('/api/orders', { method: 'POST', body: orderBody() })).b;
const retry = await call('/api/safepay/pay', { method: 'POST', body: JSON.stringify({ number: third.number, token: third.token }) });
ok('retry starts a new Safepay session', retry.r.status === 200 && /tracker=track_/.test(retry.b.redirect) && (await one('SELECT safepay_tracker FROM orders WHERE number = $1', [third.number])).safepay_tracker === mock.sessions.at(-1).token);
ok('retry with a wrong token is refused', (await call('/api/safepay/pay', { method: 'POST', body: JSON.stringify({ number: third.number, token: 'nope' }) })).r.status === 404);

// 7. Safepay down → clear error, nothing kept, stock back
const before = await stockOf();
const count = (await one('SELECT count(*)::int AS n FROM orders')).n;
mock.down = true;
const fail = await call('/api/orders', { method: 'POST', body: orderBody() });
mock.down = false;
ok('Safepay down → 502 with a plain message', fail.r.status === 502 && /Nothing was charged/.test(fail.b.error), fail.b.error);
ok('…and the half-made order is removed, stock restored', (await one('SELECT count(*)::int AS n FROM orders')).n === count && await stockOf() === before);
ok('stock went down only for the three kept orders', stock0 - await stockOf() === 3, `${stock0} → ${await stockOf()}`);

// 8. cash on delivery still works as before
const cod = await call('/api/orders', { method: 'POST', body: orderBody('cod') });
ok('cash on delivery unchanged (no redirect)', cod.r.status === 200 && !cod.b.redirect && cod.b.paymentMethod === 'cod');

// 9. keys removed → Safepay disappears and is refused
delete process.env.SAFEPAY_API_KEY;
const shop2 = (await call('/api/shop')).b;
const refused = await call('/api/orders', { method: 'POST', body: orderBody() });
ok('without keys, Safepay is hidden and refused', !shop2.paymentMethods.includes('safepay') && refused.r.status === 400, `${shop2.paymentMethods} ${refused.r.status}`);

for (const r of results) console.log(`${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.pass ? '' : `  (${r.detail})`}`);
console.log(`\n${results.filter((r) => r.pass).length}/${results.length} passed`);
site.close(); fake.close();
process.exit(results.every((r) => r.pass) ? 0 : 1);
