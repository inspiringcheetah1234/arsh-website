// Transactional email. Sends through SMTP (SMTP_USER + SMTP_PASS, e.g. a Google Workspace mailbox) or Resend (RESEND_API_KEY);
// with neither set it only records to email_log (admin → Settings → Email log), so nothing leaves the machine in development.

import { q } from './db.js';
import { dispatchLabel } from './settings.js';
import { EMAIL_LOGO_PNG } from './email-logo.js';

const money = (n, c = 'PKR') => `${c} ${Number(n).toLocaleString('en-PK')}`;

let smtp = null;
async function smtpTransport() {
  if (!smtp) smtp = await makeTransport();
  return smtp;
}
async function makeTransport(extra = {}) {
  const { default: nodemailer } = await import('nodemailer');
  return process.env.SMTP_HOST === 'json' // tests only: build the message, send nothing
    ? nodemailer.createTransport({ jsonTransport: true })
    : nodemailer.createTransport({
      host: process.env.SMTP_HOST || 'smtp.gmail.com', port: Number(process.env.SMTP_PORT || 465), secure: Number(process.env.SMTP_PORT || 465) === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }, ...extra,
    });
}

/** For sending to a list: one signed-in connection for the whole batch (Gmail slows down or refuses a fresh sign-in per email). */
export async function withBulkSender(fn) {
  if (!process.env.SMTP_USER || !process.env.SMTP_PASS) return fn(sendEmail);
  const transport = await makeTransport({ pool: true, maxConnections: 1, maxMessages: Infinity });
  try { return await fn((mail) => sendEmail(mail, transport)); } finally { transport.close(); }
}

/** True when the mail provider refuses because of a sending limit: carrying on would only fail for everyone else too. */
export const isSendLimit = (status) => /\b5\.4\.5\b|\b4\.7\.0\b|\b429\b|limit exceeded|sending limit|too many login|rate limit/i.test(status);

// Sends through (1) SMTP, e.g. a Google Workspace mailbox, when SMTP_USER + SMTP_PASS are set, else (2) Resend when RESEND_API_KEY is set,
// else only records the message in email_log.
export async function sendEmail({ to, subject, text, html, attachments }, transport) {
  let status = 'logged';
  const logo = html?.includes('cid:arsh-logo');
  const from = process.env.EMAIL_FROM || (process.env.SMTP_USER ? `ARSH <${process.env.SMTP_USER}>` : 'ARSH <orders@example.com>');
  if (to && ((process.env.SMTP_USER && process.env.SMTP_PASS) || process.env.SMTP_HOST === 'json')) {
    try {
      const t = transport || await smtpTransport();
      await t.sendMail({ from, to, subject, text, ...(html ? { html } : {}),
        attachments: [
          ...(attachments || []).map((a) => ({ filename: a.filename, content: a.content, encoding: 'base64' })),
          ...(logo ? [{ filename: 'arsh.png', content: EMAIL_LOGO_PNG, encoding: 'base64', cid: 'arsh-logo', contentDisposition: 'inline' }] : []),
        ] });
      status = 'sent';
    } catch (err) {
      status = `failed ${err.message}`.slice(0, 120);
    }
  } else {
    const key = process.env.RESEND_API_KEY;
    if (key && to) {
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from, to: [to], subject, text, ...(html ? { html } : {}), attachments: [
            ...(attachments || []),
            ...(logo ? [{ filename: 'arsh.png', content: EMAIL_LOGO_PNG, content_id: 'arsh-logo' }] : []),
          ] }),
        });
        status = res.ok ? 'sent' : `failed ${res.status}`;
      } catch (err) {
        status = `failed ${err.message}`.slice(0, 120);
      }
    }
  }
  await q('INSERT INTO email_log (recipient, subject, body, status) VALUES ($1, $2, $3, $4)', [to || '', subject, text, status]).catch(() => {});
  return status;
}

const ORDER_FOOTER = 'You are receiving this because you placed an order with ARSH.';
const label = 'font-size:11px;letter-spacing:.16em;text-transform:uppercase';
const orderLink = (order, base) => `${base}/order?n=${encodeURIComponent(order.number)}`;

export function orderConfirmation(order, items, settings, base) {
  const dispatch = dispatchLabel(settings);
  const lines = items.map((i) => `  ${i.name} (${i.article}) — size ${i.size} × ${i.quantity}   ${money(i.unit_price * i.quantity, order.currency)}`).join('\n');
  const pay = order.payment_method === 'bank'
    ? `\nPayment: bank transfer\n${settings.bankDetails}\n`
    : order.payment_method === 'safepay'
      ? `\nPayment: card or wallet (Safepay) — ${order.payment_status === 'paid' ? 'paid, thank you' : 'not yet received'}\n`
      : '\nPayment: cash on delivery\n';

  const rows = items.map((i) => `<tr><td style="padding:14px 0;border-bottom:1px solid #D9CCBE"><b style="text-transform:uppercase">${esc(i.name)}</b><br><span style="font-size:13px">${esc(i.article)} · size ${esc(i.size)} × ${esc(i.quantity)}</span></td><td align="right" valign="top" style="padding:14px 0;border-bottom:1px solid #D9CCBE;white-space:nowrap">${esc(money(i.unit_price * i.quantity, order.currency))}</td></tr>`).join('');
  const sum = (name, value, strong) => `<tr><td style="padding:${strong ? '10px' : '4px'} 0 0;${strong ? 'font-weight:700;font-size:20px' : ''}">${name}</td><td align="right" style="padding:${strong ? '10px' : '4px'} 0 0;white-space:nowrap;${strong ? 'font-weight:700;font-size:20px' : ''}">${esc(money(value, order.currency))}</td></tr>`;
  const payTitle = order.payment_method === 'bank' ? 'Bank transfer' : order.payment_method === 'safepay' ? (order.payment_status === 'paid' ? 'Paid by card or wallet' : 'Card or wallet: not yet received') : 'Cash on delivery';
  const payNote = order.payment_method === 'bank' ? esc(settings.bankDetails).replace(/\n/g, '<br>') : order.payment_method === 'safepay' ? (order.payment_status === 'paid' ? 'Thank you. Your payment has been received.' : 'You can pay from your order page.') : 'Please keep the amount ready for the courier.';

  const html = shell({ base, footer: ORDER_FOOTER, preheader: `Order ${order.number} received. Total ${money(order.total, order.currency)}.`, body:
    `${heading('Your order is in.')}
<p style="margin:0 0 6px;font-weight:700">${esc(order.name)},</p>
<p style="margin:0 0 22px">Thank you. We have received your order.</p>
<p style="margin:0 0 6px;${label}">Order ${esc(order.number)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-top:2px solid #0D0D0D">${rows}${sum('Subtotal', order.subtotal)}${sum('Shipping', order.shipping)}${sum('Total', order.total, true)}</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0"><tr><td style="background:#2B3DB0;color:#F6ECE1;padding:20px 24px"><div style="${label};margin-bottom:6px">${esc(payTitle)}</div><div style="font-size:14px">${payNote}</div></td></tr></table>
${dispatch ? `<p style="margin:0 0 22px;font-weight:700">Orders are dispatched on ${dispatch}.</p>` : ''}
<p style="margin:0 0 22px">Each piece is registered to you before it leaves Lahore. Scan the code inside to see it.</p>
${button(orderLink(order, base), 'Track your order')}
<p style="margin:0;font-weight:700">— ARSH</p>` });
  return {
    to: order.email,
    subject: `ARSH — order ${order.number} received`,
    text: `${order.name},\n\nThank you. Your order ${order.number} has been received.\n\n${lines}\n\n  Subtotal  ${money(order.subtotal, order.currency)}\n  Shipping  ${money(order.shipping, order.currency)}\n  Total     ${money(order.total, order.currency)}\n${pay}${dispatch ? `\nOrders are dispatched on ${dispatch}.\n` : ''}\nEach piece is registered to you before it leaves Lahore. Scan the code inside to see it.\n\nTrack your order: ${orderLink(order, base)}\n\nARSH BY HZK`,
    html,
  };
}

export function orderShipped(order, base) {
  const info = [order.courier && `Courier: <b>${esc(order.courier)}</b>`, order.tracking && `Tracking: <b>${esc(order.tracking)}</b>`].filter(Boolean).join('<br>');
  const html = shell({ base, footer: ORDER_FOOTER, preheader: `Order ${order.number} has left Lahore.`, body:
    `${heading('It has left Lahore.')}
<p style="margin:0 0 6px;font-weight:700">${esc(order.name)},</p>
<p style="margin:0 0 22px">Your order ${esc(order.number)} is on its way to you.</p>
${info ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px"><tr><td style="background:#2B3DB0;color:#F6ECE1;padding:20px 24px">${info}</td></tr></table>` : ''}
${button(orderLink(order, base), 'Track your order')}
<p style="margin:0;font-weight:700">— ARSH</p>` });
  return {
    to: order.email,
    subject: `ARSH — order ${order.number} is on its way`,
    text: `${order.name},\n\nYour order ${order.number} has left Lahore.${order.courier ? `\nCourier: ${order.courier}` : ''}${order.tracking ? `\nTracking: ${order.tracking}` : ''}\n\n${orderLink(order, base)}\n\nARSH BY HZK`,
    html,
  };
}

export function newOrderAlert(order, to, base) {
  return {
    to,
    subject: `New order ${order.number} — ${money(order.total, order.currency)}`,
    text: `${order.name} <${order.email}> placed ${order.number} (${order.payment_method.toUpperCase()}).\n\n${base}/admin/#/orders/${order.id}`,
  };
}

// ---------------------------------------------------------------- waitlist
export const pad = (n) => String(n).padStart(4, '0');
const esc = (v) => String(v ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** Time left until `launchAt` (ISO string). null when no date is set. */
export function countdown(launchAt, now = Date.now()) {
  const t = Date.parse(launchAt || '');
  if (!t) return null;
  const ms = t - now;
  if (ms <= 0) return { open: true, ms, days: 0, hours: 0, minutes: 0, at: t };
  return { open: false, ms, days: Math.floor(ms / 864e5), hours: Math.floor((ms % 864e5) / 36e5), minutes: Math.floor((ms % 36e5) / 6e4), at: t };
}
const when = (t) => new Date(t).toLocaleString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Karachi' }) + ' (Pakistan time)';
const day = (t) => new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Karachi' });
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const left = (c) => c.days >= 1 ? `${plural(c.days, 'day')}, ${plural(c.hours, 'hour')}` : `${plural(c.hours, 'hour')}, ${plural(c.minutes, 'minute')}`;

// Brand email shell: Orbit Red band with the wordmark, Ticket Cream letter. Inline styles and tables only, because mail clients ignore the rest.
const heading = (t) => `<h1 style="margin:0 0 24px;font-family:'Arial Narrow',Impact,Helvetica,Arial,sans-serif;font-size:40px;line-height:1.05;font-weight:700;text-transform:uppercase;color:#0D0D0D">${esc(t)}</h1>`;
const button = (href, text) => `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px"><tr><td style="background:#0D0D0D"><a href="${esc(href)}" style="display:inline-block;padding:15px 28px;color:#F6ECE1;text-decoration:none;font-size:13px;font-weight:700;letter-spacing:.14em;text-transform:uppercase">${esc(text)}</a></td></tr></table>`;

function shell({ base, preheader, body, footer = 'You are receiving this because you joined the ARSH waitlist.' }) {
  return `<!doctype html><html><body style="margin:0;padding:0;background:#F6ECE1">
<span style="display:none;max-height:0;overflow:hidden;opacity:0">${esc(preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#F6ECE1"><tr><td align="center" style="padding:24px 12px">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;background:#F6ECE1;font-family:Helvetica,Arial,sans-serif;color:#0D0D0D">
<tr><td style="background:#F23B35;padding:28px 32px"><img src="cid:arsh-logo" width="200" alt="ARSH" style="display:block;border:0;height:auto;max-width:100%"></td></tr>
<tr><td style="padding:36px 32px 12px;font-size:16px;line-height:1.6">${body}</td></tr>
<tr><td style="padding:12px 32px 36px;font-size:12px;line-height:1.5;color:#0D0D0D;opacity:.75">ARSH · Lahore, Pakistan<br>${esc(footer)}</td></tr>
</table></td></tr></table></body></html>`;
}

function countdownBlock(c) {
  if (!c) return '';
  if (c.open) return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0"><tr><td style="background:#2B3DB0;color:#F6ECE1;padding:24px;text-align:center;font-size:28px;font-weight:700;letter-spacing:.04em">EARLY ACCESS IS OPEN</td></tr></table>`;
  const cell = (n, l) => `<td align="center" style="padding:0 14px"><div style="font-size:48px;line-height:1;font-weight:700;color:#F6ECE1">${String(n).padStart(2, '0')}</div><div style="font-size:11px;letter-spacing:.16em;text-transform:uppercase;color:#F6ECE1;margin-top:6px">${l}</div></td>`;
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0"><tr><td align="center" style="background:#2B3DB0;padding:26px 8px">
<table role="presentation" cellpadding="0" cellspacing="0"><tr>${cell(c.days, 'days')}${cell(c.hours, 'hours')}${cell(c.minutes, 'minutes')}</tr></table>
<div style="color:#F6ECE1;font-size:13px;margin-top:16px">until early access opens<br>${esc(day(c.at))}</div></td></tr></table>`;
}

export function waitlistWelcome(entry, { launchAt = '', base = '' } = {}) {
  const no = pad(entry.number);
  const c = countdown(launchAt);
  const access = c ? (c.open ? 'Your early access has begun.' : `Your early access begins on ${day(c.at)}.`) : 'You will hear from us the moment early access begins.';
  const subject = c && !c.open ? `An invitation to the unchosen — ${left(c)} to go` : 'An invitation to the unchosen';
  const paras = [
    'Welcome to ARSH.',
    'For those who never quite fit the mould. For the imperfect, the unfinished, and those still figuring it out.',
    'You belong here.',
    'You’ve secured your place on our waitlist, and with it comes an invitation to experience our first collection before the rest of the universe.',
    access,
    '25 pieces of each design. Never to be reproduced.',
    'The countdown has begun.',
  ];
  const text = `AN INVITATION TO THE UNCHOSEN.\n\n${paras.join('\n\n')}\n\n${c && !c.open ? `${left(c)} to go.\n\n` : ''}Until then, stay unchosen.\n\n— ARSH\n\nYour waitlist number: No. ${no}${base ? `\nLive countdown: ${base}/waitlist` : ''}`;
  const p = (t, extra = '') => `<p style="margin:0 0 18px;${extra}">${esc(t)}</p>`;
  const html = shell({ base, preheader: 'You’ve secured your place on the ARSH waitlist.', body:
    `${heading('An invitation to the unchosen.')}
${paras.slice(0, 5).map((t, i) => p(t, i === 0 ? 'font-weight:700;' : i === 4 ? 'font-weight:700;color:#A51D1E;' : '')).join('\n')}
${paras.slice(5).map((t) => p(t)).join('\n')}
${countdownBlock(c)}
<p style="margin:0 0 18px">Until then, stay unchosen.</p>
<p style="margin:0 0 24px;font-weight:700">— ARSH</p>
<p style="margin:0;font-size:12px;letter-spacing:.14em;text-transform:uppercase">Your waitlist number: No. ${no}${base ? ` · <a href="${base}/waitlist" style="color:#0D0D0D">Live countdown</a>` : ''}</p>` });
  return { to: entry.email, subject, text, html };
}

/** A message the owner writes in the admin to the whole list. Blank lines make paragraphs; {name} becomes the person's name. */
export function waitlistBroadcast(entry, { subject, message, base = '', plain = false }) {
  const first = String(entry.name || '').trim().split(/\s+/)[0];
  const fill = (t) => String(t).replace(/\{name\}/gi, first || 'there');
  const paras = fill(message).split(/\n\s*\n/).map((t) => t.trim()).filter(Boolean);
  // A personal note: just the words, as if typed by hand. No logo, no heading; the sender signs it in the message.
  if (plain) return { to: entry.email, subject: fill(subject), text: `${paras.join('\n\n')}\n\n\nYou are getting this because you joined the ARSH waitlist. If you would rather not hear from us, reply and say so.` };
  const html = shell({ base, footer: 'You are receiving this because you joined the ARSH waitlist. Reply to this email to be removed.', preheader: paras[0]?.slice(0, 110) || subject, body:
    `${heading(fill(subject).replace(/^\[Test\]\s*/, ''))}
${paras.map((t) => `<p style="margin:0 0 18px">${esc(t).replace(/\n/g, '<br>')}</p>`).join('\n')}
<p style="margin:24px 0 0;font-weight:700">— ARSH</p>` });
  return { to: entry.email, subject: fill(subject), text: `${paras.join('\n\n')}\n\n— ARSH\n\nARSH · Lahore, Pakistan\nYou are receiving this because you joined the ARSH waitlist. Reply to this email to be removed.`, html };
}

/** Scheduled countdown emails: 't7' (one week), 't1' (the day before), 'open' (it is open). */
export function waitlistReminder(entry, kind, { launchAt = '', base = '' } = {}) {
  const c = countdown(launchAt);
  const hello = entry.name ? `${entry.name},` : 'Hello,';
  const copy = {
    t7: { title: 'One week to go.', subject: 'ARSH — one week to go', line: 'One week until your early access begins.' },
    t1: { title: 'Tomorrow.', subject: 'ARSH — tomorrow', line: 'Your early access begins tomorrow.' },
    open: { title: 'You are in.', subject: 'ARSH — your early access has begun', line: 'Your early access has begun. The first collection is open to you.' },
  }[kind];
  const link = kind === 'open' ? `${base}/` : `${base}/waitlist`;
  const text = `${hello}\n\n${copy.line}\n${c && !c.open ? `\n${left(c)} to go · ${when(c.at)}\n` : ''}\n${link}\n\n— ARSH`;
  const html = shell({ base, preheader: copy.line, body:
    `${heading(copy.title)}
<p style="margin:0 0 8px;font-weight:700">${esc(hello)}</p><p style="margin:0">${esc(copy.line)}</p>
${countdownBlock(c)}
${button(link, kind === 'open' ? 'Enter ARSH' : 'See the live countdown')}
<p style="margin:0;font-weight:700">— ARSH</p>` });
  return { to: entry.email, subject: copy.subject, text, html };
}

export function waitlistInvite(entry, base) {
  const hello = entry.name ? `${entry.name},` : 'Hello,';
  const html = shell({ base, preheader: 'The first collection is open, and you are invited.', body:
    `${heading('You are invited.')}
<p style="margin:0 0 6px;font-weight:700">${esc(hello)}</p>
<p style="margin:0 0 24px">The first collection is open, and you are invited.</p>
${button(`${base}/#collection`, 'See the collection')}
<p style="margin:0 0 6px">Unchosen but still here.</p>
<p style="margin:0;font-weight:700">— ARSH</p>` });
  return {
    to: entry.email,
    subject: 'ARSH — the first collection is open',
    text: `${entry.name ? `${entry.name},\n\n` : ''}The first collection is open, and you are invited.\n\n${base}/#collection\n\nUnchosen but still here.\n\n— ARSH`,
    html,
  };
}

export function waitlistAlert(entry, to, base) {
  return {
    to,
    subject: `Waitlist No. ${pad(entry.number)} — ${entry.name || entry.email}`,
    text: `${entry.name || '(no name)'} <${entry.email}> joined the waitlist (${entry.source}).\n\n${base}/admin/#/waitlist`,
  };
}

/** The "data bank" copy: every detail of a new signup, to the address chosen in Settings. */
export function waitlistDataBank(entry, to) {
  const rows = [['Number', pad(entry.number)], ['Name', entry.name], ['Email', entry.email], ['Phone', entry.phone], ['City', entry.city],
    ['Interested in', [entry.interest, entry.article, entry.product_name].filter(Boolean).join(' — ')], ['Size', entry.size], ['Heard from', entry.heard_from],
    ['Source', entry.source], ['Joined', new Date(entry.created_at || Date.now()).toISOString()]];
  return { to, subject: `[ARSH data bank] ${pad(entry.number)} — ${entry.email}`, text: rows.map(([k, v]) => `${k}: ${v || '—'}`).join('\n') };
}

/** The whole list as a CSV attachment. */
export function waitlistDataBankExport(csv, count, to) {
  return {
    to,
    subject: `[ARSH data bank] Waitlist export — ${count} ${count === 1 ? 'person' : 'people'}`,
    text: `The full ARSH waitlist (${count} ${count === 1 ? 'entry' : 'entries'}) is attached as a CSV.\n\nSent ${new Date().toISOString()}.`,
    attachments: [{ filename: 'arsh-waitlist.csv', content: Buffer.from(csv, 'utf8').toString('base64') }],
  };
}
