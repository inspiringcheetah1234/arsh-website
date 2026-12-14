// Safepay (Pakistan): card and wallet payments on Safepay's hosted checkout page.
//
// Off until both are true: SAFEPAY_API_KEY + SAFEPAY_SECRET_KEY are set (Vercel → Settings → Environment Variables)
// and the owner ticks "Card or wallet (Safepay)" in Admin → Settings → Payment methods.
//   SAFEPAY_ENV             sandbox (default) or production
//   SAFEPAY_API_KEY         the merchant's public API key (sec_…)
//   SAFEPAY_SECRET_KEY      the merchant secret, sent as X-SFPY-MERCHANT-SECRET
//   SAFEPAY_WEBHOOK_SECRET  the endpoint's shared secret (Developers → Endpoints), for /api/safepay/webhook
//   SAFEPAY_AMOUNT_FACTOR   100 (default: amounts in paisa, as Safepay's docs say). Set 1 if a test payment shows 100× the price.
//
// Flow: an order is saved unpaid → a Safepay session (tracker) and a passport token make the checkout URL → the customer
// pays on Safepay → comes back to /api/safepay/return/<order>/<token>, where the server asks Safepay whether that tracker
// is paid before marking the order paid. The webhook marks it paid too, in case the customer never comes back.
// Written from Safepay's documentation; confirm the amount and the passport call with the first sandbox payment.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const safepayEnv = () => (process.env.SAFEPAY_ENV === 'production' ? 'production' : 'sandbox');
export const safepayConfigured = () => Boolean(process.env.SAFEPAY_API_KEY && process.env.SAFEPAY_SECRET_KEY);
// SAFEPAY_API_BASE / SAFEPAY_CHECKOUT_BASE only exist so tests can point at a stand-in Safepay; leave them unset.
const API = () => process.env.SAFEPAY_API_BASE || (safepayEnv() === 'production' ? 'https://api.getsafepay.com' : 'https://sandbox.api.getsafepay.com');
const CHECKOUT = () => process.env.SAFEPAY_CHECKOUT_BASE || (safepayEnv() === 'production' ? 'https://getsafepay.com/embedded/' : 'https://sandbox.api.getsafepay.com/embedded/');
const amountFactor = () => Number(process.env.SAFEPAY_AMOUNT_FACTOR || 100);

async function call(method, path, body) {
  const res = await fetch(API() + path, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-SFPY-MERCHANT-SECRET': process.env.SAFEPAY_SECRET_KEY || '' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let json = {};
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (!res.ok) throw new Error(`Safepay ${method} ${path} → ${res.status}: ${json?.status?.errors?.join?.(', ') || text.slice(0, 200)}`);
  return json;
}

/** Creates a Safepay session for an order and returns { tracker, url } — the hosted page to send the customer to. */
export async function startCheckout({ order, returnUrl, cancelUrl }) {
  const session = await call('POST', '/order/payments/v3/', {
    merchant_api_key: process.env.SAFEPAY_API_KEY,
    intent: 'CYBERSOURCE',
    mode: 'payment',
    currency: order.currency || 'PKR',
    amount: Math.round(Number(order.total) * amountFactor()),
    metadata: { source: 'hosted', order_id: order.number },
  });
  const tracker = session?.data?.tracker?.token;
  if (!tracker) throw new Error('Safepay: the session response had no tracker');
  const passport = await call('POST', '/client/passport/v1/token', {});
  const tbt = typeof passport?.data === 'string' ? passport.data : passport?.data?.token;
  if (!tbt) throw new Error('Safepay: the passport response had no token');
  const qs = new URLSearchParams({ environment: safepayEnv(), tracker, tbt, source: 'hosted', redirect_url: returnUrl, cancel_url: cancelUrl });
  return { tracker, url: `${CHECKOUT()}?${qs}` };
}

/** Asks Safepay about a tracker. Paid when its state is TRACKER_ENDED (the docs show two response shapes; both are read). */
export async function trackerStatus(tracker) {
  const json = await call('GET', `/reporter/api/v1/payments/${encodeURIComponent(tracker)}`);
  const d = json?.data?.tracker || json?.data || {};
  const state = d.state || json?.data?.state || '';
  return { paid: state === 'TRACKER_ENDED', state };
}

/**
 * Webhook signature: HMAC-SHA512 (hex) of the request body with the endpoint's shared secret, in X-SFPY-SIGNATURE.
 * Checked against the raw body and, as Safepay's own example does, against the re-serialised JSON.
 */
export function verifyWebhook(raw, signature) {
  const secret = process.env.SAFEPAY_WEBHOOK_SECRET;
  if (!secret || !signature) return false;
  const bodies = [raw];
  try { bodies.push(Buffer.from(JSON.stringify(JSON.parse(raw.toString('utf8'))))); } catch { /* not JSON */ }
  const got = Buffer.from(String(signature).trim().toLowerCase());
  return bodies.some((b) => {
    const want = Buffer.from(createHmac('sha512', secret).update(b).digest('hex'));
    return want.length === got.length && timingSafeEqual(want, got);
  });
}
