/*
 * Cart page and slide-out fixes (bd seo-platform-crtfx).
 * After a cart change, re-renders the free-shipping line and the recommendations on the
 * server, says when a recommended item was added, and keeps a Check Out bar on phones.
 */
(function () {
  'use strict';

  var timer = null;
  var runs = 0;

  function all(selector) {
    return Array.prototype.slice.call(document.querySelectorAll(selector));
  }

  // Inline scripts in fetched HTML do not run by themselves.
  function fill(box, html) {
    box.innerHTML = html;
    Array.prototype.forEach.call(box.querySelectorAll('script'), function (old) {
      var fresh = document.createElement('script');
      Array.prototype.forEach.call(old.attributes, function (a) { fresh.setAttribute(a.name, a.value); });
      fresh.textContent = old.textContent;
      old.parentNode.replaceChild(fresh, old);
    });
  }

  function refresh(section, scope) {
    if (!all('[data-hm-' + scope + ']').length) return;
    var run = ++runs;
    fetch('/cart?section_id=' + section)
      .then(function (r) {
        if (!r.ok) throw new Error(section + ' ' + r.status);
        return r.text();
      })
      .then(function (html) {
        if (run < runs - 1) return; // a newer pair of requests is already on its way
        var doc = new DOMParser().parseFromString(html, 'text/html');
        all('[data-hm-' + scope + ']').forEach(function (box) {
          var part = doc.querySelector('[data-hm-part="' + box.getAttribute('data-hm-' + scope) + '"]');
          if (part && box.hmHtml !== part.innerHTML) {
            box.hmHtml = part.innerHTML;
            fill(box, part.innerHTML);
          }
        });
      })
      .catch(function (e) { console.warn('[hm-cart]', e); });
  }

  function total(cart) {
    var node = document.querySelector('[data-hm-bar-total]');
    if (node && cart) node.textContent = '₱ ' + (cart.total_price / 100).toLocaleString('en-PH');
    var bar = document.querySelector('[data-hm-bar]');
    if (bar && cart) bar.hidden = !cart.item_count;
  }

  document.addEventListener('theme:cart:change', function (e) {
    total(e.detail && e.detail.cart);
    clearTimeout(timer);
    timer = setTimeout(function () {
      refresh('api-cart-extras', 'drawer');
      refresh('api-cart-page-extras', 'page');
    }, 200);
  });

  // Fired by the recommendation card's add button (hairmnl-common.js section 10).
  document.addEventListener('hm:rail:added', function () {
    var rows = document.querySelector('.cart__template [data-line-items]');
    if (!rows) return;
    var note = document.querySelector('[data-hm-added]');
    if (!note) {
      note = document.createElement('p');
      note.className = 'hm-added';
      note.setAttribute('data-hm-added', '');
      note.setAttribute('role', 'status');
      rows.parentNode.insertBefore(note, rows);
    }
    note.textContent = 'Added to your cart.';
    note.hidden = false;
    note.scrollIntoView({ block: 'center', behavior: 'smooth' });
    clearTimeout(note.hmTimer);
    note.hmTimer = setTimeout(function () { note.hidden = true; }, 5000);
  });

  var bar = document.querySelector('[data-hm-bar]');
  var checkout = document.querySelector('.cart__template [data-checkout-gate]');
  if (bar && checkout) {
    // Clicking the real button keeps everything attached to it, such as the rewards check.
    bar.querySelector('button').addEventListener('click', function () { checkout.click(); });
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (entries) {
        bar.classList.toggle('is-off', entries[0].isIntersecting);
      }).observe(checkout);
    }
  }
})();
