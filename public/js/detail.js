// The product panel (a native <dialog>): photos, specs, sizes, add to bag. Shared by the home page and /collection.
import { $ } from './util.js';
import { bag, money } from './shop.js';
import { track } from './track.js';

/** Admin descriptions are plain text: the story, then "Details" (one per line), then "Care". Lines still holding an unfilled [blank] are left out. */
export function parseDescription(text) {
  const out = { story: [], details: [], care: [] };
  let part = 'story';
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim().replace(/^\[(\d+ pieces only)\]$/i, '$1');
    const head = /^(details|care):?$/i.exec(line);
    if (head) { part = head[1].toLowerCase(); continue; }
    if (/\[[^\]]*\]/.test(line)) continue;
    if (part === 'story') { if (line) (out.story.at(-1) ?? (out.story.push([]), out.story.at(-1))).push(line); else if (out.story.at(-1)?.length) out.story.push([]); } else if (line) out[part].push(line);
  }
  out.story = out.story.filter((p) => p.length).map((p) => p.join('\n'));
  return out;
}
const make = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text) n.textContent = text; return n; };

/** Catalogue detail panel (native <dialog>: focus trap + Escape for free). Size choice + add to bag. */
export function initDetail({ catalogue, copy, scroll, access, drawer }) {
  const dlg = $('#detail');
  dlg.setAttribute('data-lenis-prevent', '');
  const el = {
    img: $('#detail-img'), thumbs: $('#detail-thumbs'), index: $('#detail-index'), name: $('#detail-name'), desc: $('#detail-desc'),
    fit: $('#detail-fit'), fabric: $('#detail-fabric'), wash: $('#detail-wash'), edition: $('#detail-edition'),
    price: $('#detail-price'), sizes: $('#detail-sizes'), sizesWrap: $('#detail-sizes-wrap'),
    add: $('#detail-add'), request: $('#detail-request'), status: $('#detail-status'), lock: $('#detail-lock'),
  };
  let returnTo = null;
  let current = null;
  let chosen = null;
  let shots = [];
  let at = 0;
  let showShot = () => {};
  const step = (d) => { if (shots.length > 1) showShot((at + d + shots.length) % shots.length); };
  $('#detail-prev').addEventListener('click', () => step(-1));
  $('#detail-next').addEventListener('click', () => step(1));
  dlg.addEventListener('keydown', (e) => {
    if (e.target.closest?.('input, textarea, select')) return;
    if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
    if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
  });
  // Swipe the main photo on touch screens.
  let touchX = null;
  el.img.addEventListener('touchstart', (e) => { touchX = e.touches[0].clientX; }, { passive: true });
  el.img.addEventListener('touchend', (e) => {
    if (touchX == null) return;
    const dx = e.changedTouches[0].clientX - touchX; touchX = null;
    if (Math.abs(dx) > 40) step(dx < 0 ? 1 : -1);
  });

  const close = () => dlg.close();
  $('#detail-close').addEventListener('click', close);
  dlg.addEventListener('close', () => {
    if (!drawer.el.open) scroll.start();
    returnTo?.focus({ preventScroll: true });
  });
  // Sold out, or the shop is not open yet: the waitlist page, with this piece already chosen.
  el.request.addEventListener('click', () => {
    location.href = `/waitlist${current?.slug ? `?interest=${encodeURIComponent(current.slug)}` : ''}`;
  });
  // Early access: a waitlist email unlocks prices and ordering (the server sets a cookie), then the page reloads with prices.
  el.lock.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = el.lock.email, status = $('#lock-status'), btn = el.lock.querySelector('[type=submit]');
    const email = input.value.trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) { status.textContent = copy.catalogue.lockInvalid; input.focus(); return; }
    btn.disabled = true; status.textContent = copy.catalogue.lockChecking;
    try {
      const res = await fetch('/api/early-access', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ email }) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { status.textContent = data.error || 'Something went wrong. Please try again.'; btn.disabled = false; return; }
      status.textContent = copy.catalogue.lockDone;
      location.reload();
    } catch { status.textContent = 'Something went wrong. Please try again.'; btn.disabled = false; }
  });
  el.add.addEventListener('click', () => {
    if (!chosen) { el.status.textContent = copy.catalogue.chooseSize; el.sizes.querySelector('input')?.focus(); return; }
    if (bag.add(chosen)) track('AddToCart', { content_ids: [current.slug], content_name: current.name, value: current.price, num_items: 1 });
    returnTo = null;
    close();
    drawer.open();
  });

  const renderSizes = (item) => {
    chosen = null;
    el.sizes.replaceChildren(...item.variants.map((v) => {
      const label = document.createElement('label');
      label.className = 'size' + (v.available ? '' : ' is-out');
      label.innerHTML = '<input type="radio" name="size"><span></span>';
      const input = label.querySelector('input');
      input.value = String(v.id);
      input.disabled = !v.available;
      label.querySelector('span').textContent = v.size;
      if (!v.available) label.title = copy.catalogue.soldOut;
      input.addEventListener('change', () => { chosen = v.id; el.status.textContent = v.low ? copy.catalogue.lowStock : ''; });
      return label;
    }));
  };

  return {
    open(i, from) {
      const item = catalogue.items[i];
      current = item;
      if (window.fbq) window.fbq('track', 'ViewContent', { content_name: item.name, content_ids: [item.slug], content_type: 'product' });
      returnTo = from;
      shots = [{ url: item.image, alt: `${item.name}, full-length view`, cutout: true }, ...(item.gallery || []).map((g, n) => ({ url: g.url, alt: g.alt || `${item.name}, photo ${n + 2}` }))];
      const show = (shot) => showShot(shots.indexOf(shot));
      showShot = (n) => {
        at = n;
        const shot = shots[n];
        el.img.src = shot.url;
        el.img.alt = shot.alt;
        el.img.classList.toggle('is-photo', !shot.cutout);
        el.thumbs.querySelectorAll('button').forEach((b, k) => {
          b.setAttribute('aria-pressed', String(k === n));
          if (k === n) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        });
        $('#detail-count').textContent = `${n + 1} / ${shots.length}`;
      };
      el.thumbs.replaceChildren(...shots.map((shot, n) => {
        const li = document.createElement('li');
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.url = shot.url;
        b.setAttribute('aria-label', `Show ${n === 0 ? 'full-length view' : `photo ${n + 1}`}`);
        const t = document.createElement('img');
        t.src = shot.url; t.alt = ''; t.loading = 'lazy';
        b.append(t);
        b.addEventListener('click', () => show(shot));
        li.append(b);
        return li;
      }));
      el.thumbs.hidden = shots.length < 2;
      for (const id of ['#detail-prev', '#detail-next', '#detail-count']) $(id).hidden = shots.length < 2;
      show(shots[0]);
      el.index.textContent = `No. ${String(i + 1).padStart(2, '0')} / ${String(catalogue.items.length).padStart(2, '0')}${item.article ? ` — ${item.article}` : ''}`;
      el.name.textContent = item.name;
      const d = parseDescription(item.description);
      el.desc.replaceChildren(...d.story.map((p) => make('p', '', p)));
      const more = [];
      if (d.details.length) { const ul = make('ul'); ul.append(...d.details.map((x) => make('li', '', x))); more.push(make('h3', 'ui', 'Details'), ul); }
      if (d.care.length) more.push(make('h3', 'ui', 'Care'), ...d.care.map((x) => make('p', '', x)));
      $('#detail-more').replaceChildren(...more);
      $('#detail-care').hidden = d.care.length > 0; // the general care line only when the piece has none of its own
      el.fit.textContent = item.meta?.fit || '—';
      el.fabric.textContent = item.meta?.fabric || '—';
      el.wash.textContent = item.meta?.wash || '—';
      el.edition.textContent = item.editionSize ? `${copy.catalogue.editionOf} ${item.editionSize}` : '—';
      for (const k of ['fit', 'fabric', 'wash', 'edition']) el[k].parentElement.hidden = el[k].textContent === '—';
      const canBuy = catalogue.shopOpen && item.variants?.some((v) => v.available);
      el.price.hidden = !(catalogue.showPrices && (item.price != null || item.priceSoon));
      el.price.textContent = item.price != null ? money(item.price, catalogue.currency) : item.priceSoon ? copy.catalogue.priceSoon : '';
      el.sizesWrap.hidden = !catalogue.shopOpen || !item.variants?.length || item.priceSoon;
      el.add.hidden = !canBuy;
      // Once early access is open the waitlist is closed, so there is nothing to request: say why it cannot be bought instead.
      const launched = catalogue.phase === 'early' || catalogue.phase === 'open';
      el.request.hidden = canBuy || catalogue.locked || launched;
      el.lock.hidden = !catalogue.locked;
      if (catalogue.locked) $('#lock-status').textContent = '';
      el.request.textContent = !catalogue.shopOpen ? copy.catalogue.request : item.priceSoon ? copy.catalogue.priceSoonRequest : copy.catalogue.soldOutRequest;
      el.status.textContent = !launched || canBuy || catalogue.locked ? '' : !catalogue.shopOpen ? copy.catalogue.notOpen : item.priceSoon ? copy.catalogue.priceSoon : copy.catalogue.soldOut;
      if (catalogue.shopOpen) renderSizes(item);
      scroll.stop();
      dlg.showModal();
      $('.detail__info').scrollTop = 0; $('.detail__inner').scrollTop = 0;
      $('#detail-close').focus();
    },
  };
}
