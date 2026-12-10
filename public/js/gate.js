// Launch gate for the main site pages (loaded in <head>, before anything paints).
// While the site is in the "waitlist" phase (Admin → Overview), visitors are sent to /waitlist.
// The page stays invisible until the answer arrives; if the check fails the page is shown rather than locking people out.
(function () {
  var d = document.documentElement, shown = false;
  function show() { if (!shown) { shown = true; d.style.visibility = ''; } }
  d.style.visibility = 'hidden';
  // Test mode (www.arsh.ltd/test): a fixed strip so nobody mistakes it for the live shop.
  function banner() {
    var go = function () {
      var b = document.createElement('div');
      b.setAttribute('role', 'status');
      b.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483000;background:#F23B35;color:#F6ECE1;font:600 12px/1.4 Helvetica,Arial,sans-serif;letter-spacing:.08em;text-transform:uppercase;text-align:center;padding:8px 12px calc(8px + env(safe-area-inset-bottom))';
      b.innerHTML = 'Test mode — orders are saved as tests and use no stock · <a href="/test?off=1" style="color:inherit">Leave test mode</a>';
      document.body.appendChild(b);
    };
    if (document.body) go(); else document.addEventListener('DOMContentLoaded', go);
  }
  setTimeout(show, 4000);
  fetch('/api/launch', { credentials: 'same-origin', cache: 'no-store' })
    .then(function (r) { return r.json(); })
    .then(function (j) { if (j && j.gated) location.replace('/waitlist'); else { show(); if (j && j.test) banner(); } })
    .catch(show);
})();
