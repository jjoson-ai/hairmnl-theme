/*
 * Cart side of our own free gifts (bd seo-platform-bgs.3).
 * Runs hm-gift-engine.js when the cart changes, then adds or removes gift lines.
 * Loaded only when the theme setting "hm_gifts_enabled" is on. Never run next to
 * BOGOS: two apps managing the same gift lines would fight.
 * Also takes over "Buy it now" for products that earn an automatic gift, because that button
 * skips the cart (window.HMGifts.settle() is for other add-then-checkout buttons).
 * MIGRATION-DEBT: bespoke; ports as-is (plain DOM + fetch, needs theme:cart:change).
 */
(function () {
  'use strict';

  var script = document.currentScript;
  var Engine = window.HMGiftEngine;
  var STATE = 'hm-gift-state';
  var MAX_WRITES = 5; // rounds of cart writes allowed in 10 seconds, so a fault can't loop
  var RETRY_MS = 2000;
  var PATIENCE_MS = 6000; // how long a shopper on the way to checkout waits for gifts
  var offersPromise = null;
  var stock = {};
  var pictures = {}; // gift's real variant id -> image address
  var running = false;
  var again = false;
  var failed = {}; // gifts Shopify refused on this page
  var tries = {}; // gift adds that failed some other way, such as a dropped connection
  var maybeEmpty = true; // the cart was empty when last read, or has not been read yet
  var writes = [];
  var retrying = false; // a failed gift add is waiting for its second try
  var waiting = []; // callers waiting for the cart to hold its gifts
  var loaded = null; // offers, once fetched
  var bypass = false; // the next Buy it now click is left to Shopify
  var buying = null; // the Buy it now button we are busy with
  var bought = null; // the cart line Buy it now just made, until it is saved

  function json(url, options) {
    return fetch(url, options).then(function (r) {
      if (!r.ok) {
        var error = new Error(url + ' ' + r.status);
        error.status = r.status;
        throw error;
      }
      return r.json();
    });
  }

  function post(url, body) {
    return json(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
  }

  // What we remember about one cart: picked gifts, gifts it held after our last pass, and
  // gifts the shopper took out. A new cart starts clean.
  function readState(cart) {
    var token = String(cart.token || '').split('?')[0];
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem(STATE)); } catch (e) {
      console.warn('[hm-gifts] saved state unreadable', e);
    }
    return saved && saved.cart === token ? saved : { cart: token, choices: {}, held: [], declined: [] };
  }

  function saveState(state) {
    try { localStorage.setItem(STATE, JSON.stringify(state)); } catch (e) {
      console.warn('[hm-gifts] state not saved', e);
    }
  }

  // A gift we had put in the cart that is gone was taken out by the shopper: leave it out.
  function noteRemovals(state, items) {
    var gone = state.held.filter(function (id) {
      return !items.some(function (i) { return i.variant_id === id; });
    });
    state.held = state.held.filter(function (id) { return gone.indexOf(id) === -1; });
    state.declined = state.declined.concat(gone);
    Object.keys(state.choices).forEach(function (offerId) {
      state.choices[offerId] = state.choices[offerId].filter(function (id) { return gone.indexOf(id) === -1; });
    });
  }

  // A gift already in the cart counts as chosen, e.g. after storage was cleared.
  function choicesFor(items, state) {
    var choices = {};
    items.forEach(function (i) {
      var from = i.properties && i.properties[Engine.PROPERTY];
      if (!from) return;
      from.split(',').forEach(function (id) { (choices[id] = choices[id] || []).push(i.variant_id); });
    });
    Object.keys(state.choices).forEach(function (id) { choices[id] = state.choices[id]; });
    return choices;
  }

  // The JSON a section holds, for data that only Liquid can give.
  function sectionData(url, name) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error(name + ' ' + r.status);
      return r.text();
    }).then(function (html) {
      var el = new DOMParser().parseFromString(html, 'text/html').querySelector('[data-' + name + ']');
      return JSON.parse(el.textContent);
    });
  }

  // The offers are a theme file, or what the team entered in admin (sections/hm-gift-offers.liquid).
  function offers() {
    if (!offersPromise) {
      var url = script.getAttribute('data-offers');
      var from = url.indexOf('section_id=') === -1 ? json(url) : sectionData(url, 'hm-gift-offers');
      offersPromise = from.then(function (d) {
        loaded = d.offers;
        return d.offers;
      }).catch(function (e) {
        offersPromise = null; // a blip must not turn gifts off until the next page
        throw e;
      });
    }
    return offersPromise;
  }

  // The ₱0 gift copy is untracked, so stock is read from the original product.
  function loadStock(list) {
    var handles = {};
    list.forEach(function (o) {
      o.gifts.forEach(function (g) { if (g.stockHandle && !(g.stockHandle in stock)) handles[g.stockHandle] = true; });
    });
    return Promise.all(Object.keys(handles).map(function (handle) {
      return json('/products/' + handle + '.js').then(function (p) {
        stock[handle] = {};
        p.variants.forEach(function (v) {
          stock[handle][v.id] = v.available;
          pictures[v.id] = (v.featured_image && v.featured_image.src) || p.featured_image;
        });
      }).catch(function (e) {
        console.warn('[hm-gifts] stock unknown for ' + handle, e);
      });
    }));
  }

  function available(gift) {
    if (failed[gift.variantId]) return false;
    var p = stock[gift.stockHandle];
    return Boolean(p && p[gift.stockVariantId]); // unknown stock: do not give it away
  }

  function collections() {
    return sectionData('/cart?section_id=hm-gift-cart', 'hm-gift-cart');
  }

  function evaluate(list, cart) {
    var state = readState(cart);
    noteRemovals(state, cart.items);
    var result = Engine.evaluate({
      offers: list, items: cart.items, now: Date.now(), choices: choicesFor(cart.items, state), available: available,
    });
    // Once a declined gift is no longer earned, forget it: earning it again adds it again.
    state.declined = state.declined.filter(function (id) {
      return result.desired.some(function (d) { return d.variantId === id; });
    });
    result.desired = result.desired.filter(function (d) { return state.declined.indexOf(d.variantId) === -1; });
    result.declined = state.declined;
    saveState(state);
    return result;
  }

  // Most pages load with an empty cart, and the theme announces that cart again right after:
  // while the cart is empty, the cart alone is asked for. Once it holds something the three
  // requests go out together, so a gift is not kept waiting.
  function load() {
    var cart = json('/cart.js').then(function (c) {
      maybeEmpty = !c.items.length;
      return c;
    });
    if (!maybeEmpty) return Promise.all([offers(), cart, collections()]);
    return cart.then(function (c) {
      return c.items.length ? Promise.all([offers(), c, collections()]) : [[], c, {}];
    });
  }

  function sync() {
    if (running) { again = true; return; }
    running = true;
    retrying = false;
    var served = waiting.splice(0); // this pass reads the cart after they asked
    load().then(function (all) {
      var list = all[0];
      var cart = all[1];
      cart.items.forEach(function (i) { i.collections = all[2][i.key] || []; });
      // Only ask for the stock of gifts this cart could earn. Each offer is tried alone:
      // when a sold-out offer drops away, one it was blocking needs its stock too.
      var earnable = list.filter(function (o) {
        return Engine.evaluate({ offers: [o], items: cart.items, now: Date.now() }).applied.length;
      });
      return loadStock(earnable).then(function () {
        var result = evaluate(list, cart);
        render(list, result, cart);
        return apply(Engine.diff(cart.items, result.desired, list)).then(function (after) {
          remember(list, after || cart);
        });
      });
    }).catch(function (e) {
      console.error('[hm-gifts]', e);
    }).then(function () {
      running = false;
      if (retrying) waiting = served.concat(waiting);
      else served.forEach(function (done) { done(); });
      if (again) { again = false; sync(); }
    });
  }

  // Resolves once the cart holds its gifts, or when the shopper has waited long enough.
  function settle() {
    return new Promise(function (done) {
      waiting.push(done);
      setTimeout(done, PATIENCE_MS);
      sync();
    });
  }

  function remember(list, cart) {
    var gifts = Engine.giftVariantIds(list);
    var state = readState(cart);
    state.held = cart.items.map(function (i) { return i.variant_id; }).filter(function (id) { return gifts[id]; });
    if (bought) state.bought = bought;
    bought = null;
    saveState(state);
  }

  // Resolves to the cart after our writes, or null when nothing was written.
  function apply(changes) {
    var keys = Object.keys(changes.updates);
    if (!keys.length && !changes.additions.length) return Promise.resolve(null);
    var now = Date.now();
    writes = writes.filter(function (t) { return now - t < 10000; });
    if (writes.length >= MAX_WRITES) {
      console.error('[hm-gifts] stopped: the cart keeps changing', changes);
      return Promise.resolve(null);
    }
    writes.push(now);

    var wrote = false;
    var retry = false;
    function done() { wrote = true; }
    var chain = keys.length ? post('/cart/update.js', { updates: changes.updates }).then(done) : Promise.resolve();
    // One at a time: a sold-out gift must not stop the others. Shopify answers 422 for a gift
    // it will not sell, and that one is not tried again. Any other failure may be a blip, so
    // it gets one more try before the gift is given up for this page.
    changes.additions.forEach(function (item) {
      chain = chain.then(function () {
        return post('/cart/add.js', { items: [item] }).then(done, function (e) {
          tries[item.id] = (tries[item.id] || 0) + 1;
          if (e.status === 422 || tries[item.id] > 1) failed[item.id] = true;
          else retry = true;
          console.warn('[hm-gifts] could not add gift', item.id, e);
        });
      });
    });
    return chain.then(function () {
      if (retry) {
        retrying = true;
        setTimeout(sync, RETRY_MS);
      }
      return wrote ? json('/cart.js') : null;
    }).then(function (cart) {
      if (!cart) return null;
      document.dispatchEvent(new CustomEvent('theme:cart:change', { detail: { cart: cart }, bubbles: true }));
      document.dispatchEvent(new CustomEvent('theme:cart:reload', { bubbles: true }));
      return cart;
    });
  }

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  function picture(src) {
    var img = el('img', 'hm-gifts__picture');
    img.alt = ''; // the gift's name is next to it
    img.width = img.height = 56;
    img.src = src + (src.indexOf('?') === -1 ? '?' : '&') + 'width=112';
    return img;
  }

  // Plain first version. The look waits for the Figma prototype (bgs.6).
  function render(list, result, cart) {
    var byId = {};
    list.forEach(function (o) { byId[o.id] = o; });
    Array.prototype.forEach.call(document.querySelectorAll('[data-cart-form]'), function (form) {
      if (form.querySelector('[data-cart-form]')) return; // the cart page nests two: fill the inner one only
      var box = form.previousElementSibling;
      if (!box || !box.hasAttribute('data-hm-gifts')) {
        box = el('div', 'hm-gifts');
        box.setAttribute('data-hm-gifts', '');
        form.parentNode.insertBefore(box, form);
      }
      box.textContent = '';
      result.progress.filter(function (p) { return p.unit === 'amount'; })
        .sort(function (a, b) { return a.need - b.need; }).slice(0, 1).forEach(function (p) {
          var bar = el('div', 'hm-gifts__progress');
          bar.appendChild(el('p', '', 'Spend ₱' + Math.ceil(p.need / 100).toLocaleString('en-PH') + ' more for a free gift'));
          var meter = el('progress');
          meter.max = p.have + p.need;
          meter.value = p.have;
          bar.appendChild(meter);
          box.appendChild(bar);
        });
      result.pickers.forEach(function (picker) {
        var group = el('fieldset', 'hm-gifts__picker');
        group.appendChild(el('legend', '', 'Choose ' + picker.slots + ' free gift' + (picker.slots > 1 ? 's' : '')));
        picker.options.forEach(function (gift) {
          var on = picker.chosen.indexOf(gift.variantId) !== -1;
          var button = el('button', 'hm-gifts__option');
          button.type = 'button';
          if (pictures[gift.stockVariantId]) button.appendChild(picture(pictures[gift.stockVariantId]));
          button.appendChild(el('span', '', (on ? '✓ ' : '') + gift.title));
          button.setAttribute('aria-pressed', on ? 'true' : 'false');
          button.addEventListener('click', function () { choose(cart, picker, gift.variantId); });
          group.appendChild(button);
        });
        box.appendChild(group);
      });
      result.declined.forEach(function (id) {
        var gift = giftById(list, id);
        var back = el('button', 'hm-gifts__option', 'Add back free gift: ' + gift.title);
        back.type = 'button';
        back.addEventListener('click', function () { undecline(cart, id); });
        box.appendChild(back);
      });
    });
  }

  function giftById(list, id) {
    var found = null;
    list.forEach(function (o) { o.gifts.forEach(function (g) { if (g.variantId === id) found = g; }); });
    return found;
  }

  function undecline(cart, variantId) {
    var state = readState(cart);
    state.declined = state.declined.filter(function (id) { return id !== variantId; });
    saveState(state);
    sync();
  }

  function choose(cart, picker, variantId) {
    var state = readState(cart);
    var chosen = picker.chosen.filter(function (id) { return id !== variantId; });
    if (chosen.length === picker.chosen.length) chosen.push(variantId);
    state.choices[picker.offerId] = chosen.slice(-picker.slots);
    state.declined = state.declined.filter(function (id) { return id !== variantId; });
    saveState(state);
    sync();
  }

  // What Buy it now would order: the product form's variant, quantity and line properties.
  function productLine(form) {
    var data = form.querySelector('[data-hm-buy]');
    var id = form.querySelector('[name="id"]');
    if (!data || !id) return null;
    var product = JSON.parse(data.textContent);
    var variantId = Number(id.value);
    var qtyField = form.querySelector('[name="quantity"]');
    var quantity = (qtyField && parseInt(qtyField.value, 10)) || 1;
    var properties = {};
    Array.prototype.forEach.call(form.elements, function (field) {
      var name = /^properties\[(.+)\]$/.exec(field.name || '');
      if (!name || !field.value) return;
      if ((field.type === 'checkbox' || field.type === 'radio') && !field.checked) return;
      properties[name[1]] = field.value;
    });
    return {
      add: { id: variantId, quantity: quantity, properties: properties },
      cartLine: {
        variant_id: variantId, quantity: quantity, vendor: product.vendor, collections: product.collections,
        original_line_price: (product.prices[variantId] || 0) * quantity,
      },
    };
  }

  function lineMark(line) { return line.key + ' x' + line.quantity; }

  // Makes the cart hold what Buy it now would order. Resolves to whether that is all it holds.
  // A shopper who comes back from checkout and presses again must not get it twice, and what
  // an earlier Buy it now left behind goes when another product is bought.
  function putInCart(add, cart) {
    var gifts = Engine.giftVariantIds(loaded);
    var lines = cart.items.filter(function (i) { return !gifts[i.variant_id]; });
    var same = lines.filter(function (i) {
      return i.variant_id === add.id && JSON.stringify(i.properties || {}) === JSON.stringify(add.properties);
    })[0];
    var others = lines.filter(function (i) { return i !== same; });
    var updates = {};
    if (others.length === 1 && lineMark(others[0]) === readState(cart).bought) {
      updates[others[0].key] = 0;
      others = [];
    }
    var alone = !others.length;
    if (same) {
      var quantity = alone ? add.quantity : Math.max(same.quantity, add.quantity);
      if (quantity !== same.quantity) updates[same.key] = quantity;
      if (alone) bought = lineMark({ key: same.key, quantity: quantity });
    }
    var ready = Object.keys(updates).length ? post('/cart/update.js', { updates: updates }) : Promise.resolve();
    return ready.then(function () {
      return same ? null : post('/cart/add.js', { items: [add] });
    }).then(function (added) {
      if (added && alone) bought = lineMark(added.items[0]);
      return alone;
    });
  }

  // Buy it now goes straight to checkout with the product alone. When that product earns a
  // gift by itself, add it to the cart, let the gifts join it, then go on. A gift the shopper
  // only gets to choose is not worth stopping for: that button stays as it is.
  function buyNow(event) {
    var target = event.target;
    if (!loaded || !target.closest) return;
    var button = target.closest('.shopify-payment-button__button');
    var form = button && button.closest('form');
    if (!form) return;
    if (bypass) { bypass = false; return; }
    var line;
    try {
      line = productLine(form);
      if (!line || !Engine.evaluate({ offers: loaded, items: [line.cartLine], now: Date.now() }).desired.length) return;
    } catch (e) {
      console.warn('[hm-gifts] Buy it now left as it is', e);
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
    if (buying) return;
    buying = button;
    button.setAttribute('aria-busy', 'true');
    // Two cart writes at once can lose one, so let a pass that is under way finish first.
    (running ? settle() : Promise.resolve()).then(function () {
      return json('/cart.js');
    }).then(function (cart) {
      return putInCart(line.add, cart);
    }).then(function (alone) {
      return settle().then(function () {
        // With other things already in the cart, show it: checkout would order those too.
        window.location.assign(alone ? '/checkout' : '/cart');
      });
    }).catch(function (e) {
      // The product did not go in: hand the click back to Shopify, which says why at checkout.
      console.warn('[hm-gifts] Buy it now handed back to Shopify', e);
      release();
      bypass = true;
      button.click();
    });
  }

  function release() {
    if (buying) buying.removeAttribute('aria-busy');
    buying = null;
  }

  window.HMGifts = { settle: settle };
  document.addEventListener('click', buyNow, true);
  // Coming back from checkout can restore the page as it was left.
  window.addEventListener('pageshow', release);
  if (document.querySelector('[data-hm-buy]')) {
    offers().catch(function (e) {
      offersPromise = null;
      console.warn('[hm-gifts] offers not loaded', e);
    });
  }

  // Our own cart writes fire this too; the second pass finds nothing to change.
  document.addEventListener('theme:cart:change', sync);
  sync();
})();
