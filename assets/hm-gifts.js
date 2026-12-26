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
  var prices = {}; // gift's real variant id -> what it sells for, in centavos
  var last = null; // what is on screen: the offers, the result and the cart
  var busy = null; // the gift the shopper just picked, until it is in the cart
  var buyingText = ''; // what the Buy it now button said before we took it over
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
    var state = saved && saved.cart === token ? saved : { cart: token, choices: {}, held: [], declined: [] };
    state.reached = state.reached || []; // offers whose gift this cart has held
    return state;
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
          prices[v.id] = v.price;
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
    addOnlyChoices(result);
    cart.items.forEach(function (i) {
      String((i.properties && i.properties[Engine.PROPERTY]) || '').split(',').forEach(function (id) {
        if (id && state.reached.indexOf(id) === -1) state.reached.push(id);
      });
    });
    // Once a declined gift is no longer earned, forget it: earning it again adds it again.
    state.declined = state.declined.filter(function (id) {
      return result.desired.some(function (d) { return d.variantId === id; });
    });
    result.desired = result.desired.filter(function (d) { return state.declined.indexOf(d.variantId) === -1; });
    result.declined = state.declined;
    result.reached = state.reached;
    result.open = state.open;
    saveState(state);
    return result;
  }

  // The shopper asked for this change: the brake on a cart that keeps changing starts afresh.
  function onRequest() {
    writes = [];
    sync();
  }

  // A choice with only one gift left in stock is not worth asking about: it goes in.
  function addOnlyChoices(result) {
    result.pickers = result.pickers.filter(function (picker) {
      if (picker.options.length > 1) return true;
      var id = picker.options[0].variantId;
      var line = result.desired.filter(function (d) { return d.variantId === id; })[0];
      if (!line) result.desired.push(line = { variantId: id, quantity: 0, offerIds: [] });
      line.quantity += picker.slots - picker.chosen.length; // chosen ones are counted already
      if (line.offerIds.indexOf(picker.offerId) === -1) line.offerIds.push(picker.offerId);
      return false;
    });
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
      var picked = busy;
      var refused = Object.keys(failed).length;
      cart.items.forEach(function (i) { i.collections = all[2][i.key] || []; });
      // Only ask for the stock of gifts this cart could earn, or is on its way to on the
      // spend bar. Each offer is tried alone: when a sold-out offer drops away, one it was
      // blocking needs its stock too.
      var earnable = list.filter(function (o) {
        var alone = Engine.evaluate({ offers: [o], items: cart.items, now: Date.now() });
        return alone.applied.length || alone.levels.length;
      });
      return loadStock(earnable).then(function () {
        var result = evaluate(list, cart);
        render(list, result, cart);
        var changes = Engine.diff(cart.items, result.desired, list);
        describe(changes.additions, result, list);
        return apply(changes).then(function (after) {
          remember(list, after || cart);
          // A gift Shopify would not add is off from here: work out the choices again without it.
          if (Object.keys(failed).length > refused) again = true;
          if (picked && busy === picked && !retrying) {
            busy = null;
            render(list, result, after || cart);
          }
        });
      });
    }).catch(function (e) {
      console.error('[hm-gifts]', e);
      busy = null;
      if (last) render(last.list, last.result, last.cart);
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

  function button(className, text, onClick) {
    var node = el('button', className, text);
    node.type = 'button';
    node.addEventListener('click', onClick);
    return node;
  }

  function picture(src) {
    var img = el('img', 'hm-gifts__picture');
    img.alt = ''; // the gift's name is next to it
    img.width = img.height = 56;
    img.src = src + (src.indexOf('?') === -1 ? '?' : '&') + 'width=112';
    return img;
  }

  function peso(centavos) { return '₱\u00a0' + Math.ceil(centavos / 100).toLocaleString('en-US'); }

  // Shopify keeps some brands in capitals. Short ones (OPI, TYMO) are meant that way.
  function brand(label) {
    if (label && label.length > 4 && label === label.toUpperCase()) {
      return label.charAt(0) + label.slice(1).toLowerCase();
    }
    return label || '';
  }

  // "» FREE Aveda Texture Tonic 30ml (100% off)" is "Texture Tonic 30ml" under an Aveda heading.
  function shortName(title, label) {
    var name = String(title).replace(/^»\s*/, '').replace(/\s*\(100% off\)$/i, '').replace(/^free\s+/i, '');
    if (label && name.toLowerCase().indexOf(label.toLowerCase() + ' ') === 0) name = name.slice(label.length + 1);
    return name;
  }

  function why(offer) {
    var of = brand(offer.label);
    if (offer.unit === 'amount') return 'For spending ' + peso(offer.min) + (of ? ' on ' + of : '');
    if (offer.min > 1) return 'For buying ' + offer.min + (of ? ' ' + of : '') + ' products';
    return of ? 'With your ' + of + ' purchase' : 'Comes with your order';
  }

  // What the cart row says about a gift we are about to add. Hidden from checkout ("_").
  function describe(additions, result, list) {
    additions.forEach(function (item) {
      var offerIds = String(item.properties[Engine.PROPERTY]).split(',');
      var offer = result.met[offerIds[0]];
      var gift = giftById(list, item.id);
      if (offer) item.properties._hm_why = why(offer);
      if (gift && prices[gift.stockVariantId]) item.properties._hm_was = prices[gift.stockVariantId];
      var picker = result.pickers.filter(function (p) {
        return p.chosen.indexOf(item.id) !== -1;
      })[0];
      if (picker) item.properties._hm_change = picker.offerId;
    });
  }

  // The one spend bar to show: the brand in the cart that is closest to its next gift.
  // Levels share a bar when the same spend counts for both.
  function nearest(levels, applied) {
    var brands = {};
    var order = [];
    levels.forEach(function (level) {
      var key = (level.label || level.offerId) + '|' + level.have;
      if (!brands[key]) order.push(brands[key] = []);
      brands[key].push(level);
    });
    var best = null;
    var gap = Infinity;
    order.forEach(function (group) {
      group.sort(function (a, b) { return a.min - b.min; });
      var next = group.filter(function (l) { return !l.met; })[0];
      // Past the top limit of the last gift, so there is none to speak of.
      if (!next && applied.indexOf(group[group.length - 1].offerId) === -1) return;
      var need = next ? next.min - next.have : Infinity;
      if (!best || need < gap) {
        best = group;
        gap = need;
      }
    });
    return best;
  }

  function spendLine(group, reached) {
    var next = group.filter(function (l) { return !l.met; })[0];
    // A level with a top limit ends where the next one starts: that gift replaces this one.
    var replaces = next && (next.replaces ||
      group.some(function (l) { return l.met && l.max != null && l.max < next.min; }));
    var limited = group.some(function (l) { return l.max != null; });
    var label = brand(group[0].label);
    var from = label && next && next.listed ? 'selected ' + label + ' products' : label;
    var line = el('div', 'hm-gp__msg');
    var text = el('p', '');
    function say(before, amount, after) {
      text.appendChild(el('span', '', before));
      if (amount) text.appendChild(el('b', '', amount));
      if (after) text.appendChild(el('span', '', after));
    }
    if (!next) {
      say('You have reached ' + (limited ? 'the top ' : group.length > 1 ? 'every ' : 'the ') + (label ? label + ' ' : 'free ') + 'gift.');
    } else if (reached.indexOf(next.offerId) !== -1) {
      say('Your ' + (label || 'free') + ' gift needs ' + peso(next.min) + (from ? ' of ' + from : '') + '. Add ',
        peso(next.min - next.have), ' more to get it back.');
    } else {
      say('Add ', peso(next.min - next.have), ' more' + (from ? ' from ' + from : '') +
        (next.choice ? ' to choose a free gift' : ' for a free ' + shortName(next.gift.title, group[0].label)) +
        (replaces ? ' instead.' : '.'));
    }
    var icon = el('span', 'hm-gp__icon');
    icon.setAttribute('aria-hidden', 'true');
    line.appendChild(icon);
    line.appendChild(text);
    return line;
  }

  function track(group) {
    var max = group[group.length - 1].min;
    var next = group.filter(function (l) { return !l.met; })[0];
    var have = (next || group[group.length - 1]).have;
    var box = el('div', 'hm-gp__scale');
    box.setAttribute('aria-hidden', 'true'); // the sentence above says it
    var bar = el('div', 'hm-gp__track');
    var fill = el('i', 'hm-gp__fill');
    fill.style.width = Math.min(100, Math.round(have / max * 100)) + '%';
    bar.appendChild(fill);
    var marks = el('div', 'hm-gp__marks');
    group.forEach(function (level, i) {
      var at = Math.round(level.min / max * 100) + '%';
      var dot = el('span', 'hm-gp__dot' + (level.met ? ' hm-gp__dot--on' : ''));
      dot.style.left = at;
      bar.appendChild(dot);
      var mark = el('span', i === group.length - 1 ? 'hm-gp__mark--end' : '', peso(level.min));
      if (i !== group.length - 1) mark.style.left = at;
      marks.appendChild(mark);
    });
    box.appendChild(bar);
    box.appendChild(marks);
    return box;
  }

  function pickerTitle(picker) {
    var of = brand(picker.label);
    var count = picker.slots > 1 ? picker.slots + ' free ' : 'your free ';
    var title = 'Choose ' + count + (of ? of + ' ' : '') + 'gift' + (picker.slots > 1 ? 's' : '');
    var taken = picker.chosen.length;
    return picker.slots > 1 && taken ? title + ' (' + taken + ' chosen)' : title;
  }

  function pickerBox(picker) {
    var box = el('div', 'hm-gp__pick');
    box.setAttribute('role', 'group');
    box.setAttribute('aria-label', pickerTitle(picker));
    box.appendChild(el('p', 'hm-gp__title', pickerTitle(picker)));
    box.appendChild(el('p', 'hm-gp__why', why(picker) + '. While supplies last.'));
    var grid = el('div', 'hm-gp__options' + (picker.options.length > 4 ? ' hm-gp__options--three' : ''));
    picker.options.forEach(function (gift) {
      var on = picker.chosen.indexOf(gift.variantId) !== -1;
      var adding = busy === gift.variantId;
      var option = button('hm-gp__option' + (adding ? ' hm-gp__option--busy' : ''), '', function () {
        choose(picker.offerId, gift.variantId);
      });
      option.setAttribute('data-hm-key', picker.offerId + ':' + gift.variantId);
      option.setAttribute('aria-pressed', on ? 'true' : 'false');
      if (busy) option.setAttribute('aria-disabled', 'true'); // "disabled" would drop the keyboard's place
      if (pictures[gift.stockVariantId]) option.appendChild(picture(pictures[gift.stockVariantId]));
      var name = el('span', 'hm-gp__name', shortName(gift.title, picker.label));
      var worth = prices[gift.stockVariantId];
      if (worth) name.appendChild(el('span', 'hm-gp__worth', 'Worth ' + peso(worth)));
      option.appendChild(name);
      option.appendChild(el('span', 'hm-gp__cta', adding ? 'Adding…' : on ? '✓ Chosen' : 'Choose'));
      grid.appendChild(option);
    });
    box.appendChild(grid);
    return box;
  }

  // The panel above the items: the spend bar, then one open choice and the others folded.
  function panel(result) {
    var group = nearest(result.levels, result.applied);
    var waitingFor = result.pickers.filter(function (p) {
      return p.chosen.length < Math.min(p.slots, p.options.length) || p.chosen.indexOf(busy) !== -1;
    });
    if (!group && !waitingFor.length) return null;
    var box = el('div', 'hm-gp' + (waitingFor.length ? ' hm-gp--pick' : ''));
    if (group) {
      var spend = el('div', 'hm-gp__spend');
      spend.appendChild(spendLine(group, result.reached));
      spend.appendChild(track(group));
      box.appendChild(spend);
    }
    if (waitingFor.length) {
      var choices = el('div', 'hm-gp__choices');
      var open = waitingFor.filter(function (p) { return p.offerId === result.open; })[0] || waitingFor[0];
      choices.appendChild(pickerBox(open));
      waitingFor.forEach(function (picker) {
        if (picker === open) return;
        var fold = button('hm-gp__fold', pickerTitle(picker), function () { openChoice(picker.offerId); });
        fold.setAttribute('data-hm-key', picker.offerId);
        choices.appendChild(fold);
      });
      box.appendChild(choices);
    }
    return box;
  }

  // Leaves what is already right alone, so pictures don't blink, and keeps the keyboard's place.
  function fill(selector, nodes) {
    Array.prototype.forEach.call(document.querySelectorAll(selector), function (box) {
      var fresh = el('div');
      nodes().forEach(function (node) { fresh.appendChild(node); });
      if (fresh.innerHTML === box.innerHTML) return;
      var active = box.contains(document.activeElement) ? document.activeElement : null;
      var key = active && active.getAttribute('data-hm-key');
      box.textContent = '';
      while (fresh.firstChild) box.appendChild(fresh.firstChild);
      if (!active) return;
      var place = (key && box.querySelector('[data-hm-key="' + key + '"]')) || box;
      if (place === box) box.tabIndex = -1;
      place.focus({ preventScroll: true });
    });
  }

  // One short sentence for screen readers, in an element that stays on the page.
  function announce() {
    var parts = busy ? ['Adding your free gift.'] : ['.hm-gp__msg', '.hm-gp__title'].map(function (part) {
      var node = document.querySelector('[data-hm-gifts] ' + part);
      return node ? node.textContent : '';
    });
    var text = parts.join(' ').trim();
    Array.prototype.forEach.call(document.querySelectorAll('[data-hm-gifts-say]'), function (node) {
      if (node.textContent !== text) node.textContent = text;
    });
  }

  function render(list, result, cart) {
    last = { list: list, result: result, cart: cart };
    fill('[data-hm-gifts]', function () {
      var box = result.levels && panel(result);
      return box ? [box] : [];
    });
    fill('[data-hm-gifts-removed]', function () {
      return (result.declined || []).map(function (id) {
        var row = el('div', 'hm-gone');
        row.appendChild(el('span', '', shortName(giftById(list, id).title) + ' gift removed'));
        row.appendChild(button('hm-gift-link', 'Add it back', function () { undecline(id); }));
        return row;
      });
    });
    announce();
  }

  function giftById(list, id) {
    var found = null;
    list.forEach(function (o) { o.gifts.forEach(function (g) { if (g.variantId === id) found = g; }); });
    return found;
  }

  function undecline(variantId) {
    var state = readState(last.cart);
    state.declined = state.declined.filter(function (id) { return id !== variantId; });
    saveState(state);
    onRequest();
  }

  function openChoice(offerId) {
    var state = readState(last.cart);
    state.open = offerId;
    saveState(state);
    last.result.open = offerId;
    render(last.list, last.result, last.cart);
  }

  function pickerOf(offerId) {
    return last.result.pickers.filter(function (p) { return p.offerId === offerId; })[0];
  }

  function choose(offerId, variantId) {
    var picker = pickerOf(offerId);
    if (busy || !picker) return;
    var state = readState(last.cart);
    var chosen = picker.chosen.filter(function (id) { return id !== variantId; });
    if (chosen.length === picker.chosen.length) {
      chosen.push(variantId);
      busy = variantId;
    }
    state.choices[picker.offerId] = chosen.slice(-picker.slots);
    state.declined = state.declined.filter(function (id) { return id !== variantId; });
    state.open = picker.offerId;
    saveState(state);
    if (busy) {
      picker.chosen = state.choices[picker.offerId];
      render(last.list, last.result, last.cart); // "Adding…" at once
    }
    onRequest();
  }

  // "Change gift" on a gift's cart row: take that pick back and show the choice again.
  function changeGift(event) {
    var link = event.target.closest && event.target.closest('[data-hm-change]');
    if (!link || !last) return;
    var offerId = link.getAttribute('data-hm-change');
    var variantId = Number(link.getAttribute('data-hm-variant'));
    var picker = pickerOf(offerId);
    var state = readState(last.cart);
    if (picker) {
      state.choices[offerId] = picker.chosen.filter(function (id) { return id !== variantId; });
      state.open = offerId;
    } else {
      state.declined.push(variantId); // the others ran out since: it goes, with "Add it back"
    }
    saveState(state);
    waiting.push(function () {
      var shown = Array.prototype.filter.call(document.querySelectorAll('[data-hm-gifts]'), function (box) {
        return box.offsetParent !== null || box.getClientRects().length;
      })[0];
      if (shown) shown.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
    link.disabled = true;
    onRequest();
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
    buyingText = button.textContent;
    button.setAttribute('aria-busy', 'true');
    button.textContent = 'Adding your free gift…';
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
    if (buying) {
      buying.removeAttribute('aria-busy');
      buying.textContent = buyingText;
    }
    buying = null;
  }

  window.HMGifts = { settle: settle };
  document.addEventListener('click', buyNow, true);
  document.addEventListener('click', changeGift);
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
