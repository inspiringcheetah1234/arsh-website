// /collection: every piece in a grid. Clicking one opens the same product panel as the home page.
import { $ } from './util.js';
import { loadShop, mountBag, money } from './shop.js';
import { initDetail } from './detail.js';

const [copy, shop] = await Promise.all([fetch('/data/copy.json').then((r) => r.json()), loadShop()]);
for (const el of document.querySelectorAll('[data-copy]')) {
  const v = el.dataset.copy.split('.').reduce((o, k) => o?.[k], copy);
  if (typeof v === 'string') el.textContent = v;
}
for (const el of document.querySelectorAll('[data-copy-attr]')) {
  const [attr, path] = el.dataset.copyAttr.split(':');
  const v = path.split('.').reduce((o, k) => o?.[k], copy);
  if (typeof v === 'string') el.setAttribute(attr, v);
}

const catalogue = {
  collection: copy.catalogue.collection, showPrices: !shop.locked && !shop.offline, phase: shop.phase, currency: shop.currency, shopOpen: shop.shopOpen, locked: Boolean(shop.locked),
  items: shop.products.map((p) => ({ ...p, meta: p.meta || {} })),
};
const noScroll = { stop() {}, start() {} };
const drawer = mountBag({ toggle: $('#bag-toggle') });
const dialog = initDetail({ catalogue, copy, scroll: noScroll, access: null, drawer });

// /collection?p=<slug> opens that piece; the address follows the open panel. Other parameters (utm_*) stay.
// Called on the prototype because Meta's script wraps history.replaceState and would count every panel as another PageView.
function setPiece(slug) {
  const url = new URL(location.href);
  if (slug) url.searchParams.set('p', slug); else url.searchParams.delete('p');
  if (url.href !== location.href) History.prototype.replaceState.call(history, history.state, '', url);
}
$('#detail').addEventListener('close', () => setPiece(null));

const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
const priceText = (p) => (shop.locked ? copy.catalogue.lockPrice : p.price != null ? money(p.price, shop.currency) : shop.shopOpen && p.priceSoon ? copy.catalogue.priceSoon : '');
const sold = (p) => shop.shopOpen && p.variants?.length && !p.variants.some((v) => v.available);

$('#shop-count').textContent = `${catalogue.items.length} pieces`;
$('#shop-grid').replaceChildren(...catalogue.items.map((p, i) => {
  const li = el('li', 'card');
  const btn = el('button', 'card__btn');
  btn.type = 'button';
  const gallery = p.gallery || [];
  const poster = gallery.find((g) => /\/poster\.webp/.test(g.url));
  const photo = gallery.find((g) => g !== poster && !/poster/.test(g.url));
  const media = el('div', 'card__media');
  const main = new Image(); 
  // The cover, then the older poster, then whatever the admin has.
  const covers = [`/assets/covers/${p.slug}.webp`, `/assets/products/${p.slug}/poster.webp`, ...(poster ? [poster.url] : []), p.image];
  main.src = covers.shift(); main.onerror = () => { if (covers.length) main.src = covers.shift(); else main.onerror = null; };
  main.alt = `${p.name}`; main.width = 1200; main.height = 1500; main.loading = i < 4 ? 'eager' : 'lazy'; main.decoding = 'async';
  media.append(main);
  if (photo) { const alt = new Image(); alt.src = photo.url; alt.alt = ''; alt.loading = 'lazy'; alt.decoding = 'async'; media.append(alt); }
  if (sold(p)) media.append(el('span', 'card__tag ui', 'Sold out'));
  const info = el('div', 'card__info');
  info.append(el('span', 'card__name', p.name), el('span', 'card__price', priceText(p)));
  const meta = [p.meta?.fit, p.editionSize ? `Edition of ${p.editionSize}` : ''].filter(Boolean).join(' · ');
  if (meta) info.append(el('span', 'card__meta', meta));
  btn.setAttribute('aria-label', `${p.name}${meta ? `, ${meta}` : ''}. Open details`);
  btn.append(media, info);
  btn.addEventListener('click', () => { setPiece(p.slug); dialog.open(i, btn); });
  li.append(btn);
  return li;
}));

const linked = catalogue.items.findIndex((p) => p.slug === new URLSearchParams(location.search).get('p'));
if (linked >= 0) dialog.open(linked, $('#shop-grid').children[linked].querySelector('.card__btn'));
