// Meta Pixel shop events (AddToCart, InitiateCheckout, AddPaymentInfo, Purchase). A blocked pixel must never break the shop.
export function track(event, params, eventID) {
  if (!window.fbq) return false;
  try {
    const data = { currency: 'PKR', content_type: 'product', ...params };
    if (eventID) window.fbq('track', event, data, { eventID }); else window.fbq('track', event, data);
    return true;
  } catch { return false; }
}

/** content_ids (one per piece, whatever the sizes) and num_items for bag rows from resolve(). */
export const contents = (rows) => ({
  content_ids: [...new Set(rows.map((r) => r.product.slug))],
  num_items: rows.reduce((n, r) => n + r.quantity, 0),
});

const KEY = 'arsh.purchases.v1';
/** Purchase, once per order in this browser. The order number is the event id, shared with the server event (server/meta.js). */
export function trackPurchase(o) {
  let done = [];
  try { done = JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { /* private mode */ }
  if (!Array.isArray(done)) done = [];
  if (done.includes(o.number)) return;
  const sent = track('Purchase', {
    value: o.total, content_ids: [...new Set(o.items.map((i) => i.slug).filter(Boolean))],
    num_items: o.items.reduce((n, i) => n + i.quantity, 0), order_id: o.number,
  }, o.number);
  if (sent) try { localStorage.setItem(KEY, JSON.stringify([...done, o.number].slice(-50))); } catch { /* private mode */ }
}
