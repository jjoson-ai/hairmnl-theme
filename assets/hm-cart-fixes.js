/*
 * Cart page and slide-out fixes (bd seo-platform-crtfx).
 * After a cart change, re-renders the free-shipping line and the recommendations on the
 * server, says when a recommended item was added, keeps a Check Out bar on phones, and
 * reports a cart view to Google Analytics when the slide-out opens.
 * MIGRATION-DEBT: bespoke; ports as-is (plain DOM + fetch, needs theme:cart:change).
 */
(function () {
  'use strict';

  var timer = null;
  var latest = {}; // newest request per scope, so a slow older answer never wins
  // The cart the page's line and row were last drawn for (see data-hm-sig in the Liquid).
  var first = document.querySelector('[data-hm-sig]');
  var seen = first ? first.getAttribute('data-hm-sig') : null;

  function signature(cart) {
    if (!cart || !cart.items || cart.total_price == null) return null;
    return cart.total_price + '|' + cart.items.map(function (i) { return i.key + 'x' + i.quantity + ','; }).join('');
  }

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
    var run = latest[scope] = (latest[scope] || 0) + 1;
    var cartUrl = (window.theme && window.theme.routes && window.theme.routes.cart) || '/cart';
    fetch(cartUrl + '?section_id=' + section)
      .then(function (r) {
        if (!r.ok) throw new Error(section + ' ' + r.status);
        return r.text();
      })
      .then(function (html) {
        if (run !== latest[scope]) return; // a newer request is already on its way
        var doc = new DOMParser().parseFromString(html, 'text/html');
        all('[data-hm-' + scope + ']').forEach(function (box) {
          var name = box.getAttribute('data-hm-' + scope);
          var part = doc.querySelector('[data-hm-part="' + name + '"]');
          if (!part || box.hmHtml === part.innerHTML) return;
          box.hmHtml = part.innerHTML;
          fill(box, part.innerHTML);
          // snippets/vertex-recs-instrumentation.liquid counts a row put in after page load.
          if (name === 'rail') {
            document.dispatchEvent(new CustomEvent('hm:rail:rendered', { bubbles: true, detail: { root: box } }));
          }
        });
      })
      .catch(function (e) {
        seen = null; // not drawn: try again at the next cart event
        console.warn('[hm-cart]', e);
      });
  }

  // The same formatter the cart page uses for its own total.
  function money(cents) {
    var currency = window.themeVendor && window.themeVendor.themeCurrency;
    var format = window.theme && window.theme.moneyFormat;
    if (currency && format) return currency.formatMoney(cents, format);
    return '₱' + (cents / 100).toLocaleString('en-PH', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function total(cart) {
    if (!cart || cart.total_price == null) return;
    var node = document.querySelector('[data-hm-bar-total]');
    if (node) node.innerHTML = money(cart.total_price);
    var bar = document.querySelector('[data-hm-bar]');
    if (bar) bar.hidden = !cart.item_count;
  }

  // The theme redraws the rows after a removal but never switches the cart page to its
  // empty state, so Subtotal 0 and Check Out stayed until a reload.
  function showEmptyPage() {
    var page = document.querySelector('.cart__template');
    if (!page) return;
    var empty = page.querySelector('[data-cart-empty]');
    var full = page.querySelector('[data-cart-form]');
    if (empty) empty.classList.remove('cart--hidden');
    if (full) full.classList.add('cart--hidden');
  }

  document.addEventListener('theme:cart:change', function (e) {
    var cart = e.detail && e.detail.cart;
    total(cart);
    // Later than the theme, which unhides the full cart after it sends this event.
    if (cart && cart.item_count === 0) setTimeout(showEmptyPage, 0);
    if (cart && cart.items) {
      lastCart = cart;
      if (adding) {
        // The theme asks for the cart itself when it opens for the first time. That answer is the
        // old cart, and it can come after the add: then wait on, and draw again for the right one.
        var old = signature(cart) === adding.sig;
        if (!adding.ok || (old && !adding.now)) {
          adding.before = cart;
          adding.late = adding.ok;
          adding.first = false;
        } else if (old && adding.first) {
          // It came last of all: the theme now holds the old cart, so give it the current one.
          adding.first = false;
          adding.late = true;
          announceCart();
        } else {
          if (adding.late) setTimeout(redraw, 0); // after the theme's own listener has the new cart
          adding.late = false;
          adding.now = cart;
        }
      }
      // Closed before the item came in: count it when the shopper opens the slide-out again.
      if (adding && adding.now && !adding.drawer.classList.contains('drawer--visible')) viewWaiting = false;
      if (viewWaiting && !(adding && !adding.now)) reportView();
    }
    // The theme announces the cart on page load too: nothing to redraw when it is the same cart.
    var sig = signature(cart);
    if (sig && sig === seen) return;
    seen = sig;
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

  // Shopify reports view_cart for the cart page only, so the slide-out was never counted.
  // The event does not bubble, hence the capture listener.
  var lastCart = null;
  var viewWaiting = false; // opened before the cart was known

  function reportView() {
    viewWaiting = false;
    if (!lastCart.item_count || typeof window.gtag !== 'function') return;
    window.gtag('event', 'view_cart', {
      currency: lastCart.currency, value: lastCart.total_price / 100, cart_surface: 'drawer',
    });
  }

  document.addEventListener('theme:drawer:open', function (e) {
    var drawer = e.target;
    if (!drawer.matches || !drawer.matches('[data-drawer="drawer-cart"]')) return;
    if (drawer.classList.contains('drawer--visible')) return; // an add inside the open slide-out
    if (e.detail && e.detail.hmPending) viewWaiting = true; // count it once the added item is in
    else if (lastCart) reportView();
    else viewWaiting = true;
  }, true);

  // Open the slide-out on the tap, not after the add and the cart have come back.
  // ok: the add worked. sig, before: the cart without the new item. now: the cart with it, once known.
  // first: the theme may still be asking for the cart. late: draw again once the right cart is known.
  var adding = null;

  function waiting(drawer, on) {
    drawer.classList.toggle('hm-adding', on);
    drawer.querySelector('[data-hm-adding]').hidden = !on;
  }

  function announceCart() {
    var root = (window.theme && window.theme.routes && window.theme.routes.cart) || '/cart';
    fetch(root + '.js')
      .then(function (r) {
        if (!r.ok) throw new Error('cart ' + r.status);
        return r.json();
      })
      .then(function (cart) {
        document.dispatchEvent(new CustomEvent('theme:cart:change', { bubbles: true, detail: { cart: cart } }));
      })
      .catch(function (e) { console.warn('[hm-cart]', e); });
  }

  function redraw() {
    document.dispatchEvent(new CustomEvent('theme:cart:reload', { bubbles: true }));
  }

  function endAdding() {
    if (!adding) return;
    adding.observer.disconnect();
    clearTimeout(adding.timer);
    waiting(adding.drawer, false);
    adding = null;
  }

  function startAdding(button, drawer) {
    endAdding();
    if (!drawer.querySelector('[data-hm-adding]')) return;
    var observer = new MutationObserver(function () {
      // The theme removes "loading" when the add ends and adds "has-success" if it worked.
      if (button.classList.contains('loading')) return;
      observer.disconnect();
      if (button.classList.contains('has-success')) {
        adding.ok = true; // the wait ends when the new rows are drawn
        return;
      }
      endAdding();
      viewWaiting = false;
      // Close it so the error under the product button can be read.
      drawer.dispatchEvent(new CustomEvent('theme:drawer:close', { bubbles: false }));
    });
    observer.observe(button, { attributes: true, attributeFilter: ['class'] });
    adding = {
      drawer: drawer, observer: observer, timer: setTimeout(endAdding, 12000),
      ok: false, late: false, first: !lastCart, sig: seen, before: lastCart, now: null,
    };
    waiting(drawer, true);
    drawer.dispatchEvent(new CustomEvent('theme:drawer:open', { bubbles: false, detail: { hmPending: true } }));
  }

  document.addEventListener('click', function (e) {
    var button = e.target.closest && e.target.closest('[data-add-to-cart]');
    var drawer = document.querySelector('[data-drawer="drawer-cart"]');
    if (!button || !drawer) return;
    if (button.closest('[data-upsell-holder], [data-drawer="drawer-cart"]')) return;
    // Next tick: the theme marks the button "loading" only when it really adds in the background.
    setTimeout(function () {
      if (button.classList.contains('loading') && !drawer.classList.contains('drawer--visible')) startAdding(button, drawer);
    }, 0);
  }, true);

  var lines = document.querySelector('[data-drawer="drawer-cart"] [data-line-items]');

  function rowsShow(cart) {
    if (!cart || !cart.items || lines.querySelectorAll('[data-cart-item]').length !== cart.items.length) return false;
    return Array.prototype.every.call(lines.querySelectorAll('[data-update-cart]'), function (input) {
      return cart.items.some(function (i) {
        return i.key === input.getAttribute('data-update-cart') && String(i.quantity) === input.getAttribute('value');
      });
    });
  }

  if (lines && window.MutationObserver) {
    new MutationObserver(function () {
      // Opening also makes the theme fetch the rows of the old cart. They are not the end of the
      // wait, and when they arrive after the new ones they have to be drawn again.
      if (!adding || !adding.now) return;
      if (rowsShow(adding.before)) {
        adding.before = null; // once is enough
        redraw();
        return;
      }
      waiting(adding.drawer, false);
    }).observe(lines, { childList: true });
  }

  // Cart page: "Recently viewed" should not offer what is already in the cart.
  var recent = document.querySelector('.cart__template') && document.querySelector('[data-recent-wrapper]');

  function hideInCart() {
    if (!recent || !lastCart || !lastCart.items) return;
    var inCart = {};
    lastCart.items.forEach(function (i) { inCart[i.handle] = true; });
    var cards = Array.prototype.slice.call(recent.querySelectorAll('[data-grid-item]'));
    var left = 0;
    var changed = false;
    var photo = null;
    cards.forEach(function (card) {
      var link = card.querySelector('a[href*="/products/"]');
      var match = link && link.getAttribute('href').match(/\/products\/([^/?#]+)/);
      var hide = !!match && inCart[match[1]] === true;
      // Hide the slider's own slide, or an empty slot stays in the row.
      var slide = card.closest('.product-grid-slide') || card;
      if (slide.classList.contains('hm-in-cart') !== hide) changed = true;
      slide.classList.toggle('hm-in-cart', hide);
      if (hide) return;
      left += 1;
      photo = photo || card.querySelector('[data-grid-slide], .product-grid-item__media');
    });
    var slider = recent.querySelector('[data-slider]');
    // The theme places the arrows by the first card's photo, which may now be hidden.
    if (slider && photo && photo.offsetHeight) slider.style.setProperty('--buttons-top', photo.offsetHeight / 2 + 'px');
    // Close the gap once the slider runs. Its resize() does nothing on phones (assets/vendor.js).
    var Flickity = window.themeVendor && window.themeVendor.Flickity;
    var running = changed && slider && Flickity && Flickity.data(slider);
    if (running) running.reposition();
    var section = recent.closest('.section-recent') || recent;
    section.classList.toggle('hm-in-cart', cards.length > 0 && left === 0);
  }

  if (recent && window.MutationObserver) {
    // The theme fills the row after the page loads.
    new MutationObserver(hideInCart).observe(recent, { childList: true, subtree: true });
    document.addEventListener('theme:cart:change', hideInCart);
  }

  var GATE = '.cart__template [data-checkout-gate]';
  var bar = document.querySelector('[data-hm-bar]');
  var checkout = document.querySelector(GATE);
  if (bar && checkout) {
    // Clicking the real button keeps everything attached to it, such as the rewards check.
    bar.querySelector('button').addEventListener('click', function () {
      var real = document.querySelector(GATE);
      if (real) real.click();
    });
    if ('IntersectionObserver' in window) {
      new IntersectionObserver(function (entries) {
        bar.classList.toggle('is-off', entries[entries.length - 1].isIntersecting);
      }).observe(checkout);
    }
  }
})();
