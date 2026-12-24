#!/usr/bin/env node
/*
 * Turn BOGOS's storefront rules into our offer format (bd seo-platform-bgs.1).
 *
 * Get the input from any hairmnl.com page, in the browser console:
 *   copy(JSON.stringify(Object.values(window.FGSECOMAPP.offers)))
 * then: node scripts/gifts/import-bogos.js bogos-offers.json > assets/hm-gift-offers.json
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

module.exports = { convert };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error('Usage: node scripts/gifts/import-bogos.js <bogos-offers.json>');
    process.exit(2);
  }
  const raw = JSON.parse(require('fs').readFileSync(file, 'utf8'));
  process.stdout.write(JSON.stringify({ offers: Object.values(raw).map(convert) }, null, 1) + '\n');
}
