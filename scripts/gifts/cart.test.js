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
function store(inStock, refuse, start) {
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
    if (url === 'offers') return reply({ offers });
    if (url === '/cart.js') return reply({ token, items: structuredClone(items) });
    if (url.startsWith('/cart?')) return reply(null, JSON.stringify(Object.fromEntries(items.map((i) => [i.key, i.variant_id === 1 ? [7] : []]))));
    if (url === '/products/g.js') return reply({ variants: [{ id: 101, available: inStock }] });
    if (url === '/cart/add.js' && refusals && refusals.length) return Promise.resolve({ ok: false, status: refusals.shift() });
    if (url === '/cart/add.js' && refuse && !refusals) return Promise.resolve({ ok: false, status: refuse === true ? 422 : refuse });
    if (url === '/cart/add.js') body.items.forEach((i) => items.push({ key: 'k' + i.id, variant_id: i.id, quantity: i.quantity, properties: i.properties, original_line_price: 0 }));
    if (url === '/cart/update.js') items = items.map((i) => ({ ...i, quantity: body.updates[i.key] ?? i.quantity })).filter((i) => i.quantity);
    return reply({});
  };
  const context = {
    console: { warn() {}, error() {} }, fetch, Date, JSON, Promise, Object, Array, Boolean, Math, Error,
    setTimeout: (fn) => setTimeout(fn, 5), // the retry wait, shortened
    window: { HMGiftEngine: Engine },
    localStorage: { getItem: (k) => saved[k] ?? null, setItem: (k, v) => { saved[k] = v; } },
    CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } },
    DOMParser: class { parseFromString(text) { return { querySelector: () => ({ textContent: text }) }; } },
    document: {
      currentScript: { getAttribute: () => 'offers' },
      addEventListener: (type, fn) => listeners.push([type, fn]),
      dispatchEvent: (e) => listeners.filter(([t]) => t === e.type).forEach(([, fn]) => fn(e)),
      querySelectorAll: () => [],
    },
  };
  const settle = () => new Promise((r) => setTimeout(r, 30));
  return {
    writes, requests, settle,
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
