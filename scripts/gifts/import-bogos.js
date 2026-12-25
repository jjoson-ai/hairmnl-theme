#!/usr/bin/env node
/*
 * Turn BOGOS's storefront rules into our offer format (bd seo-platform-bgs.1).
 *
 * Get the input from any hairmnl.com page, in the browser console:
 *   copy(JSON.stringify(Object.values(window.FGSECOMAPP.offers)))
 *   copy(JSON.stringify(window.FGSECOMAPP.bundles))
 * then: node scripts/gifts/import-bogos.js bogos-offers.json bogos-bundles.json [copies.json] \
 *         > assets/hm-gift-offers.json
 *
 * A bundle's gift is the full-price product, made free by BOGOS's own discount. Ours has to be a
 * PHP 0 copy. The offers already have some; copies.json adds others:
 *   { "<real variant id>": { "variantId": <copy>, "stockHandle": "<real product's handle>" } }
 * Bundles whose gift has no copy, or that repeat an offer, are left out and named on stderr.
 *
 * Anything this script does not understand stops the import. An offer that is
 * converted wrongly would hand out gifts, so there is no best-effort mode.
 */
'use strict';

function fail(offer, what) {
  throw new Error('Offer ' + offer.id + ' "' + offer.title + '": ' + what);
}

function matchFor(offer, narrow) {
  if (narrow.filter_option !== 'include') fail(offer, 'filter ' + narrow.filter_option);
  const keys = Object.keys(narrow.value);
  if (narrow.type === 'product_vendors') return { by: 'vendor', values: keys };
  if (narrow.type === 'product_collections') return { by: 'collection', values: keys.map(Number) };
  if (narrow.type !== 'variants_ids') fail(offer, 'match type ' + narrow.type);

  // Keys are PRODUCT ids; the variants sit inside. `quantity` marks a bundle part.
  const products = keys.map((k) => narrow.value[k]);
  const values = products.flatMap((p) => p.variants.map((v) => v.id));
  const each = products.filter((p) => p.quantity != null && p.quantity !== '').map((p) => ({
    variantIds: p.variants.map((v) => v.id),
    quantity: Number(p.quantity),
  }));
  if (each.length && each.length !== products.length) fail(offer, 'mixed per-product quantities');
  // A single product with a quantity is just the total; several make a bundle.
  return each.length > 1 ? { by: 'variant', values, each } : { by: 'variant', values };
}

function conditionFor(offer, c) {
  const unit = { money: 'amount', number_of_products: 'quantity' }[c.unit];
  if (!unit) fail(offer, 'unit ' + c.unit);
  if (c.product_narrow.length !== 1) fail(offer, c.product_narrow.length + ' product filters');
  const scale = unit === 'amount' ? 100 : 1;
  return {
    unit,
    min: Math.round(Number(c.min_amount) * scale),
    max: c.max_amount == null ? null : Math.round(Number(c.max_amount) * scale),
    multiply: Boolean(c.is_multiply),
    match: matchFor(offer, c.product_narrow[0]),
  };
}

function convert(offer) {
  const s = offer.gift_settings;
  if (offer.sub_conditions) fail(offer, 'sub-conditions');
  if (offer.condition_relationship && offer.condition_relationship !== 'and') {
    fail(offer, 'condition relationship ' + offer.condition_relationship);
  }
  if (s.cal_gift_for_other_rules) fail(offer, 'gift counts toward other rules');
  if (offer.gift_should_the_same && offer.gift_should_the_same.status) fail(offer, 'same-as-bought gift');
  const all = s.customer_will_receive === 'auto_add_all_gifts' || Boolean(s.auto_add_all_gifts);
  if (!all && s.customer_will_receive !== 'number_of_gift_can_receive') fail(offer, s.customer_will_receive);
  // Keyed by the ORIGINAL gift variant.
  const autoQty = s.auto_add_all_quantity || {};

  const originals = s.original_products_to_clone || [];
  const gifts = offer.gift_items.map((g) => {
    if (g.discount_type !== 'percentage' || Number(g.discount_value) !== 100 || Number(g.price) !== 0) {
      fail(offer, 'gift that is not free');
    }
    const original = originals.find((p) => p.product_shopify_id === g.original_product_shopify_id);
    const qty = original && (original.variants_qty || [])
      .find((q) => q.id === g.original_variant_shopify_id);
    return {
      variantId: g.variant_shopify_id,
      stockVariantId: g.original_variant_shopify_id,
      stockHandle: g.gift_product.original_product_handle,
      quantity: Number((all && autoQty[g.original_variant_shopify_id]) || (qty && qty.quantity) || 1),
      title: g.gift_product.title.replace(/^»\s*/, '').replace(/\s*\(100% off\)$/, ''),
    };
  });

  return {
    id: String(offer.id),
    title: offer.title,
    message: offer.offer_name || null,
    priority: Number(offer.priority),
    stopLower: Boolean(offer.stop_lower_priority),
    startsAt: offer.start_time || null,
    endsAt: offer.end_time || null,
    when: offer.offer_conditions.map((c) => conditionFor(offer, c)),
    gifts,
    choose: all ? null : Number(s.number_of_gift_can_receive),
  };
}

// BOGOS has these as "any 2 of the three", but the offer's name says otherwise. The name wins,
// as it is what shoppers read. Each entry is a list of groups, one unit needed from each.
const BUNDLE_GROUPS = {
  // Davines OI Duo + Oil or Milk
  34914: [[44544269090915], [29529261830, 39277243859043]],
};

function sum(numbers) {
  return numbers.reduce((a, b) => a + b, 0);
}

// The buying rule of a mix-and-match bundle: any N from one list, or one from each of several.
function bundleMatch(bundle, tierQuantity) {
  const config = bundle.products.find((p) => p.type === 'config');
  const parts = bundle.products.filter((p) => p.type !== 'config');
  const slots = config.value.mix_items;
  if (slots.some((s) => s.max_quantity)) fail(bundle, 'maximum quantity');
  const types = new Set(parts.map((p) => p.type));
  if (types.size !== 1) fail(bundle, 'match types ' + [...types]);
  const type = parts[0].type;
  const entries = parts.flatMap((p) => p.value);

  let groups = BUNDLE_GROUPS[bundle.id];
  if (type === 'product_collections') {
    entries.forEach((c) => {
      if (c.mix_item_ids.length !== slots.length) fail(bundle, 'collection in only some slots');
    });
  } else if (type !== 'variants_ids') {
    fail(bundle, 'match type ' + type);
  }
  const variants = type === 'variants_ids' ? entries.flatMap((p) => p.variants) : [];
  if (!groups && type === 'variants_ids') {
    const everywhere = variants.every((v) => v.mix_item_ids.length === slots.length);
    if (!everywhere) {
      if (variants.some((v) => v.mix_item_ids.length !== 1)) fail(bundle, 'overlapping slots');
      groups = slots.map((s) => variants.filter((v) => v.mix_item_ids[0] === s.id).map((v) => v.id));
      if (groups.some((g) => !g.length)) fail(bundle, 'empty slot');
    }
  }
  if (groups) {
    if (tierQuantity > groups.length) fail(bundle, 'needs more than one of each');
    return {
      min: groups.length,
      match: {
        by: 'variant',
        values: groups.flat(),
        each: groups.map((variantIds) => ({ variantIds, quantity: 1 })),
      },
    };
  }
  return {
    min: Math.max(sum(slots.map((s) => s.min_quantity)), tierQuantity),
    match: type === 'variants_ids'
      ? { by: 'variant', values: variants.map((v) => v.id) }
      : { by: 'collection', values: entries.map((c) => Number(c.collection_id)) },
  };
}

// Returns null when a gift has no PHP 0 copy. `copies` is keyed by the real variant's id.
function convertBundle(bundle, copies) {
  if (bundle.type !== 'mix_match') fail(bundle, 'type ' + bundle.type);
  if (bundle.sub_conditions) fail(bundle, 'sub-conditions');
  if (bundle.recurring || bundle.recurring_status) fail(bundle, 'recurring');
  const quantities = new Set(bundle.discount.map((d) => d.quantity));
  if (quantities.size !== 1) fail(bundle, 'several tiers');

  const free = bundle.discount.flatMap((d) => {
    if (d.discount.type !== 'free_products') fail(bundle, 'discount ' + d.discount.type);
    return d.discount.value.map((p) => {
      if (p.variants.length !== 1) fail(bundle, 'gift with a choice of variants');
      return { product: p, variant: p.variants[0] };
    });
  });
  if (free.some((f) => !copies[f.variant.id])) return null;

  const { min, match } = bundleMatch(bundle, bundle.discount[0].quantity);
  return {
    id: 'bundle-' + bundle.id,
    title: bundle.title,
    message: bundle.sub_title || null,
    // BOGOS runs bundles apart from the offers, so a stop-lower offer never shuts one out.
    priority: 0,
    stopLower: false,
    startsAt: bundle.start_time || null,
    endsAt: bundle.end_time || null,
    when: [{ unit: 'quantity', min, max: null, multiply: false, match }],
    gifts: free.map((f) => ({
      variantId: copies[f.variant.id].variantId,
      stockVariantId: f.variant.id,
      stockHandle: copies[f.variant.id].stockHandle,
      quantity: f.variant.quantity,
      title: f.product.title,
    })),
    choose: null,
  };
}

// The offer that already gives a bundle's gifts for the same products, if there is one. BOGOS
// gives a bundle in its own box on the page; here both rules would fire and the gift would double.
function sameOffer(bundle, offers) {
  const [need] = bundle.when;
  if (need.match.by !== 'variant' || need.match.each) return undefined;
  const ids = (o) => o.gifts.map((g) => g.variantId).sort().join();
  return offers.find((o) => {
    const [has] = o.when;
    return o.when.length === 1 && o.choose === null && ids(o) === ids(bundle)
      && has.unit === 'quantity' && has.min <= need.min && has.max === null
      && has.match.by === 'variant' && !has.match.each
      && need.match.values.every((v) => has.match.values.includes(v))
      && (!o.endsAt || (bundle.endsAt && o.endsAt >= bundle.endsAt));
  });
}

// The PHP 0 copies the offers already use, by real variant.
function copiesIn(offers) {
  const copies = {};
  offers.forEach((o) => o.gifts.forEach((g) => {
    copies[g.stockVariantId] = { variantId: g.variantId, stockHandle: g.stockHandle };
  }));
  return copies;
}

module.exports = { convert, convertBundle, copiesIn, sameOffer };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error('Usage: node scripts/gifts/import-bogos.js <bogos-offers.json>');
    process.exit(2);
  }
  const read = (f) => JSON.parse(require('fs').readFileSync(f, 'utf8'));
  const offers = Object.values(read(file)).map(convert);
  if (process.argv[3]) {
    const copies = { ...copiesIn(offers), ...(process.argv[4] ? read(process.argv[4]) : {}) };
    read(process.argv[3]).forEach((bundle) => {
      const offer = convertBundle(bundle, copies);
      const same = offer && sameOffer(offer, offers);
      const why = !offer ? 'a gift has no free copy' : same && 'offer ' + same.id + ' already gives it';
      if (why) console.error('LEFT OUT, ' + why + ': ' + bundle.id + ' ' + bundle.title);
      else offers.push(offer);
    });
  }
  process.stdout.write(JSON.stringify({ offers }, null, 1) + '\n');
}
