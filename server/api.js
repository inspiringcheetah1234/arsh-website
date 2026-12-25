// All API routes. One handler serves Vercel (api/index.js) and the local dev server (scripts/serve.mjs).

import { Router, HttpError, send, readBody, bad, str, int, EMAIL } from './http.js';
import { all, one, q } from './db.js';
import { requireAdmin, currentAdmin, verifyPassword, hashPassword, sessionCookie, clearCookie, throttle, clearThrottle } from './auth.js';
import { getSettings, saveSettings, siteUrl, DEFAULTS, dispatchLabel } from './settings.js';
import { PREVIEW_COOKIE, EARLY_COOKIE, TEST_COOKIE, TEST_PRICE, PHASES, viewerState, earlyMember, earlyCookieValue, testCookieValue } from './launch.js';
import { timingSafeEqual } from 'node:crypto';
import { runReminders } from './reminders.js';
import { listProducts, publicProduct, createProduct, updateProduct } from './products.js';
import { createOrder, lookupOrder, adminOrder, listOrders, updateOrder, dashboard, orderToken, deleteTestOrders, orderByToken, setSafepayTracker, markSafepayPaid, abandonOrder, addOrderEvent } from './orders.js';
import { sendPurchase } from './meta.js';
import { safepayConfigured, safepayEnv, startCheckout, trackerStatus, verifyWebhook } from './safepay.js';
import {
  createBatch, listBatches, batchPieces, batchSheet, batchCsv, publicPiece, adminPiece,
  assignPiece, unassignPiece, voidPiece, parseCode, qrSvg, pieceUrl, BATCH_SIZE,
} from './pieces.js';
import { readRaw, uploadImage, updateImage, reorderImages, deleteImage, listImages } from './images.js';
import { storageKind } from './storage.js';
import { sendEmail, orderConfirmation, orderShipped, newOrderAlert, waitlistWelcome, waitlistInvite, waitlistAlert, waitlistDataBank, waitlistDataBankExport, waitlistBroadcast, withBulkSender, isSendLimit } from './email.js';
import { waitlistClosed, joinWaitlist, listWaitlist, updateEntry, deleteEntry, inviteEntries, waitlistCsv, resetWaitlist, sendBroadcast } from './waitlist.js';

const r = new Router();
const raw = (body, type, headers = {}) => ({ __raw: true, body, type, headers });

// ------------------------------------------------------------------ public
r.get('/api/shop', async (req) => {
  const s = await getSettings();
  const v = viewerState(req, s);
  // Locked (waitlist / early access without a waitlist email): no prices leave the server.
  let products = (await listProducts()).map(publicProduct).map((p) => (v.unlocked ? p : { ...p, price: null }));
  // Test mode: every piece and size can be ordered; pieces without a price use the test price.
  if (v.test) products = products.map((p) => ({ ...p, price: p.price ?? TEST_PRICE, priceSoon: false, variants: p.variants.map((x) => ({ ...x, available: true, low: false })) }));
  return {
    __headers: { 'Cache-Control': 'no-store' }, phase: v.phase, locked: v.locked, test: v.test, shopOpen: v.canBuy, currency: s.currency, shippingFlat: s.shippingFlat, shippingIntl: s.shippingIntl, dispatch: dispatchLabel(s), freeShippingOver: s.freeShippingOver,
    paymentMethods: s.paymentMethods.filter((m) => m !== 'safepay' || safepayConfigured()), products,
  };
});

r.post('/api/orders', async (req) => {
  const settings = await getSettings();
  const v = viewerState(req, settings);
  if (!v.canBuy) throw new HttpError(403, 'Ordering is not open to you yet');
  const base = siteUrl(settings, req);
  const body = await readBody(req);
  if (body.paymentMethod === 'safepay' && !safepayConfigured()) throw bad('Card payment is not available right now. Please choose another method.');
  const { order, items } = await createOrder(body, settings, { test: v.test, userAgent: req.headers['user-agent'] });
  const mark = (m) => (v.test ? { ...m, subject: `[TEST] ${m.subject}` } : m);
  // Card or wallet: send the customer to Safepay. Emails go out once the payment is confirmed (return page or webhook).
  if (order.payment_method === 'safepay') {
    let pay;
    try { pay = await safepaySession(order, base); }
    catch (err) {
      console.error('[safepay]', err.message);
      await abandonOrder(order.id);
      throw new HttpError(502, 'Card payment could not be started. Nothing was charged. Please try again or choose another method.');
    }
    return { number: order.number, token: orderToken(order.number), total: order.total, paymentMethod: 'safepay', redirect: pay.url };
  }
  await sendEmail(mark(orderConfirmation(order, items, settings, base)));
  if (settings.notifyEmail) await sendEmail(mark(newOrderAlert(order, settings.notifyEmail, base)));
  return { number: order.number, token: orderToken(order.number), total: order.total, paymentMethod: order.payment_method,
    bankDetails: order.payment_method === 'bank' ? settings.bankDetails : null };
});

r.get('/api/orders/lookup', async (req, { query }) => {
  const settings = await getSettings();
  const o = await lookupOrder({ number: query.get('n'), email: query.get('email'), token: query.get('t') }, siteUrl(settings, req));
  if (o.paymentMethod === 'bank') o.bankDetails = settings.bankDetails;
  return o;
});

r.get('/api/pieces/:code', async (req, { params }) => publicPiece(parseCode(params.code), await getSettings()));

// Waitlist. /api/access is the old name for the same thing, kept so older pages keep working.
const joinHandler = async (req) => {
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || '';
  throttle(`waitlist|${ip}`, 20);
  const result = await joinWaitlist(await readBody(req));
  if (result.honeypot) return { ok: true, status: 'joined' };
  if (!result.created) return { ok: true, status: 'already' };
  const settings = await getSettings();
  const base = siteUrl(settings, req);
  await sendEmail(waitlistWelcome(result.entry, { launchAt: settings.launchAt, base }));
  if (settings.notifyEmail) await sendEmail(waitlistAlert(result.entry, settings.notifyEmail, base));
  if (settings.dataBankEmail && settings.dataBankAuto) await sendEmail(waitlistDataBank(result.entry, settings.dataBankEmail));
  return { ok: true, status: 'joined', number: result.entry.number, name: result.entry.name };
};
r.post('/api/waitlist', joinHandler);
r.post('/api/access', joinHandler);

// Launch time for the live countdown on /waitlist (server time included so a wrong clock on the visitor's device does not matter).
r.get('/api/launch', async (req) => {
  const s = await getSettings();
  const v = viewerState(req, s);
  return { __headers: { 'Cache-Control': 'no-store' }, launchAt: s.launchAt || null, now: Date.now(), phase: v.phase, gated: v.gated, locked: v.locked, test: v.test, waitlistClosed: waitlistClosed() };
});

// Early access: a waitlist member types their email and gets a cookie that unlocks prices and ordering.
r.post('/api/early-access', async (req) => {
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || '';
  throttle(`early|${ip}`, 15);
  const s = await getSettings();
  const v = viewerState(req, s);
  if (v.phase === 'open') return { ok: true };
  if (v.phase !== 'early') throw new HttpError(403, 'Early access has not opened yet');
  const email = str((await readBody(req)).email, { min: 3, max: 200, name: 'Email' }).toLowerCase();
  if (!EMAIL.test(email)) throw bad('Please enter a valid email address');
  const m = await earlyMember(email, s);
  if (m === 'unknown') throw new HttpError(404, 'That email is not on the waitlist. Early access is for waitlist members only.');
  if (m === 'late') throw new HttpError(403, 'You joined after early access opened. You will be able to order when the collection opens to everyone.');
  const secure = process.env.VERCEL || process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return { ok: true, __headers: { 'Set-Cookie': `${EARLY_COOKIE}=${earlyCookieValue(email)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=7776000${secure}` } };
});

// Pre-launch preview: /api/preview?key=<PREVIEW_KEY> lets the owner past the waitlist phase (see server/launch.js).
r.get('/api/preview', async (req, { query }) => {
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || '';
  throttle(`preview|${ip}`, 10);
  const want = Buffer.from(process.env.PREVIEW_KEY || '');
  const got = Buffer.from(query.get('key') || '');
  if (want.length < 8 || got.length !== want.length || !timingSafeEqual(want, got)) throw new HttpError(404, 'Not found');
  const secure = process.env.VERCEL || process.env.NODE_ENV === 'production' ? '; Secure' : '';
  return { __redirect: '/', __headers: { 'Set-Cookie': `${PREVIEW_COOKIE}=1; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000${secure}` } };
});

// ------------------------------------------------------------------ Safepay (see server/safepay.js)
async function safepaySession(order, base) {
  const t = orderToken(order.number);
  const pay = await startCheckout({
    order,
    // Order number and token live in the path, so whatever Safepay appends (?tracker=…) cannot corrupt them.
    returnUrl: `${base}/api/safepay/return/${encodeURIComponent(order.number)}/${t}`,
    cancelUrl: `${base}/api/safepay/cancel/${encodeURIComponent(order.number)}/${t}`,
  });
  await setSafepayTracker(order.id, pay.tracker);
  return pay;
}

async function safepayPaid(number, tracker, actor, req) {
  const done = await markSafepayPaid({ number, tracker, actor });
  if (done?.changed) {
    const settings = await getSettings();
    const base = siteUrl(settings, req);
    const mark = (m) => (done.order.is_test ? { ...m, subject: `[TEST] ${m.subject}` } : m);
    await sendEmail(mark(orderConfirmation(done.order, done.items, settings, base)));
    if (settings.notifyEmail) await sendEmail(mark(newOrderAlert(done.order, settings.notifyEmail, base)));
  }
  return done;
}

// "Pay by card" on the order page (an unpaid Safepay order, or one whose payment was cancelled).
r.post('/api/safepay/pay', async (req) => {
  if (!safepayConfigured()) throw bad('Card payment is not available right now.');
  const b = await readBody(req);
  const order = await orderByToken(b.number, b.token);
  if (!order || order.payment_method !== 'safepay') throw new HttpError(404, 'Order not found');
  if (order.payment_status === 'paid') throw bad('This order is already paid.');
  if (order.status === 'cancelled') throw bad('This order was cancelled.');
  const pay = await safepaySession(order, siteUrl(await getSettings(), req));
  return { redirect: pay.url };
});

// The customer comes back from Safepay. Never trusted on its own: the server asks Safepay whether the tracker is paid.
r.get('/api/safepay/return/:number/:token', async (req, { params, query }) => {
  const order = await orderByToken(params.number, params.token);
  if (!order) throw new HttpError(404, 'Order not found');
  const back = `/order?n=${encodeURIComponent(order.number)}&t=${encodeURIComponent(params.token)}`;
  const tracker = order.safepay_tracker || query.get('tracker') || '';
  if (order.payment_status === 'paid') return { __redirect: `${back}&new=1` };
  try {
    const st = tracker ? await trackerStatus(tracker) : { paid: false };
    if (st.paid && await safepayPaid(order.number, tracker, 'safepay', req)) return { __redirect: `${back}&new=1` };
  } catch (err) { console.error('[safepay] return check', err.message); }
  return { __redirect: `${back}&payment=pending` };
});

r.get('/api/safepay/cancel/:number/:token', async (req, { params }) => {
  const order = await orderByToken(params.number, params.token);
  if (!order) throw new HttpError(404, 'Order not found');
  return { __redirect: `/order?n=${encodeURIComponent(order.number)}&t=${encodeURIComponent(params.token)}&payment=cancelled` };
});

// Safepay → us. Signature checked (X-SFPY-SIGNATURE); a paid order is then re-checked with Safepay before it counts.
r.post('/api/safepay/webhook', async (req) => {
  const raw = await rawBody(req);
  if (!verifyWebhook(raw, req.headers['x-sfpy-signature'])) throw new HttpError(401, 'Bad signature');
  let event = {};
  try { event = JSON.parse(raw.toString('utf8')); } catch { throw bad('Invalid JSON'); }
  const d = event.data || {};
  const number = d.metadata?.order_id?.value ?? d.metadata?.order_id;
  if (event.type === 'payment.succeeded' && number && d.tracker) {
    const st = await trackerStatus(d.tracker).catch(() => ({ paid: false }));
    if (st.paid) await safepayPaid(number, d.tracker, 'safepay webhook', req);
  }
  return { ok: true }; // other event types are acknowledged and ignored
});

async function rawBody(req) {
  const b = req.body;
  if (Buffer.isBuffer(b)) return b;
  if (typeof b === 'string') return Buffer.from(b);
  if (b && typeof b === 'object') return Buffer.from(JSON.stringify(b)); // body already parsed by the platform
  const chunks = [];
  let size = 0;
  for await (const c of req) { size += c.length; if (size > 200_000) throw new HttpError(413, 'Too large'); chunks.push(c); }
  return Buffer.concat(chunks);
}

// Test mode: www.arsh.ltd/test. Signed-in admins get the whole site with test ordering; anyone else is sent to sign in first.
// www.arsh.ltd/test?off=1 leaves test mode.
r.get('/api/test', async (req, { query }) => {
  const secure = process.env.VERCEL || process.env.NODE_ENV === 'production' ? '; Secure' : '';
  if (query.get('off')) {
    return { __redirect: '/', __headers: { 'Set-Cookie': [`${TEST_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`, `${PREVIEW_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`] } };
  }
  const a = await currentAdmin(req);
  if (!a) return { __redirect: '/admin/?next=test' };
  return { __redirect: '/', __headers: { 'Set-Cookie': `${TEST_COOKIE}=${testCookieValue(a.id)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=604800${secure}` } };
});

// Daily countdown reminders (Vercel Cron sends "Authorization: Bearer $CRON_SECRET").
r.get('/api/cron/reminders', async (req) => {
  const secret = process.env.CRON_SECRET;
  const want = Buffer.from(`Bearer ${secret || ''}`), got = Buffer.from(req.headers.authorization || '');
  if (!secret || got.length !== want.length || !timingSafeEqual(want, got)) throw new HttpError(401, 'Unauthorized');
  const settings = await getSettings();
  return runReminders({ launchAt: settings.launchAt, base: siteUrl(settings, req), phase: settings.launchPhase });
});

// ------------------------------------------------------------------ admin auth
r.post('/api/admin/login', async (req) => {
  const b = await readBody(req);
  const email = String(b.email || '').trim().toLowerCase();
  const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket?.remoteAddress || '';
  throttle(`${ip}|${email}`);
  const admin = await one('SELECT * FROM admins WHERE lower(email) = $1', [email]);
  if (!admin || !(await verifyPassword(String(b.password || ''), admin.password_hash))) throw new HttpError(401, 'Email or password is incorrect');
  clearThrottle(`${ip}|${email}`);
  return { __headers: { 'Set-Cookie': sessionCookie(admin) }, admin: { id: admin.id, email: admin.email, name: admin.name, role: admin.role } };
});
r.post('/api/admin/logout', async () => ({ __headers: { 'Set-Cookie': clearCookie() }, ok: true }));
r.get('/api/admin/me', async (req) => {
  const admin = await currentAdmin(req);
  if (!admin) throw new HttpError(401, 'Sign in required');
  return { admin };
});

// ------------------------------------------------------------------ admin
const admin = (fn) => async (req, ctx) => fn(req, { ...ctx, admin: await requireAdmin(req) });

r.get('/api/admin/dashboard', admin(async () => dashboard()));

r.get('/api/admin/orders', admin(async (req, { query }) =>
  listOrders({ status: query.get('status'), search: query.get('q')?.trim(), page: Number(query.get('page')) || 1 })));
r.get('/api/admin/orders/:id', admin(async (req, { params }) => adminOrder(int(params.id, { min: 1 }))));
r.post('/api/admin/orders/clear-tests', admin(async () => ({ deleted: await deleteTestOrders() })));
r.patch('/api/admin/orders/:id', admin(async (req, { params, admin: a }) => {
  const id = int(params.id, { min: 1 });
  const { before, changed } = await updateOrder(id, await readBody(req), a);
  if (changed.status === 'shipped' && before.status !== 'shipped') {
    const settings = await getSettings();
    await sendEmail(orderShipped({ ...before, ...changed }, siteUrl(settings, req)));
  }
  if (changed.payment_status === 'paid' && before.payment_status === 'unpaid' && (changed.status || before.status) !== 'cancelled') {
    const { order, items } = await adminOrder(id);
    const line = await sendPurchase(order, items, siteUrl(await getSettings(), req)); // never blocks marking the order as paid
    if (line) await addOrderEvent(id, 'meta', line);
  }
  return adminOrder(id);
}));
r.post('/api/admin/orders/:id/assign', admin(async (req, { params, admin: a }) => {
  const b = await readBody(req);
  const result = await assignPiece({ code: parseCode(b.code), orderId: int(params.id, { min: 1 }), itemId: b.itemId || null, admin: a });
  return { result, order: await adminOrder(int(params.id, { min: 1 })) };
}));

r.get('/api/admin/pieces/:code', admin(async (req, { params }) => adminPiece(parseCode(params.code))));
r.post('/api/admin/pieces/:code/unassign', admin(async (req, { params, admin: a }) => unassignPiece(parseCode(params.code), a)));
r.post('/api/admin/pieces/:code/void', admin(async (req, { params, admin: a }) => voidPiece(parseCode(params.code), a)));
r.get('/api/admin/qr/:code', admin(async (req, { params }) => {
  const code = parseCode(params.code.replace(/\.svg$/i, ''));
  const base = siteUrl(await getSettings(), req);
  return raw(await qrSvg(pieceUrl(base, code)), 'image/svg+xml');
}));

r.get('/api/admin/products', admin(async () => ({ products: await listProducts({ includeAll: true }) })));
r.post('/api/admin/products', admin(async (req) => ({ id: await createProduct(await readBody(req)) })));
r.patch('/api/admin/products/:id', admin(async (req, { params }) => ({ id: await updateProduct(int(params.id, { min: 1 }), await readBody(req)) })));

r.post('/api/admin/products/:id/images', admin(async (req, { params, query }) => {
  const id = int(params.id, { min: 1 });
  const kind = query.get('kind') === 'cutout' ? 'cutout' : 'gallery';
  const ct = String(req.headers['content-type'] || '');
  if (!/^(image\/|application\/octet-stream)/.test(ct)) throw bad('Send the image as the request body');
  const result = await uploadImage(id, await readRaw(req), { kind, normalise: query.get('normalise') !== '0' });
  return { ...result, images: await listImages(id) };
}));
r.patch('/api/admin/products/:id/images/:imageId', admin(async (req, { params }) =>
  updateImage(int(params.id, { min: 1 }), int(params.imageId, { min: 1 }), await readBody(req))));
r.post('/api/admin/products/:id/images/order', admin(async (req, { params }) =>
  ({ images: await reorderImages(int(params.id, { min: 1 }), (await readBody(req)).ids) })));
r.delete('/api/admin/products/:id/images/:imageId', admin(async (req, { params }) =>
  deleteImage(int(params.id, { min: 1 }), int(params.imageId, { min: 1 }))));
r.get('/api/admin/storage', admin(async () => ({ kind: storageKind() })));

r.get('/api/admin/batches', admin(async () => ({ batches: await listBatches(), defaultSize: BATCH_SIZE })));
r.post('/api/admin/batches', admin(async (req, { admin: a }) => {
  const b = await readBody(req);
  const size = b.size === undefined ? BATCH_SIZE : int(b.size, { min: 1, max: 1000, name: 'Batch size' });
  return { id: await createBatch({ size, label: str(b.label ?? '', { max: 80 }), productId: b.productId ? int(b.productId, { min: 1 }) : null, admin: a }) };
}));
r.get('/api/admin/batches/:id', admin(async (req, { params }) => batchPieces(int(params.id, { min: 1 }))));
r.get('/api/admin/batches/:id/sheet', admin(async (req, { params }) =>
  raw(await batchSheet(int(params.id, { min: 1 }), siteUrl(await getSettings(), req)), 'text/html; charset=utf-8')));
r.get('/api/admin/batches/:id/csv', admin(async (req, { params }) => {
  const id = int(params.id, { min: 1 });
  return raw(await batchCsv(id, siteUrl(await getSettings(), req)), 'text/csv; charset=utf-8',
    { 'Content-Disposition': `attachment; filename="arsh-batch-${String(id).padStart(3, '0')}.csv"` });
}));

// Launch control: the owner moves the site between waitlist → early access → open to all.
r.post('/api/admin/launch', admin(async (req, { admin: a }) => {
  if (a.role !== 'owner') throw new HttpError(403, 'Only the owner can change this');
  const { phase } = await readBody(req);
  if (!PHASES.includes(phase)) throw bad('Unknown phase');
  const s = await getSettings();
  const patch = { launchPhase: phase };
  if (phase === 'early' && s.launchPhase !== 'early') patch.earlyOpenedAt = new Date().toISOString();
  if (phase !== 'waitlist' && s.launchPhase !== phase) patch.shopOpen = true; // opening means people can order; Settings → Shop open still pauses it
  const out = await saveSettings(patch);
  return { phase: out.launchPhase, earlyOpenedAt: out.earlyOpenedAt };
}));

r.get('/api/admin/settings', admin(async () => ({ settings: await getSettings(), defaults: DEFAULTS, safepay: { configured: safepayConfigured(), env: safepayEnv() } })));
r.patch('/api/admin/settings', admin(async (req, { admin: a }) => {
  if (a.role !== 'owner') throw new HttpError(403, 'Only the owner can change settings');
  const b = await readBody(req);
  const patch = {};
  if (b.shopOpen !== undefined) patch.shopOpen = !!b.shopOpen;
  if (b.shippingFlat !== undefined) patch.shippingFlat = int(b.shippingFlat, { min: 0, name: 'Shipping' });
  if (b.shippingIntl !== undefined) patch.shippingIntl = int(b.shippingIntl, { min: 0, name: 'International shipping' });
  if (b.dispatchOn !== undefined) {
    patch.dispatchOn = str(b.dispatchOn, { max: 10 });
    if (patch.dispatchOn && !(/^\d{4}-\d{2}-\d{2}$/.test(patch.dispatchOn) && Date.parse(patch.dispatchOn))) throw bad('Dispatch date should be a date');
  }
  if (b.freeShippingOver !== undefined) patch.freeShippingOver = int(b.freeShippingOver, { min: 0, name: 'Free shipping threshold' });
  if (b.paymentMethods !== undefined) {
    const pm = (Array.isArray(b.paymentMethods) ? b.paymentMethods : []).filter((m) => ['cod', 'bank', 'safepay'].includes(m));
    if (!pm.length) throw bad('Keep at least one payment method');
    patch.paymentMethods = pm;
  }
  if (b.bankDetails !== undefined) patch.bankDetails = str(b.bankDetails, { max: 1000 });
  if (b.siteUrl !== undefined) {
    patch.siteUrl = str(b.siteUrl, { max: 200 }).replace(/\/$/, '');
    if (patch.siteUrl && !/^https?:\/\/[^\s/]+$/.test(patch.siteUrl)) throw bad('Site URL should look like https://arsh.pk');
  }
  if (b.ownerDisplay !== undefined) {
    if (!['full', 'first-initial', 'first'].includes(b.ownerDisplay)) throw bad('Invalid owner display');
    patch.ownerDisplay = b.ownerDisplay;
  }
  if (b.notifyEmail !== undefined) {
    patch.notifyEmail = str(b.notifyEmail, { max: 200 });
    if (patch.notifyEmail && !EMAIL.test(patch.notifyEmail)) throw bad('Notification email is not valid');
  }
  if (b.launchAt !== undefined) {
    const v = str(b.launchAt, { max: 40 });
    if (v && !Number.isFinite(Date.parse(v))) throw bad('Launch date is not valid');
    patch.launchAt = v ? new Date(v).toISOString() : '';
  }
  if (b.dataBankEmail !== undefined) {
    patch.dataBankEmail = str(b.dataBankEmail, { max: 200 });
    if (patch.dataBankEmail && !EMAIL.test(patch.dataBankEmail)) throw bad('Data bank email is not valid');
  }
  if (b.dataBankAuto !== undefined) patch.dataBankAuto = !!b.dataBankAuto;
  return { settings: await saveSettings(patch) };
}));
r.get('/api/admin/emails', admin(async () => ({ emails: await all('SELECT * FROM email_log ORDER BY id DESC LIMIT 100') })));
r.get('/api/admin/waitlist', admin(async (req, { query }) =>
  listWaitlist({ status: query.get('status'), search: query.get('q')?.trim(), page: Number(query.get('page')) || 1 })));
r.get('/api/admin/waitlist/export', admin(async (req, { query }) =>
  raw(await waitlistCsv(query.get('status')), 'text/csv; charset=utf-8', { 'Content-Disposition': 'attachment; filename="arsh-waitlist.csv"' })));
r.post('/api/admin/waitlist/databank', admin(async () => {
  const { dataBankEmail } = await getSettings();
  if (!dataBankEmail) throw bad('Set the data bank email in Settings first');
  const csv = await waitlistCsv('');
  const count = Math.max(0, csv.trim().split('\n').length - 1);
  const status = await sendEmail(waitlistDataBankExport(csv, count, dataBankEmail));
  return { to: dataBankEmail, count, status };
}));
r.post('/api/admin/waitlist/reset', admin(async (req) => {
  const b = await readBody(req);
  if (b.password !== (process.env.WAITLIST_RESET_PASSWORD || '223344')) throw bad('Wrong password');
  return resetWaitlist();
}));
r.post('/api/admin/waitlist/broadcast', admin(async (req) => {
  const b = await readBody(req);
  const subject = str(b.subject, { min: 3, max: 150, name: 'Subject' });
  const message = str(b.message, { min: 10, max: 8000, name: 'Message' });
  const base = siteUrl(await getSettings(), req);
  const plain = b.plain === true;
  if (b.test) { // one copy to the address typed in, with sample name
    const to = str(b.to, { min: 3, max: 200, name: 'Test address' }).toLowerCase();
    if (!EMAIL.test(to)) throw bad('Please enter a valid test address');
    const status = await sendEmail(waitlistBroadcast({ email: to, name: 'Test' }, { subject: `[Test] ${subject}`, message, base, plain }));
    return { status, to };
  }
  const id = str(b.id, { min: 6, max: 40, name: 'Broadcast id' }).replace(/[^\w-]/g, '');
  const audience = ['all', 'noorder'].includes(b.audience) ? b.audience : 'waiting';
  const limit = Number.isInteger(b.limit) && b.limit > 0 ? Math.min(b.limit, 40) : 40;
  return withBulkSender((send) => sendBroadcast({ id, subject, message, audience, base, limit, dryRun: Boolean(b.dryRun), skip: b.skip }, send, (entry, mail) => waitlistBroadcast(entry, { ...mail, plain }), isSendLimit));
}));
r.post('/api/admin/waitlist/invite', admin(async (req) => {
  const { invited, skipped } = await inviteEntries((await readBody(req)).ids);
  const base = siteUrl(await getSettings(), req);
  for (const entry of invited) await sendEmail(waitlistInvite(entry, base));
  return { invited: invited.length, skipped };
}));
r.patch('/api/admin/waitlist/:id', admin(async (req, { params }) => updateEntry(int(params.id, { min: 1 }), await readBody(req))));
r.delete('/api/admin/waitlist/:id', admin(async (req, { params }) => deleteEntry(int(params.id, { min: 1 }))));
r.get('/api/admin/admins', admin(async () => ({ admins: await all('SELECT id, email, name, role, created_at FROM admins ORDER BY id') })));
r.post('/api/admin/admins', admin(async (req, { admin: a }) => {
  if (a.role !== 'owner') throw new HttpError(403, 'Only the owner can add staff');
  const b = await readBody(req);
  const email = str(b.email, { min: 3, max: 200, name: 'Email' }).toLowerCase();
  if (!EMAIL.test(email)) throw bad('Email is not valid');
  const password = str(b.password, { min: 10, max: 200, name: 'Password (10+ characters)' });
  try {
    await q('INSERT INTO admins (email, name, password_hash, role) VALUES ($1, $2, $3, $4)',
      [email, str(b.name ?? '', { max: 80 }), await hashPassword(password), b.role === 'owner' ? 'owner' : 'staff']);
  } catch (err) {
    if (err.code === '23505') throw bad('That email already has an account');
    throw err;
  }
  return { ok: true };
}));

// ------------------------------------------------------------------ dispatcher
export async function handle(req, res) {
  const url = new URL(req.url, 'http://local');
  let path = url.pathname;
  if (path === '/api' || path === '/api/index') path = '/api/' + (url.searchParams.get('__path') || '');
  if (path === '/test' || path === '/test/') path = '/api/test'; // vercel.json rewrite keeps the original URL
  const m = r.match(req.method, path.replace(/\/+$/, '') || '/');
  try {
    if (!m) throw new HttpError(404, 'Not found');
    if (m === 'method') throw new HttpError(405, 'Method not allowed');
    const out = await m.handler(req, { params: m.params, query: url.searchParams });
    if (out?.__raw) {
      res.statusCode = 200;
      res.setHeader('Content-Type', out.type);
      res.setHeader('Cache-Control', 'no-store');
      for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
      res.end(out.body);
      return;
    }
    if (out?.__redirect) {
      res.statusCode = 302;
      res.setHeader('Location', out.__redirect);
      res.setHeader('Cache-Control', 'no-store');
      for (const [k, v] of Object.entries(out.__headers || {})) res.setHeader(k, v);
      res.end();
      return;
    }
    const headers = out?.__headers || {};
    if (out) delete out.__headers;
    send(res, 200, out ?? { ok: true }, headers);
  } catch (err) {
    if (err instanceof HttpError) return send(res, err.status, { error: err.message, ...err.extra });
    console.error('[api]', req.method, path, err);
    send(res, 500, { error: 'Something went wrong on our side.' });
  }
}
