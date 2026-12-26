// node --test scripts/gifts/
// Offers and ids below are trimmed copies of live BOGOS rules (public storefront data).
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { evaluate, diff } = require('../../assets/hm-gift-engine.js');
const { convert, convertBundle, copiesIn, sameOffer } = require('./import-bogos.js');

const NOW = Date.parse('2026-12-25T00:00:00Z');
const gift = (variantId, extra) => ({ variantId, stockVariantId: variantId + 1, quantity: 1, title: 'g', ...extra });
const offer = (id, extra) => ({ id, title: id, priority: 10, stopLower: false, choose: null, ...extra });
const rule = (match, extra) => ({ unit: 'quantity', min: 1, max: null, multiply: false, match, ...extra });
const vendor = (...values) => ({ by: 'vendor', values });
const variant = (...values) => ({ by: 'variant', values });
const line = (variant_id, quantity, vendorName, price, extra) => ({
  key: 'k' + variant_id, variant_id, quantity, vendor: vendorName,
  original_line_price: price * 100 * quantity, properties: {}, ...extra,
});

const lpMask = gift(100);
const krSerum = gift(200);
const krDrops = gift(300);
const k18Mask = gift(400);
const lp = offer('lp', { choose: 2, when: [rule({ by: 'collection', values: [7] })], gifts: [lpMask] });
const krGenesis = offer('genesis', { when: [rule({ by: 'collection', values: [8] })], gifts: [krDrops] });
const krAll = offer('kr', { priority: 14, stopLower: true, when: [rule(vendor('KÉRASTASE'))], gifts: [krSerum, krDrops] });
const storeWide = offer('store', { priority: 15, choose: 1, when: [rule(vendor('KÉRASTASE', "L'Oreal"))], gifts: [krSerum, krDrops] });
const k18 = offer('k18', {
  priority: 5, stopLower: true,
  when: [rule(variant(9), { unit: 'amount', min: 600000 })], gifts: [k18Mask],
});
const ALL = [lp, krGenesis, krAll, storeWide, k18];

const run = (items, extra) => evaluate({ offers: ALL, items, now: NOW, ...extra });
const wanted = (r) => Object.fromEntries(r.desired.map((d) => [d.variantId, d.quantity]));

test('one gift with choose 2 gives two units (live: LP Vitamino mask)', () => {
  const r = run([line(1, 1, "L'Oreal", 1170, { collections: [7] })]);
  assert.deepStrictEqual(wanted(r), { 100: 2 });
});

test('same gift from two offers adds up, and stop-lower hides the store-wide picker (live: Genesis)', () => {
  const r = run([line(2, 1, 'KÉRASTASE', 2170, { collections: [8] })]);
  assert.deepStrictEqual(wanted(r), { 200: 1, 300: 2 });
  assert.deepStrictEqual(r.pickers, []);
});

test('a met higher-priority stop offer removes lower ones (live: K18 6000 + Kérastase)', () => {
  const r = run([line(9, 3, 'K18', 2000), line(2, 1, 'KÉRASTASE', 2170, { collections: [8] })]);
  assert.deepStrictEqual(wanted(r), { 400: 1 });
});

test('a free copy of an offer that is gone is taken out and counts for nothing', () => {
  const stray = (id, handle, price) => line(id, 1, 'KÉRASTASE', price, { handle });
  const items = [stray(61, 'serum-hm-gift', 0), stray(62, 'mask-sca_clone_freegift-1', 0)];
  assert.deepStrictEqual(run(items).desired, []);
  assert.deepStrictEqual(diff(items, [], ALL).updates, { k61: 0, k62: 0 });
  assert.deepStrictEqual(diff([stray(63, 'serum-hm-gift', 500), stray(64, 'serum', 0)], [], ALL).updates, {});
});

test('a choice with one gift left is still a choice, not several units of it', () => {
  const left = { ...lp, giftsListed: 2 };
  const r = evaluate({ offers: [left], items: [line(1, 1, "L'Oreal", 1170, { collections: [7] })], now: NOW });
  assert.deepStrictEqual([r.desired, r.pickers[0].slots], [[], 2]);
});

test('a bundle needs every product, not three of one (live: Davines Purifying x3)', () => {
  const bundle = offer('set', {
    when: [rule({
      by: 'variant', values: [11, 12, 13],
      each: [11, 12, 13].map((id) => ({ variantIds: [id], quantity: 1 })),
    }, { min: 3 })],
    gifts: [gift(500)],
  });
  const go = (items) => wanted(evaluate({ offers: [bundle], items, now: NOW }));
  assert.deepStrictEqual(go([line(11, 3, 'Davines', 1650)]), {});
  assert.deepStrictEqual(go([11, 12, 13].map((id) => line(id, 1, 'Davines', 1650))), { 500: 1 });
});

test('choose 1 of 2 adds nothing until the shopper picks', () => {
  const items = [line(3, 1, "L'Oreal", 500)];
  assert.deepStrictEqual(wanted(run(items)), {});
  assert.strictEqual(run(items).pickers[0].slots, 1);
  assert.deepStrictEqual(wanted(run(items, { choices: { store: [300, 200] } })), { 300: 1 });
});

test('sold-out gifts drop out, and a sold-out offer stops nothing', () => {
  const r = run([line(9, 3, 'K18', 2000), line(2, 1, 'KÉRASTASE', 2170)], {
    available: (g) => g.variantId !== 400 && g.variantId !== 300,
  });
  assert.deepStrictEqual(wanted(r), { 200: 1 });
});

test('multiply, spend range and dates', () => {
  const o = offer('m', { when: [rule(vendor('A'), { multiply: true })], gifts: [gift(600)] });
  const range = offer('r', { when: [rule(vendor('A'), { unit: 'amount', min: 390000, max: 699900 })], gifts: [gift(700)] });
  const ended = offer('e', { endsAt: '2026-12-01T00:00:00Z', when: [rule(vendor('A'))], gifts: [gift(800)] });
  const go = (q, price) => wanted(evaluate({ offers: [o, range, ended], items: [line(1, q, 'A', price)], now: NOW }));
  assert.deepStrictEqual(go(3, 2000), { 600: 3, 700: 1 });
  assert.deepStrictEqual(go(1, 7000), { 600: 1 });
});

test('progress reports the shortfall', () => {
  const r = run([line(9, 1, 'K18', 2000)]);
  assert.deepStrictEqual(r.progress, [{ offerId: 'k18', unit: 'amount', have: 200000, need: 400000 }]);
});

test('diff adds missing gifts, fixes quantities and removes unearned or hand-added gifts', () => {
  const items = [
    line(1, 1, "L'Oreal", 1170),
    line(100, 1, 'Promo', 0, { properties: { _hm_gift: 'lp' } }),
    line(400, 1, 'Promo', 0),
  ];
  const desired = [{ variantId: 100, quantity: 2, offerIds: ['lp'] }, { variantId: 200, quantity: 1, offerIds: ['kr'] }];
  assert.deepStrictEqual(diff(items, desired, ALL), {
    updates: { k100: 2, k400: 0 },
    additions: [{ id: 200, quantity: 1, properties: { _hm_gift: 'kr' } }],
  });
});

test('gift lines do not count towards rules', () => {
  const r = run([line(200, 1, 'KÉRASTASE', 0)]);
  assert.deepStrictEqual(wanted(r), {});
});

const raw = {
  id: '118307', title: 'Dav Bundle', offer_name: 'msg', priority: 1, stop_lower_priority: false,
  start_time: '2026-09-07T00:00:00.000000Z', end_time: null, sub_conditions: null, condition_relationship: null,
  offer_conditions: [{
    unit: 'number_of_products', min_amount: '2', max_amount: null, is_multiply: false,
    product_narrow: [{ type: 'variants_ids', filter_option: 'include', value: {
      1000: { quantity: '1', variants: [{ id: 11 }] }, 2000: { quantity: '1', variants: [{ id: 12 }] },
    } }],
  }],
  gift_settings: {
    auto_add_all_gifts: true, number_of_gift_can_receive: 1, customer_will_receive: 'number_of_gift_can_receive',
    cal_gift_for_other_rules: false,
    original_products_to_clone: [{ product_shopify_id: 5, variants_qty: [{ id: 51, quantity: 1 }] }],
  },
  gift_items: [{
    discount_type: 'percentage', discount_value: 100, price: 0, variant_shopify_id: 61,
    original_variant_shopify_id: 51, original_product_shopify_id: 5,
    gift_product: { original_product_handle: 'free-x', title: '» FREE X (100% off)' },
  }],
};

test('importer reads variants from inside each product and marks bundles', () => {
  const o = convert(raw);
  assert.deepStrictEqual(o.when[0].match, {
    by: 'variant', values: [11, 12], each: [{ variantIds: [11], quantity: 1 }, { variantIds: [12], quantity: 1 }],
  });
  assert.deepStrictEqual(o.gifts[0], { variantId: 61, stockVariantId: 51, stockHandle: 'free-x', quantity: 1, title: 'FREE X' });
  assert.strictEqual(o.choose, null);
  const auto = convert({ ...raw, gift_settings: { ...raw.gift_settings, customer_will_receive: 'auto_add_all_gifts' } });
  assert.strictEqual(auto.choose, null);
  const two = convert({ ...raw, gift_settings: { ...raw.gift_settings, auto_add_all_quantity: { 51: 2 } } });
  assert.strictEqual(two.gifts[0].quantity, 2);
});

test('importer refuses what it does not understand', () => {
  assert.throws(() => convert({ ...raw, sub_conditions: [{}] }), /sub-conditions/);
  const bad = structuredClone(raw);
  bad.offer_conditions[0].product_narrow[0].type = 'product_tags';
  assert.throws(() => convert(bad), /match type product_tags/);
});

// A mix-and-match bundle: slot k takes the variants listed in slots[k].
function rawBundle(slots, extra = {}) {
  const ids = [...new Set(slots.flat())];
  return {
    id: 1, type: 'mix_match', title: 'B', sub_title: 'msg', start_time: null, end_time: null,
    sub_conditions: null, recurring: null, recurring_status: false,
    discount: [{ quantity: 1, discount: { type: 'free_products', value: [
      { title: 'FREE Y', handle: 'free-y', variants: [{ id: 71, quantity: 1 }] },
    ] } }],
    products: [
      { type: 'variants_ids', value: ids.map((id) => ({ variants: [{
        id, mix_item_ids: slots.flatMap((s, k) => (s.includes(id) ? [k + 1] : [])),
      }] })) },
      { type: 'config', value: { mix_items: slots.map((s, k) => ({ id: k + 1, min_quantity: 1 })) } },
    ],
    ...extra,
  };
}
const COPIES = { 71: { variantId: 72, stockHandle: 'free-y' } };
const giftsFor = (offer, cart) => evaluate({
  offers: [offer], now: Date.now(),
  items: cart.map(([id, quantity]) => ({ variant_id: id, quantity, original_line_price: 0 })),
}).desired.map((d) => [d.variantId, d.quantity]);

test('bundle: any 2 from one list, once per cart', () => {
  const o = convertBundle(rawBundle([[11, 12, 13], [11, 12, 13]]), COPIES);
  assert.deepStrictEqual(giftsFor(o, [[11, 1]]), []);
  assert.deepStrictEqual(giftsFor(o, [[11, 1], [13, 1]]), [[72, 1]]);
  assert.deepStrictEqual(giftsFor(o, [[11, 4]]), [[72, 1]]);
});

test('bundle: one from each list', () => {
  const o = convertBundle(rawBundle([[11], [12]]), COPIES);
  assert.deepStrictEqual(giftsFor(o, [[11, 2]]), []);
  assert.deepStrictEqual(giftsFor(o, [[11, 1], [12, 1]]), [[72, 1]]);
  const duo = convertBundle(rawBundle([[1, 2], [1, 2]], { id: 34914 }), COPIES);
  assert.deepStrictEqual(giftsFor(duo, [[29529261830, 1], [39277243859043, 1]]), []);
  assert.deepStrictEqual(giftsFor(duo, [[44544269090915, 1], [39277243859043, 1]]), [[72, 1]]);
});

test('bundle: a stop-lower offer does not shut it out', () => {
  const o = convertBundle(rawBundle([[11], [11]]), COPIES);
  const stop = { ...o, id: 's', priority: 1, stopLower: true, gifts: [{ variantId: 99, quantity: 1 }] };
  const got = evaluate({
    offers: [stop, o], now: Date.now(), items: [{ variant_id: 11, quantity: 2, original_line_price: 0 }],
  });
  assert.deepStrictEqual(got.desired.map((d) => d.variantId).sort(), [72, 99]);
});

test('bundle: left out without a free copy, refused when not understood', () => {
  assert.strictEqual(convertBundle(rawBundle([[11], [12]]), {}), null);
  assert.deepStrictEqual(copiesIn([convert(raw)]), { 51: { variantId: 61, stockHandle: 'free-x' } });
  assert.throws(() => convertBundle(rawBundle([[11, 12], [12, 13], [13]]), COPIES), /overlapping/);
  assert.throws(() => convertBundle(rawBundle([[11], [12]], { recurring_status: true }), COPIES), /recurring/);
});

test('bundle: collection ids are numbers, as in the cart', () => {
  const b = rawBundle([[1], [1]]);
  b.products[0] = { type: 'product_collections', value: [{ collection_id: '500', mix_item_ids: [1, 2] }] };
  assert.deepStrictEqual(convertBundle(b, COPIES).when[0].match, { by: 'collection', values: [500] });
});

test('bundle: one that repeats an offer is recognised', () => {
  const b = convertBundle(rawBundle([[11, 12], [11, 12]]), COPIES);
  const wider = { ...b, id: 'o', when: [{ ...b.when[0], match: { by: 'variant', values: [11, 12, 13] } }] };
  assert.strictEqual(sameOffer(b, [wider]), wider);
  const narrower = { ...b, when: [{ ...b.when[0], match: { by: 'variant', values: [11] } }] };
  assert.strictEqual(sameOffer(b, [narrower]), undefined);
  assert.strictEqual(sameOffer(b, [{ ...wider, gifts: [{ variantId: 99 }] }]), undefined);
  assert.strictEqual(sameOffer(b, [{ ...wider, endsAt: '2026-01-01T00:00:00Z' }]), undefined);
});

test('spend levels: a level with a top limit still counts as reached, and many brands name none', () => {
  const low = offer('low', { choose: 1, when: [rule(vendor('Aveda'), { unit: 'amount', min: 390000, max: 699900 })], gifts: [gift(500), gift(600)] });
  const high = offer('high', { when: [rule(vendor('Aveda'), { unit: 'amount', min: 700000 })], gifts: [gift(700)] });
  const r = evaluate({ offers: [low, high, storeWide], items: [line(1, 1, 'Aveda', 9000)], now: NOW });
  assert.deepStrictEqual(r.levels.map((l) => [l.offerId, l.label, l.met, l.max]),
    [['low', 'Aveda', true, 699900], ['high', 'Aveda', true, null]]);
  assert.deepStrictEqual(wanted(r), { 700: 1 });
  const many = evaluate({ offers: [storeWide], items: [line(1, 1, "L'Oreal", 500)], now: NOW });
  assert.strictEqual(many.met.store.label, null);
});

test('spend levels: one that shuts out the gifts already earned says it replaces them', () => {
  const low = offer('low', { priority: 15, when: [rule(vendor('K18'))], gifts: [gift(500)] });
  const list = { by: 'variant', values: [1] };
  const high = (stopLower) => offer('high', {
    priority: 5, stopLower, when: [rule(list, { unit: 'amount', min: 600000 })], gifts: [gift(700)],
  });
  const level = (stopLower) => evaluate({ offers: [low, high(stopLower)], items: [line(1, 1, 'K18', 4500)], now: NOW }).levels[0];
  assert.deepStrictEqual([level(true).replaces, level(true).listed], [true, true]);
  assert.strictEqual(level(false).replaces, false);
});
