// Runs assets/hm-gifts.js against a fake storefront: gift added once, removed when unearned.
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const vm = require('node:vm');
const Engine = require('../../assets/hm-gift-engine.js');

const code = fs.readFileSync(require.resolve('../../assets/hm-gifts.js'), 'utf8');
const offers = [{
  id: 'a', priority: 1, stopLower: false, choose: null,
  when: [{ unit: 'quantity', min: 1, max: null, multiply: false, match: { by: 'collection', values: [7] } }],
  gifts: [{ variantId: 100, stockVariantId: 101, stockHandle: 'g', quantity: 1, title: 'G' }],
}];

// refuse: the status every gift add gets (true = 422, Shopify's "can't sell this"), or a list of
// statuses for the first adds only. start: the cart at page load.
// product: true when the page has a product form with a Buy it now button.
// source: where the script is told the offers are.
function store(inStock, refuse, start, product, source = 'offers', list = offers) {
  let items = start || [{ key: 'k1', variant_id: 1, quantity: 1, vendor: 'A', original_line_price: 100, properties: {} }];
  const refusals = Array.isArray(refuse) ? refuse.slice() : null;
  const requests = [];
  let token = 'cart-1?key=x';
  const saved = {};
  const listeners = [];
  const writes = [];
  const reply = (body, text) => Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve(body), text: () => Promise.resolve(text) });
  const fetch = (url, options) => {
    const body = options && JSON.parse(options.body);
    if (body) writes.push([url, body]);
    requests.push(url);
    if (url === 'offers-down-once' && requests.filter((u) => u === url).length === 1) return Promise.resolve({ ok: false, status: 429 });
    if (url.startsWith('offers')) return reply({ offers: list });
    if (url === '/cart?section_id=hm-gift-offers') return reply(null, JSON.stringify({ offers }));
    if (url === '/cart.js') return reply({ token, items: structuredClone(items) });
    if (url.startsWith('/cart?')) return reply(null, JSON.stringify(Object.fromEntries(items.map((i) => [i.key, [1, 2, 9].includes(i.variant_id) ? [7] : []]))));
    if (url === '/products/g.js') return reply({ variants: [{ id: 101, available: inStock, price: 30000 }] });
    if (url === '/products/gone.js') return reply({ variants: [{ id: 201, available: false, price: 100 }] });
    if (url === '/cart/add.js' && body.items[0].id === 9) return Promise.resolve({ ok: false, status: 422 });
    if (url === '/cart/add.js' && body.items[0].id !== 100) {
      const added = body.items.map((i) => ({ key: 'k' + i.id, variant_id: i.id, quantity: i.quantity, properties: i.properties, original_line_price: 100 }));
      items.push(...added);
      return reply({ items: added });
    }
    if (url === '/cart/add.js' && refusals && refusals.length) return Promise.resolve({ ok: false, status: refusals.shift() });
    if (url === '/cart/add.js' && refuse && !refusals) return Promise.resolve({ ok: false, status: refuse === true ? 422 : refuse });
    if (url === '/cart/add.js') body.items.forEach((i) => items.push({ key: 'k' + i.id, variant_id: i.id, quantity: i.quantity, properties: i.properties, original_line_price: 0 }));
    if (url === '/cart/update.js') items = items.map((i) => ({ ...i, quantity: body.updates[i.key] ?? i.quantity })).filter((i) => i.quantity);
    return reply({});
  };
  const gone = []; // pages the script sent the shopper to
  const captured = [];
  const onShow = [];
  const context = {
    console: { warn() {}, error() {} }, fetch, Date, JSON, Promise, Object, Array, Boolean, Math, Error,
    setTimeout: (fn, ms) => setTimeout(fn, ms / 200), // retry 10 ms, patience 30 ms
    window: { HMGiftEngine: Engine, location: { assign: (url) => gone.push(url) }, addEventListener: (type, fn) => onShow.push(fn) },
    localStorage: { getItem: (k) => saved[k] ?? null, setItem: (k, v) => { saved[k] = v; } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    DOMParser: class { parseFromString(text) { return { querySelector: () => ({ textContent: text }) }; } },
    document: {
      currentScript: { getAttribute: () => source },
      addEventListener: (type, fn, capture) => (capture ? captured : listeners).push([type, fn]),
      querySelector: () => (product ? {} : null),
      dispatchEvent: (e) => listeners.filter(([t]) => t === e.type).forEach(([, fn]) => fn(e)),
      querySelectorAll: () => [],
    },
  };
  const settle = () => new Promise((r) => setTimeout(r, 60));
  // A click on Buy it now. Says whether the script took it over from Shopify.
  const buyNow = async (fields, data) => {
    const result = { taken: false, clicks: 0 };
    const elements = Object.entries(fields).map(([name, value]) => ({ name, value }));
    const form = {
      elements,
      querySelector: (selector) => (selector === '[data-hm-buy]' ? { textContent: JSON.stringify(data) }
        : elements.find((f) => selector === `[name="${f.name}"]`) || null),
    };
    const button = {
      closest: (selector) => (selector === 'form' ? form : button),
      setAttribute() {}, removeAttribute() {},
      click: () => {
        result.clicks += 1;
        captured.forEach(([, fn]) => fn({ target: button, preventDefault() { result.taken = true; }, stopImmediatePropagation() {} }));
      },
    };
    button.click();
    await settle();
    return result;
  };
  return {
    saved,
    writes, requests, settle, gone, buyNow,
    back: () => { onShow.forEach((fn) => fn()); return settle(); }, // the page restored as it was left
    items: () => items,
    start: () => { vm.runInNewContext(code, context); return settle(); },
    newCart: () => { token = 'cart-2'; },
    change: (next) => { items = next(items); context.document.dispatchEvent({ type: 'theme:cart:change' }); return settle(); },
  };
}

test('adds the gift once, then removes it when the qualifying item leaves', async () => {
  const s = store(true);
  await s.start();
  assert.deepStrictEqual(s.items().map((i) => [i.variant_id, i.quantity]), [[1, 1], [100, 1]]);
  assert.strictEqual(s.writes.length, 1);
  await s.change((items) => items.filter((i) => i.variant_id !== 1));
  assert.deepStrictEqual(s.items(), []);
});

test('offers kept in admin are read from the section, once', async () => {
  const s = store(true, false, null, false, '/cart?section_id=hm-gift-offers');
  await s.start();
  assert.deepStrictEqual(s.items().map((i) => [i.variant_id, i.quantity]), [[1, 1], [100, 1]]);
  await s.change((items) => items);
  assert.strictEqual(s.requests.filter((u) => u === '/cart?section_id=hm-gift-offers').length, 1);
  assert.ok(!s.requests.includes('offers'));
});

test('offers that could not be read are asked for again', async () => {
  const s = store(true, false, null, false, 'offers-down-once');
  await s.start();
  assert.strictEqual(s.writes.length, 0);
  await s.change((items) => items);
  assert.deepStrictEqual(s.items().map((i) => i.variant_id), [1, 100]);
});

test('adds nothing when the gift is out of stock', async () => {
  const s = store(false);
  await s.start();
  assert.strictEqual(s.writes.length, 0);
});

const withoutGift = (items) => items.filter((i) => i.variant_id !== 100);
const withoutBuy = (items) => items.filter((i) => i.variant_id !== 1);
const buy = { key: 'k1', variant_id: 1, quantity: 1, vendor: 'A', original_line_price: 100, properties: {} };

test('a gift the shopper takes out stays out, until it is earned again or the cart is new', async () => {
  const s = store(true);
  await s.start();
  await s.change(withoutGift);
  assert.deepStrictEqual(s.items().map((i) => i.variant_id), [1]);
  await s.change((items) => items);
  assert.deepStrictEqual(s.items().map((i) => i.variant_id), [1]);
  await s.change(withoutBuy);
  await s.change(() => [buy]);
  assert.deepStrictEqual(s.items().map((i) => i.variant_id), [1, 100]);
  await s.change(withoutGift);
  s.newCart();
  await s.change(() => [buy]);
  assert.deepStrictEqual(s.items().map((i) => i.variant_id), [1, 100]);
});

test('a gift Shopify refuses is tried once, not in a loop', async () => {
  const s = store(true, true);
  await s.start();
  await s.change((items) => items);
  assert.strictEqual(s.writes.length, 1);
});

test('a gift add that fails for another reason gets one more try', async () => {
  const s = store(true, [500]);
  await s.start();
  await s.settle();
  assert.deepStrictEqual(s.items().map((i) => i.variant_id), [1, 100]);
  assert.strictEqual(s.writes.length, 2);
});

test('a gift add that keeps failing is given up after two tries', async () => {
  const s = store(true, 500);
  await s.start();
  await s.settle();
  await s.change((items) => items);
  assert.strictEqual(s.writes.length, 2);
  assert.deepStrictEqual(s.items().map((i) => i.variant_id), [1]);
});

test('an empty cart asks for the cart and nothing else, also when the theme announces it again', async () => {
  const s = store(true, false, []);
  await s.start();
  await s.change((items) => items);
  assert.deepStrictEqual(s.requests, ['/cart.js', '/cart.js']);
  await s.change(() => [buy]);
  assert.deepStrictEqual(s.items().map((i) => i.variant_id), [1, 100]);
});

const earns = { vendor: 'A', collections: [7], prices: { 1: 100, 2: 100, 9: 100 } };
const inCart = (s) => s.items().map((i) => [i.variant_id, i.quantity]);
const form = { id: '1', quantity: '2', 'properties[Note]': 'hi', 'properties[_empty]': '' };

test('Buy it now with a gift: adds the product and the gift, then checks out', async () => {
  const s = store(true, false, [], true);
  await s.start();
  const click = await s.buyNow(form, earns);
  assert.strictEqual(click.taken, true);
  assert.deepStrictEqual(s.items().map((i) => [i.variant_id, i.quantity]), [[1, 2], [100, 1]]);
  assert.strictEqual(JSON.stringify(s.writes[0][1].items[0]), '{"id":1,"quantity":2,"properties":{"Note":"hi"}}');
  assert.deepStrictEqual(s.gone, ['/checkout']);
});

test('Buy it now with other things in the cart goes to the cart, not checkout', async () => {
  const s = store(true, false, [{ key: 'k5', variant_id: 5, quantity: 1, vendor: 'B', original_line_price: 50, properties: {} }], true);
  await s.start();
  await s.buyNow(form, earns);
  assert.deepStrictEqual(s.gone, ['/cart']);
});

test('Buy it now is left alone when the product earns nothing', async () => {
  const s = store(true, false, [], true);
  await s.start();
  const click = await s.buyNow(form, { ...earns, collections: [] });
  assert.strictEqual(click.taken, false);
  assert.strictEqual(s.writes.length, 0);
  assert.deepStrictEqual(s.gone, []);
});

test('Buy it now goes on to checkout when the gift is out of stock', async () => {
  const s = store(false, false, [], true);
  await s.start();
  await s.buyNow(form, earns);
  assert.deepStrictEqual(s.items().map((i) => i.variant_id), [1]);
  assert.deepStrictEqual(s.gone, ['/checkout']);
});

test('Buy it now waits for the second try of a gift add', async () => {
  const s = store(true, [500], [], true);
  await s.start();
  await s.buyNow(form, earns);
  assert.deepStrictEqual(s.items().map((i) => i.variant_id), [1, 100]);
  assert.deepStrictEqual(s.gone, ['/checkout']);
});

test('Buy it now goes back to Shopify when the product cannot be added', async () => {
  const s = store(true, false, [], true);
  await s.start();
  const click = await s.buyNow({ id: '9', quantity: '1' }, earns);
  assert.strictEqual(click.clicks, 2); // ours, then the same click handed to Shopify
  assert.deepStrictEqual(s.gone, []);
});

test('Buy it now pressed again after coming back does not add the product twice', async () => {
  const s = store(true, false, [], true);
  await s.start();
  await s.buyNow({ id: '1', quantity: '1' }, earns);
  await s.back();
  await s.buyNow({ id: '1', quantity: '1' }, earns);
  assert.deepStrictEqual(inCart(s), [[1, 1], [100, 1]]);
  await s.back();
  await s.buyNow({ id: '1', quantity: '3' }, earns);
  assert.deepStrictEqual(inCart(s), [[1, 3], [100, 1]]);
  assert.deepStrictEqual(s.gone, ['/checkout', '/checkout', '/checkout']);
});

test('Buy it now on another product drops what the last one left behind', async () => {
  const s = store(true, false, [], true);
  await s.start();
  await s.buyNow({ id: '1', quantity: '1' }, earns);
  await s.back();
  await s.buyNow({ id: '2', quantity: '1' }, earns);
  assert.deepStrictEqual(inCart(s).sort(), [[100, 1], [2, 1]]);
  assert.deepStrictEqual(s.gone, ['/checkout', '/checkout']);
});

test('Buy it now keeps what the shopper put in the cart, and does not raise its quantity', async () => {
  const s = store(true, false, [{ ...buy, quantity: 2 }, { key: 'k5', variant_id: 5, quantity: 1, vendor: 'B', original_line_price: 50, properties: {} }], true);
  await s.start();
  await s.buyNow({ id: '1', quantity: '1' }, earns);
  assert.deepStrictEqual(inCart(s), [[1, 2], [5, 1], [100, 1]]);
  assert.deepStrictEqual(s.gone, ['/cart']);
});

test('Buy it now waits for gift changes under way: two writes at once can lose one', async () => {
  const s = store(true, false, [], true);
  await s.start();
  s.change(() => [buy]); // not awaited: the gift for this is still on its way
  await s.buyNow({ id: '2', quantity: '1' }, earns);
  assert.deepStrictEqual(s.writes.filter(([url]) => url === '/cart/add.js').map(([, body]) => body.items[0].id), [100, 2]);
  assert.deepStrictEqual(s.gone, ['/cart']);
});

test('a choice with one gift left in stock goes in, and its cart row says why', async () => {
  const choice = [{
    ...offers[0], choose: 1,
    gifts: [offers[0].gifts[0], { variantId: 200, stockVariantId: 201, stockHandle: 'gone', quantity: 1, title: 'H' }],
  }];
  const s = store(true, false, null, false, 'offers', choice);
  await s.start();
  assert.deepStrictEqual(s.items().map((i) => i.variant_id), [1, 100]);
  const { properties } = s.items()[1];
  assert.strictEqual(properties._hm_why, 'With your A purchase');
  assert.strictEqual(properties._hm_was, 30000);
  assert.ok(!('_hm_change' in properties)); // nothing else to change it to
});

test('when Shopify refuses one gift of a choice, the choices are worked out again without it', async () => {
  const choice = [{
    ...offers[0], choose: 1,
    gifts: [offers[0].gifts[0], { variantId: 9, stockVariantId: 101, stockHandle: 'g', quantity: 1, title: 'H' }],
  }];
  const picked = { key: 'k9', variant_id: 1, quantity: 1, vendor: 'A', original_line_price: 100, properties: {} };
  const s = store(true, false, [picked], false, 'offers', choice);
  s.saved['hm-gift-state'] = JSON.stringify({ cart: 'cart-1', choices: { a: [9] }, held: [], declined: [] });
  await s.start();
  await s.settle();
  assert.deepStrictEqual(s.items().map((i) => i.variant_id), [1, 100]);
});
