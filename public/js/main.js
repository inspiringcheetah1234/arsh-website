// ARSH BY HZK — entry point.

import { $, $$, get, loadJSON, wait, mq } from './util.js';
import { createScroll } from './scroll.js';
import { Hero } from './hero.js';
import { Catalogue } from './catalogue.js';
import { initGrain, initManifesto, initBox, initFounder, initReveals, headerTheme } from './sections.js';
import { initAccess } from './access.js';
import { Sound } from './sound.js';
import { initDetail } from './detail.js';
import { loadShop, mountBag } from './shop.js';

const root = document.documentElement;
const reduced = mq.reduced();
const mobile = root.classList.contains('is-mobile');
if ('scrollRestoration' in history) history.scrollRestoration = 'manual';

const preloader = $('#preloader');
const progress = { data: 0, frames: 0, fonts: 0 };
// The wordmark is written across the preloader as things load.
const report = () => {
  const p = progress.data * 0.15 + progress.frames * 0.75 + progress.fonts * 0.1;
  preloader.style.setProperty('--p', p.toFixed(3));
  if (p > 0.97) preloader.classList.add('is-ready');
};

function applyCopy(copy) {
  $$('[data-copy]').forEach((el) => {
    const v = get(copy, el.dataset.copy);
    if (typeof v === 'string') el.textContent = v;
  });
  $$('[data-copy-attr]').forEach((el) => {
    const [attr, path] = el.dataset.copyAttr.split(':');
    const v = get(copy, path);
    if (typeof v === 'string') el.setAttribute(attr, v);
  });
  document.title = copy.meta.title;
  $('meta[name="description"]').setAttribute('content', copy.meta.description);
}

async function boot() {
  const started = performance.now();
  initGrain();
  const scroll = createScroll({ reduced });
  scroll.stop();

  const [copy, config, shop] = await Promise.all([loadJSON('data/copy.json'), loadJSON('data/config.json'), loadShop()]);
  const catalogue = {
    collection: copy.catalogue.collection, showPrices: !shop.locked && !shop.offline, phase: shop.phase, currency: shop.currency, shopOpen: shop.shopOpen, locked: Boolean(shop.locked),
    items: shop.products.map((p) => ({ ...p, meta: p.meta || {} })),
  };
  progress.data = 1; report();
  applyCopy(copy);

  // Hero frames (first N block the preloader) + fonts, in parallel.
  const hero = new Hero({
    section: $('#hero'), scroll, config, reduced, mobile,
    onProgress: (p) => sound.update(p),
  });
  const fonts = Promise.race([document.fonts?.ready ?? Promise.resolve(), wait(2500)])
    .then(() => { progress.fonts = 1; report(); });
  const frames = hero.load((p) => { progress.frames = p; report(); })
    .catch((err) => { console.warn('[hero] frames unavailable — run scripts/make-frames.sh', err); progress.frames = 1; report(); });

  // Everything else builds while frames load.
  const sound = new Sound({ button: $('#sound-toggle'), copy });
  const access = initAccess({ copy, config });
  const drawer = mountBag({ toggle: $('#bag-toggle'), onOpen: () => scroll.stop(), onClose: () => scroll.start() });
  const dialog = initDetail({ catalogue, copy, scroll, access, drawer });
  const cat = new Catalogue({
    section: $('#collection'), scroll, data: catalogue, copy, reduced,
    onOpen: (i, from) => dialog.open(i, from),
  });
  initManifesto({ copy, reduced });
  initReveals();
  const theme = headerTheme({ scroll, heroProgress: () => hero.current });
  await Promise.all([initBox({ copy, config, reduced, mobile }), initFounder({ copy, config }), frames, fonts]);

  // Layout pass: section heights first, then offsets.
  const layout = () => {
    cat.resize();
    hero.resize();
    cat.measure();
    theme.measure();
    scroll.refresh();
    hero.measure();
    cat.measure();
    theme.measure();
  };
  layout();
  if (reduced) hero.staticOverlay();

  let rt = 0, lastW = innerWidth;
  addEventListener('resize', () => {
    clearTimeout(rt);
    rt = setTimeout(() => {
      // Mobile URL-bar show/hide only changes height; svh/lvh-based stages ignore it.
      if (mobile && innerWidth === lastW) { hero.resize(); return; }
      lastW = innerWidth;
      layout();
    }, 150);
  });

  scroll.onTick((dt) => {
    hero.tick(dt);
    cat.tick();
    theme.update();
  });

  preloader.style.setProperty('--p', '1');
  preloader.classList.add('is-ready');
  const elapsed = performance.now() - started;
  await wait(Math.max(0, 1300 - elapsed));
  scrollTo(0, 0);
  $('#preloader').classList.add('is-done');
  root.classList.remove('is-loading');
  scroll.start();
  hero.stream();
  window.__arsh = { hero, cat, scroll }; // handle for tests / debugging
}


boot().catch((err) => {
  // Never leave the visitor behind the preloader.
  console.warn('[arsh] boot failed', err);
  $('#preloader')?.classList.add('is-done');
  root.classList.remove('is-loading');
});
