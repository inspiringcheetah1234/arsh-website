// Meta Conversions API: a server copy of Purchase, sent when an admin marks an order as paid. Off until META_CAPI_TOKEN is set.
// It carries the same event_id as the browser's Purchase (the order number), so Meta counts the sale once.
import { createHash } from 'node:crypto';

const PIXEL_ID = '4739197586321822'; // same pixel as public/js/pixel.js
const VERSION = 'v27.0';
// Meta only matches the two copies when they arrive within 48 hours of each other; a later copy could count as a second sale.
const WINDOW_MS = 48 * 3600 * 1000;

const sha = (v) => createHash('sha256').update(v).digest('hex');

/** Digits with the country code, as Meta wants them. '' when the country code cannot be known. */
export function metaPhone(phone, country = 'Pakistan') {
  const raw = String(phone || '').trim();
  let d = raw.replace(/\D/g, '');
  if (raw.startsWith('+')) return d.replace(/^0+/, '');
  if (d.startsWith('00')) return d.replace(/^0+/, '');
  if (/^pakistan$/i.test(country)) return d.startsWith('92') && d.length >= 12 ? d : `92${d.replace(/^0+/, '')}`;
  return d.startsWith('0') ? '' : d;
}

export function purchaseEvent(order, items, base) {
  const ph = metaPhone(order.phone, order.address?.country);
  return {
    event_name: 'Purchase', event_id: order.number, event_time: Math.floor(new Date(order.created_at).getTime() / 1000),
    action_source: 'website', event_source_url: `${base}/order`,
    user_data: { em: [sha(order.email.trim().toLowerCase())], ...(ph ? { ph: [sha(ph)] } : {}), client_user_agent: order.user_agent },
    custom_data: {
      value: order.total, currency: 'PKR', content_type: 'product', order_id: order.number,
      content_ids: [...new Set(items.map((i) => i.slug).filter(Boolean))], num_items: items.reduce((n, i) => n + i.quantity, 0),
    },
  };
}

/** Sends it. Never throws. Returns a line for the order history, or null when the feature is off. */
export async function sendPurchase(order, items, base, now = Date.now()) {
  const token = process.env.META_CAPI_TOKEN;
  if (!token) return null;
  const testCode = process.env.META_CAPI_TEST_CODE;
  if (order.is_test && !testCode) return 'Meta: not sent (test order)';
  if (now - new Date(order.created_at).getTime() > WINDOW_MS) return 'Meta: server copy not sent (order is over 48 hours old, so it could count twice)';
  if (!order.user_agent) return 'Meta: server copy not sent (order was placed before this was set up)';
  try {
    const body = new URLSearchParams({ data: JSON.stringify([purchaseEvent(order, items, base)]), access_token: token });
    if (order.is_test) body.set('test_event_code', testCode); // real orders never carry the test code
    const res = await fetch(`${process.env.META_API_BASE || 'https://graph.facebook.com'}/${VERSION}/${PIXEL_ID}/events`, { method: 'POST', body, signal: AbortSignal.timeout(6000) });
    if (res.ok) return 'Meta: purchase sent';
    const err = (await res.json().catch(() => null))?.error?.message || `error ${res.status}`;
    return `Meta: not sent (${String(err).replaceAll(token, '…').slice(0, 160)})`;
  } catch (err) {
    return `Meta: not sent (${err.name === 'TimeoutError' ? 'no answer' : 'could not connect'})`;
  }
}
