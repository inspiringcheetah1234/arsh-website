// Keeps the owner login in step with ADMIN_EMAIL / ADMIN_PASSWORD. Runs once per server start (and per cold start on Vercel).
// To reset the admin password: change ADMIN_PASSWORD (Vercel: Settings → Environment Variables) and redeploy.
import { one, q } from './db.js';
import { resetWaitlist } from './waitlist.js';
import { hashPassword, verifyPassword } from './auth.js';

export async function syncOwnerFromEnv() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD;
  if (!email || !password) return null;
  const production = process.env.VERCEL || process.env.NODE_ENV === 'production';
  if (production && password.length < 10) { console.warn('[bootstrap] ADMIN_PASSWORD must be at least 10 characters; owner not updated'); return null; }
  const existing = await one('SELECT id, password_hash FROM admins WHERE lower(email) = $1', [email]);
  if (!existing) {
    await q('INSERT INTO admins (email, name, password_hash, role) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING', [email, 'Owner', await hashPassword(password), 'owner']);
    return 'created';
  }
  if (!(await verifyPassword(password, existing.password_hash))) {
    await q("UPDATE admins SET password_hash = $2, role = 'owner' WHERE id = $1", [existing.id, await hashPassword(password)]);
    return 'updated';
  }
  return 'unchanged';
}

// One-time waitlist wipe: set RESET_WAITLIST to any new value (e.g. 2026-11-22) and redeploy. It runs once per value
// (the value is remembered in settings), so leaving the variable in place never wipes later signups.
export async function resetWaitlistFromEnv() {
  const token = process.env.RESET_WAITLIST?.trim();
  if (!token) return null;
  const done = await one("SELECT value FROM settings WHERE key = 'waitlistResetToken'");
  if (done && done.value === token) return 'already';
  const { deleted } = await resetWaitlist();
  await q("INSERT INTO settings (key, value) VALUES ('waitlistResetToken', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(token)]);
  console.warn(`[bootstrap] waitlist reset (${deleted} entries removed)`);
  return 'reset';
}

// One-time move of early access from 15 to 20 December 2026: the admin had saved the old date, which overrides
// the code default. Only rewrites that exact old value, so any other date set in the admin is left alone.
export async function moveLaunchDate() {
  const row = await one("SELECT value FROM settings WHERE key = 'launchAt'");
  if (!row || row.value !== '2026-12-14T19:00:00.000Z') return null;
  await q("UPDATE settings SET value = $1::jsonb WHERE key = 'launchAt'", [JSON.stringify('2026-12-19T19:00:00.000Z')]);
  console.warn('[bootstrap] launch date moved to 20 December 2026');
  return 'moved';
}

// One-time: Andromeda is 10 pairs (matches the campaign posters), not the 25 the seed gave every piece. Only changes
// it while it is still 25 and no Andromeda piece above 10 is registered, so a number the owner sets later stays.
export async function setAndromedaEdition() {
  const done = await one("SELECT value FROM settings WHERE key = 'andromedaEditionSet'");
  if (done && done.value === 'andromeda-10') return 'already';
  const top = await one("SELECT coalesce(max(pc.edition_number), 0)::int AS n FROM pieces pc JOIN products p ON p.id = pc.product_id WHERE p.slug = 'andromeda'");
  if (top.n <= 10) await q("UPDATE products SET edition_size = 10 WHERE slug = 'andromeda' AND edition_size = 25");
  await q("INSERT INTO settings (key, value) VALUES ('andromedaEditionSet', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify("andromeda-10")]);
  console.warn('[bootstrap] Andromeda edition set to 10');
  return 'set';
}

// Comet 001: adds the seven real pieces (cutout, gallery, sizes 24–36) once, and retires the placeholder lineup.
// Runs by itself on Vercel; locally run `node server/cli.js collection`. Prices and stock start at 0, so each piece
// shows "Price soon" and cannot be ordered until the owner sets them in the admin. Never runs twice, so a piece the
// owner deletes later stays deleted.
const COLLECTION_TOKEN = 'comet-001';
export async function seedCollection({ force = false } = {}) {
  if (!force && !process.env.VERCEL) return null;
  const done = await one("SELECT value FROM settings WHERE key = 'collectionSeeded'");
  if (done && done.value === COLLECTION_TOKEN) return 'already';
  const { readFile } = await import('node:fs/promises');
  const { createProduct } = await import('./products.js');
  const data = JSON.parse(await readFile(new URL('./seed/collection.json', import.meta.url), 'utf8'));
  let added = 0;
  for (const [i, it] of data.items.entries()) {
    if (await one('SELECT id FROM products WHERE slug = $1', [it.slug])) continue;
    try {
      const id = await createProduct({
        name: it.name, slug: it.slug, article: it.article, description: '', fit: it.fit, wash: it.wash, fabric: '',
        price: 0, edition_size: it.slug === 'andromeda' ? 10 : 25, image: it.image, status: 'active', sort: i,
        variants: ['24', '26', '28', '30', '32', '34', '36'].map((size) => ({ size, stock: 0 })),
      });
      for (const [n, g] of it.gallery.entries()) {
        await q('INSERT INTO product_images (product_id, url, alt, width, height, sort) VALUES ($1, $2, $3, $4, $5, $6)', [id, g.url, g.alt, g.width, g.height, n]);
      }
      added++;
    } catch (err) { console.warn(`[bootstrap] ${it.slug} not added: ${err.message}`); }
  }
  await q("UPDATE products SET status = 'archived' WHERE slug LIKE 'placeholder-%' AND status <> 'archived'");
  await q("INSERT INTO settings (key, value) VALUES ('collectionSeeded', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(COLLECTION_TOKEN)]);
  console.warn(`[bootstrap] Comet 001 collection: ${added} pieces added`);
  return added;
}

// Cache-busts replaced cutouts: /assets is cached for a week, so a fixed image needs a new URL. Only touches a piece
// still pointing at that same file (an image the owner uploaded in the admin is left alone). Bump the version when a
// cutout file is replaced again.
const CUTOUT_VERSIONS = { araz: 3 };
export async function refreshCutouts() {
  for (const [slug, v] of Object.entries(CUTOUT_VERSIONS)) {
    const base = `/assets/catalogue/${slug}.webp`;
    await q("UPDATE products SET image = $1 WHERE slug = $2 AND (image = $3 OR image LIKE $3 || '?v=%') AND image <> $1", [`${base}?v=${v}`, slug, base]);
  }
}

// Comet 001 campaign posters: each article's poster is added once to its product gallery (after its photos), so the
// poster shows in the product panel. Idempotent via a settings token; a poster the owner removes later stays removed.
const POSTER_TOKEN = 'posters-2'; // 2: Wabi Sabi's poster arrived
export async function seedCampaignPosters() {
  if (!process.env.VERCEL && !process.env.CAMPAIGN_SEED) return null;
  const done = await one("SELECT value FROM settings WHERE key = 'campaignPostersSeeded'");
  if (done && done.value === POSTER_TOKEN) return 'already';
  let added = 0, found = 0;
  for (const slug of ['andromeda', 'araz', 'hiraeth', 'mehr', 'saudade', 'wasl', 'wabi-sabi']) {
    const p = await one('SELECT id FROM products WHERE slug = $1', [slug]);
    if (!p) continue;
    found++;
    const has = await one("SELECT id FROM product_images WHERE product_id = $1 AND url = $2", [p.id, `/assets/products/${slug}/poster.webp`]);
    if (has) continue;
    const next = await one('SELECT coalesce(max(sort), -1) + 1 AS n FROM product_images WHERE product_id = $1', [p.id]);
    await q('INSERT INTO product_images (product_id, url, alt, width, height, sort) VALUES ($1, $2, $3, $4, $5, $6)',
      [p.id, `/assets/products/${slug}/poster.webp`, `${slug.split('-').map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ')} campaign poster`, 1400, 1750, next.n]);
    added++;
  }
  if (!found) return 0; // products not there yet (fresh database): try again next start
  await q("INSERT INTO settings (key, value) VALUES ('campaignPostersSeeded', $1::jsonb) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value", [JSON.stringify(POSTER_TOKEN)]);
  console.warn(`[bootstrap] campaign posters: ${added} added`);
  return added;
}
