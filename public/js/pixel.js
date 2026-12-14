// Meta Pixel base code: one shared copy, loaded in the <head> of every public page (the admin is left out).
// Events beyond PageView fire from the page scripts, always guarded with `if (window.fbq)` so a blocked pixel
// can never break a form: Lead after a waitlist sign-up succeeds, ViewContent when a product panel opens.
!function (f, b, e, v, n, t, s) {
  if (f.fbq) return; n = f.fbq = function () {
    n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments);
  };
  if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = '2.0';
  n.queue = []; t = b.createElement(e); t.async = !0;
  t.src = v; s = b.getElementsByTagName(e)[0];
  s.parentNode.insertBefore(t, s);
}(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
fbq('init', '4739197586321822');
fbq('track', 'PageView');
