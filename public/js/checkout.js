import { loadShop, bag, resolve, totals, money, api } from './shop.js';
import { initGrain } from './sections.js';
import { track, contents } from './track.js';

const $ = (s) => document.querySelector(s);
const form = $('#checkout');
const status = $('#checkout-status');
const place = $('#place');
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const METHODS = {
  cod: ['Cash on delivery', 'Pay the courier when your order arrives.'],
  bank: ['Bank transfer', 'We send our account details with your confirmation. Your order ships once payment is received.'],
  safepay: ['Card or wallet', 'Pay securely with Safepay: debit or credit card, or a mobile wallet. You finish paying on the next page.'],
};

document.body.append(Object.assign(document.createElement('div'), { className: 'grain' }));
initGrain();

const setStatus = (state, text) => { status.dataset.state = state; status.textContent = text; };

const shop = await loadShop();

// Country list: names from the browser, Pakistan first.
const CODES = 'AF AL DZ AD AO AG AR AM AU AT AZ BS BH BD BB BY BE BZ BJ BT BO BA BW BR BN BG BF BI KH CM CA CV CF TD CL CN CO KM CG CD CR CI HR CU CY CZ DK DJ DM DO EC EG SV GQ ER EE SZ ET FJ FI FR GA GM GE DE GH GR GD GT GN GW GY HT HN HK HU IS IN ID IR IQ IE IL IT JM JP JO KZ KE KI KW KG LA LV LB LS LR LY LI LT LU MO MG MW MY MV ML MT MH MR MU MX FM MD MC MN ME MA MZ MM NA NR NP NL NZ NI NE NG KP MK NO OM PW PS PA PG PY PE PH PL PT PR QA RO RU RW KN LC VC WS SM ST SA SN RS SC SL SG SK SI SB SO ZA KR SS ES LK SD SR SE CH SY TW TJ TZ TH TL TG TO TT TN TR TM TV UG UA AE GB US UY UZ VU VA VE VN YE ZM ZW'.split(' ');
const names = new Intl.DisplayNames(['en'], { type: 'region' });
const country = $('#f-country');
country.append(...CODES.map((c) => names.of(c)).sort((a, b) => a.localeCompare(b)).map((n) => new Option(n)));
const abroad = () => country.value !== 'Pakistan';
const onCountry = () => { $('#province-pk').hidden = abroad(); $('#province-intl').hidden = !abroad(); setStatus('', ''); render(); };
country.addEventListener('change', onCountry);
if (shop.dispatch) { $('#sum-dispatch').textContent = `Orders are dispatched on ${shop.dispatch}.`; $('#sum-dispatch').hidden = false; }
const NO_RATE = 'Shipping outside Pakistan is not priced yet. Please email studio@arsh.ltd and we will help you order.';

let started = false; // InitiateCheckout: once per visit to this page, when there is something to buy
const paidWith = new Set(); // AddPaymentInfo: once per payment method, so a retry after an error is not counted again

function render() {
  const rows = resolve(shop).filter((r) => r.variant.available);
  const empty = rows.length === 0 || !shop.shopOpen;
  $('#checkout-empty').hidden = !empty;
  form.hidden = empty;
  if (empty) return rows;
  $('#summary-lines').replaceChildren(...rows.map((r) => {
    const li = document.createElement('li');
    li.className = 'summary__line';
    li.innerHTML = '<img alt="" width="48" height="120"><div><p></p><p class="ui"></p></div><p class="ui"></p>';
    li.querySelector('img').src = r.product.image;
    li.querySelector('div p').textContent = r.product.name;
    li.querySelector('div p.ui').textContent = `Size ${r.variant.size} × ${r.quantity}`;
    li.querySelector(':scope > p.ui').textContent = money(r.total, shop.currency);
    return li;
  }));
  const t = totals(shop, rows, country.value);
  $('#sum-subtotal').textContent = money(t.subtotal, shop.currency);
  if (t.shipping === null) setStatus('error', NO_RATE);
  place.disabled = t.shipping === null;
  $('#sum-shipping').textContent = t.shipping === null ? 'On request' : t.shipping ? money(t.shipping, shop.currency) : 'Complimentary';
  $('#sum-total').textContent = money(t.total, shop.currency);
  if (!started) { started = true; track('InitiateCheckout', { ...contents(rows), value: t.subtotal }); }
  return rows;
}

$('#payment-methods').replaceChildren(...shop.paymentMethods.filter((m) => METHODS[m]).map((m, i) => {
  const label = document.createElement('label');
  label.innerHTML = '<input type="radio" name="paymentMethod"><strong></strong><span></span>';
  const input = label.querySelector('input');
  input.value = m;
  input.checked = i === 0;
  label.querySelector('strong').textContent = METHODS[m][0];
  label.querySelector('span').textContent = METHODS[m][1];
  return label;
}));

onCountry();
bag.on(render);
form.addEventListener('input', (e) => { if (e.target.getAttribute('aria-invalid') === 'true') e.target.setAttribute('aria-invalid', 'false'); });

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = new FormData(form);
  const v = (k) => String(f.get(k) || '').trim();
  // Client checks mirror the server's; the server is the authority.
  const checks = [['name', v('name').length >= 2], ['email', EMAIL.test(v('email'))], ['phone', /^[+\d][\d\s-]{6,}$/.test(v('phone'))],
    ['line1', v('line1').length >= 3], ['city', v('city').length >= 2]];
  let first = null;
  for (const [k, ok] of checks) {
    const input = form.elements[k];
    input.setAttribute('aria-invalid', ok ? 'false' : 'true');
    if (!ok && !first) first = input;
  }
  if (first) { setStatus('error', 'Please complete the highlighted fields.'); first.focus(); return; }

  const rows = render();
  if (!rows.length) return;
  place.disabled = true;
  setStatus('pending', 'Placing your order');
  const method = v('paymentMethod');
  if (!paidWith.has(method)) { paidWith.add(method); track('AddPaymentInfo', { ...contents(rows), value: totals(shop, rows, country.value).subtotal, payment_method: method }); }
  try {
    const res = await api('/api/orders', {
      method: 'POST',
      body: {
        items: rows.map((r) => ({ variantId: r.variantId, quantity: r.quantity })),
        paymentMethod: v('paymentMethod'),
        customer: {
          name: v('name'), email: v('email'), phone: v('phone'), certificateName: v('certificateName') || v('name'), notes: v('notes'),
          address: { line1: v('line1'), line2: v('line2'), city: v('city'), province: abroad() ? v('region') : v('province'), postal: v('postal'), country: country.value },
        },
      },
    });
    bag.clear();
    if (res.redirect) { setStatus('pending', 'Taking you to Safepay to pay'); location.href = res.redirect; return; }
    location.href = `/order?n=${encodeURIComponent(res.number)}&t=${encodeURIComponent(res.token)}&new=1`;
  } catch (err) {
    setStatus('error', err.message);
    place.disabled = false;
  }
});
