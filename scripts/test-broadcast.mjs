// Emailing a large waitlist: batches, slow mail server, provider limit, resuming without duplicates. No real email is sent.
//   node scripts/test-broadcast.mjs
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
process.env.PGLITE_DIR = mkdtempSync(join(tmpdir(), 'arsh-bc-'));
for (const k of ['DATABASE_URL', 'SMTP_USER', 'SMTP_PASS', 'SMTP_HOST', 'RESEND_API_KEY']) delete process.env[k];
const { q, one } = await import('../server/db.js');
const { sendBroadcast } = await import('../server/waitlist.js');
const { waitlistBroadcast, isSendLimit } = await import('../server/email.js');
let bad = 0;
const ok = (n, p, d = '') => { console.log(p ? 'PASS' : 'FAIL', n, p ? '' : JSON.stringify(d)); if (!p) bad++; };
await q("INSERT INTO waitlist (name, email) SELECT 'P' || g, 'p' || g || '@test.local' FROM generate_series(1, 400) g");
const inbox = new Map();
let cap = 160, delay = 0;
const send = async (m) => {
  if (delay) await new Promise((r) => setTimeout(r, delay));
  let status = 'sent';
  if (m.to === 'p5@test.local') status = 'failed 550 5.1.1 no such user';
  else if (inbox.size >= cap) status = 'failed Message failed: 550-5.4.5 Daily user sending limit exceeded';
  else inbox.set(m.to, (inbox.get(m.to) || 0) + 1);
  await q('INSERT INTO email_log (recipient, subject, body, status) VALUES ($1, $2, $3, $4)', [m.to, m.subject, m.text, status]);
  return status;
};
const msg = { subject: 'Hello there', message: 'A message for the list.', audience: 'waiting', base: 'http://x' };
const run = async (id, extra = {}) => { const skip = []; let r, sent = 0, calls = 0; do { r = await sendBroadcast({ ...msg, id, skip, ...extra }, send, waitlistBroadcast, isSendLimit); skip.push(...r.failedIds); sent += r.sent; calls++; } while (r.remaining && !r.limited && calls < 60); return { ...r, sent, calls, skip }; };
const a = await run('first1');
ok('stops at the provider limit and says so', a.sent === 160 && a.limited && /sending limit/.test(a.error), a);
const dry = await sendBroadcast({ ...msg, id: 'second', dryRun: true }, send, waitlistBroadcast);
ok('after a page reload the count leaves out those already reached', dry.count === 240 && dry.already === 160, dry);
cap = 1000;
const b = await run('second');
ok('resuming reaches everyone else', b.sent === 239 && b.remaining === 0 && inbox.size === 399, b);
ok('one bad address does not block the rest', b.skip.length === 1, b.skip);
ok('nobody gets it twice', [...inbox.values()].every((n) => n === 1));
inbox.clear(); msg.subject = 'Another one'; delay = 30;
const t = Date.now(); const s = await sendBroadcast({ ...msg, id: 'slow11', budget: 300 }, send, waitlistBroadcast, isSendLimit);
ok('a slow mail server: the call ends in time and reports what is left', Date.now() - t < 1500 && s.sent > 0 && s.sent < 40 && s.remaining > 350, s);
delay = 0; msg.subject = '{name}, 100% yours'; await run('named1');
const n2 = await sendBroadcast({ ...msg, id: 'named2', dryRun: true }, send, waitlistBroadcast);
ok('subjects with {name} are recognised too', n2.count === 1 && n2.already === 399, n2);
ok('waiting list total', (await one('SELECT count(*)::int n FROM waitlist')).n === 400);

// People who have not ordered: buyers are left out; cancelled and test orders do not count as buying.
const buy = (n, email, status, test) => q(`INSERT INTO orders (number, status, payment_method, name, email, phone, address, certificate_name, subtotal, shipping, total, is_test) VALUES ($1, $2, 'bank', 'P', $3, '0300', '{}', 'P', 1, 0, 1, $4)`, [n, status, email, test]);
await buy('A1', 'P1@test.local', 'pending', false); await buy('A2', 'p2@test.local', 'cancelled', false); await buy('A3', 'p3@test.local', 'pending', true);
await q("UPDATE waitlist SET status = 'invited' WHERE email = 'p4@test.local'");
inbox.clear(); msg.subject = 'What stopped you?'; msg.audience = 'noorder';
const nd = await sendBroadcast({ ...msg, id: 'noord1', dryRun: true }, send, waitlistBroadcast);
ok('people who have not ordered: everyone but the buyer', nd.count === 399, nd);
const few = await sendBroadcast({ ...msg, id: 'noord1', limit: 7 }, send, waitlistBroadcast, isSendLimit);
ok('a small first batch sends only that many', few.sent + few.failed === 7 && inbox.size === few.sent, few);
await run('noord2');
ok('the buyer is never written to, the others once', !inbox.has('p1@test.local') && !inbox.has('P1@test.local') && inbox.has('p2@test.local') && inbox.has('p3@test.local') && inbox.has('p4@test.local') && inbox.size === 398 && [...inbox.values()].every((n) => n === 1), inbox.size);
const note = waitlistBroadcast({ email: 'a@b.co', name: 'Sara Khan' }, { subject: '{name}, a question', message: 'Hi {name},\n\nHello.\n\nHammad', plain: true });
ok('personal note: plain words, first name, way out, no design', !note.html && note.subject === 'Sara, a question' && note.text.startsWith('Hi Sara,\n\nHello.\n\nHammad') && /reply and say so/.test(note.text) && !/— ARSH/.test(note.text), note);
process.exit(bad ? 1 : 0);
