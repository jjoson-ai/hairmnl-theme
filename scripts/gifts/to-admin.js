#!/usr/bin/env node
/*
 * Turn our offer file into Shopify admin entries (metaobject `gift_offer`), to seed the editor
 * with the offers running today.
 *
 *   node scripts/gifts/to-admin.js assets/hm-gift-offers.json > admin-offers.json
 *
 * Prints { entries: [metaobjectUpsert input], copies: [metafieldsSet input] }. It writes nothing
 * to the store. Anything it cannot express in the entry's fields stops it.
 */
'use strict';

const gid = (type) => (id) => 'gid://shopify/' + type + '/' + id;
const variant = gid('ProductVariant');
const collection = gid('Collection');
const LIST_MAX = 128; // Shopify's limit for a list field

function fail(offer, what) {
  throw new Error('Offer ' + offer.id + ' "' + offer.title + '": ' + what);
}

function pesos(offer, centavos) {
  if (centavos % 100) fail(offer, 'amount with centavos: ' + centavos);
  return centavos / 100;
}

function entry(offer) {
  if (offer.when.length !== 1) fail(offer, offer.when.length + ' conditions');
  const c = offer.when[0];
  const fields = { title: offer.title };
  if (offer.message) fields.message = offer.message;
  if (offer.startsAt) fields.starts_at = offer.startsAt.replace(/\.\d+Z$/, 'Z');
  if (offer.endsAt) fields.ends_at = offer.endsAt.replace(/\.\d+Z$/, 'Z');

  const { by, values, each } = c.match;
  if (by === 'vendor') fields.brands = JSON.stringify(values);
  else if (by === 'collection') fields.collections = JSON.stringify(values.map(collection));
  else if (by === 'variant') {
    if (values.length > 3 * LIST_MAX) fail(offer, values.length + ' products');
    ['variants', 'variants_2', 'variants_3'].forEach((key, i) => {
      const part = values.slice(i * LIST_MAX, (i + 1) * LIST_MAX);
      if (part.length) fields[key] = JSON.stringify(part.map(variant));
    });
  } else fail(offer, 'match by ' + by);

  if (each) {
    const single = each.every((g) => g.variantIds.length === 1 && g.quantity === 1);
    const listed = each.flatMap((g) => g.variantIds).sort().join();
    if (!single || listed !== [...values].sort().join()) fail(offer, 'bundle groups other than one of each product');
    if (c.unit !== 'quantity') fail(offer, 'bundle by amount');
    fields.one_of_each = 'true';
    if (c.min !== each.length) fields.items_at_least = String(c.min);
  } else if (c.unit === 'amount') {
    fields.spend_at_least = String(pesos(offer, c.min));
    if (c.max != null) fields.spend_at_most = String(pesos(offer, c.max));
  } else {
    if (c.max != null) fail(offer, 'maximum number of items');
    fields.items_at_least = String(c.min);
  }
  if (c.multiply) fields.repeat = 'true';

  if (offer.gifts.some((g) => g.quantity !== 1)) fail(offer, 'gift quantity other than 1');
  fields.gifts = JSON.stringify(offer.gifts.map((g) => variant(g.stockVariantId)));
  if (offer.choose != null) fields.choose = String(offer.choose);
  fields.priority = String(offer.priority);
  if (offer.stopLower) fields.stop_lower = 'true';

  return {
    handle: { type: 'gift_offer', handle: offer.id },
    metaobject: {
      fields: Object.entries(fields).map(([key, value]) => ({ key, value })),
      capabilities: { publishable: { status: 'ACTIVE' } },
    },
  };
}

// One free copy per real product variant.
function copies(offers) {
  const byReal = new Map();
  offers.forEach((o) => o.gifts.forEach((g) => {
    const known = byReal.get(g.stockVariantId);
    if (known && known !== g.variantId) fail(o, 'two free copies of ' + g.stockVariantId);
    byReal.set(g.stockVariantId, g.variantId);
  }));
  return [...byReal].map(([real, copy]) => ({
    ownerId: variant(real), namespace: 'hm_gifts', key: 'free_copy',
    type: 'variant_reference', value: variant(copy),
  }));
}

function convert(offers) {
  return { entries: offers.map(entry), copies: copies(offers) };
}

module.exports = { convert };

if (require.main === module) {
  const file = process.argv[2];
  if (!file) {
    console.error('Usage: node scripts/gifts/to-admin.js <hm-gift-offers.json>');
    process.exit(2);
  }
  const { offers } = JSON.parse(require('fs').readFileSync(file, 'utf8'));
  process.stdout.write(JSON.stringify(convert(offers), null, 1) + '\n');
}
