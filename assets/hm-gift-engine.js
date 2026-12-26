/*
 * HairMNL gift rules engine (bd seo-platform-bgs.2). Pure functions: no DOM, no network.
 * Given our offers and a cart, returns the free-gift lines the cart should hold.
 * Behaviour matches BOGOS where checked on the live store (Dec 25 2026); see
 * scripts/gifts/README.md.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.HMGiftEngine = factory();
})(this, function () {
  'use strict';

  var PROPERTY = '_hm_gift';
  // The free copies BOGOS made, and ours. Known by address, so that the copy of an offer that was
  // since taken off the list still can't be bought for nothing.
  var COPY = /-(sca_clone_freegift|hm-gift)(-\d+)?$/;

  function giftVariantIds(offers) {
    var ids = {};
    offers.forEach(function (o) {
      o.gifts.forEach(function (g) { ids[g.variantId] = true; });
    });
    return ids;
  }

  function isActive(offer, now) {
    if (offer.startsAt && now < Date.parse(offer.startsAt)) return false;
    if (offer.endsAt && now > Date.parse(offer.endsAt)) return false;
    return true;
  }

  function isGift(line, gifts) {
    return Boolean((line.properties && line.properties[PROPERTY]) || gifts[line.variant_id] ||
      (COPY.test(line.handle || '') && !line.original_line_price));
  }

  // Gift lines never count towards a rule, whoever added them.
  function buyingLines(items, gifts) {
    return items.filter(function (i) { return !isGift(i, gifts); });
  }

  function matches(line, match) {
    var values = match.values;
    if (match.by === 'vendor') return values.indexOf(line.vendor) !== -1;
    if (match.by === 'variant') return values.indexOf(line.variant_id) !== -1;
    if (match.by === 'collection') {
      return (line.collections || []).some(function (c) { return values.indexOf(c) !== -1; });
    }
    throw new Error('Unknown match type: ' + match.by);
  }

  function quantityOf(lines) {
    return lines.reduce(function (n, l) { return n + l.quantity; }, 0);
  }

  // Amounts are in the cart's minor unit (centavos), before discount codes.
  function amountOf(lines) {
    return lines.reduce(function (n, l) { return n + l.original_line_price; }, 0);
  }

  // How many times a condition is met (0 = not met), and how far along the cart is.
  function measure(condition, lines) {
    var hit = lines.filter(function (l) { return matches(l, condition.match); });
    var have = condition.unit === 'amount' ? amountOf(hit) : quantityOf(hit);
    var met = have >= condition.min && (condition.max == null || have <= condition.max);
    var times = met ? (condition.multiply ? Math.floor(have / condition.min) : 1) : 0;

    // A bundle: every product in `each` needs its own quantity, not only the total.
    (condition.match.each || []).forEach(function (group) {
      var inGroup = quantityOf(hit.filter(function (l) {
        return group.variantIds.indexOf(l.variant_id) !== -1;
      }));
      var groupTimes = Math.floor(inGroup / group.quantity);
      if (!condition.multiply) groupTimes = Math.min(groupTimes, 1);
      times = Math.min(times, groupTimes);
    });
    return { times: times, have: have };
  }

  function timesMet(offer, lines) {
    return offer.when.reduce(function (times, c) {
      return Math.min(times, measure(c, lines).times);
    }, Infinity);
  }

  // The brand of the cart lines that count for a condition, when they all share one. It is
  // only for the words on screen. An offer for many brands is not one brand's offer.
  function brandOf(condition, lines) {
    if (condition.match.by === 'vendor' && condition.match.values.length > 1) return null;
    var brand = null;
    var hit = lines.filter(function (l) { return matches(l, condition.match); });
    for (var i = 0; i < hit.length; i++) {
      if (brand !== null && hit[i].vendor !== brand) return null;
      brand = hit[i].vendor || null;
    }
    return brand;
  }

  // What the cart screens say about a met or near offer: its first condition.
  function about(offer, lines) {
    var c = offer.when[0];
    return { offerId: offer.id, unit: c.unit, min: c.min, label: brandOf(c, lines) };
  }

  function add(desired, gift, quantity, offerId) {
    var d = desired[gift.variantId] ||
      (desired[gift.variantId] = { variantId: gift.variantId, quantity: 0, offerIds: [] });
    d.quantity += quantity;
    if (d.offerIds.indexOf(offerId) === -1) d.offerIds.push(offerId);
  }

  /*
   * input:
   *   offers      our offer list
   *   items       cart lines in /cart.js shape, each with `collections` (ids)
   *   now         epoch ms
   *   choices     { offerId: [variantId, ...] } picked by the shopper
   *   available   function(gift) -> false when the gift is out of stock
   */
  function evaluate(input) {
    var now = input.now;
    var choices = input.choices || {};
    var available = input.available || function () { return true; };
    var offers = input.offers;
    var lines = buyingLines(input.items, giftVariantIds(offers));
    var desired = {};
    var pickers = [];
    var progress = [];
    var levels = []; // spend levels of the brands in the cart, met or not
    var applied = [];
    var met = {}; // what each met offer is about, by id

    // Priority 1 is the highest. A met offer with stopLower shuts out every larger number.
    var ordered = offers.filter(function (o) { return isActive(o, now); })
      .slice().sort(function (a, b) { return a.priority - b.priority; });
    var stopAfter = Infinity;

    ordered.forEach(function (offer) {
      if (offer.priority > stopAfter) return;
      var gifts = offer.gifts.filter(function (g) { return available(g); });
      if (!gifts.length) return; // sold out: the offer is off, and it stops nothing

      var times = timesMet(offer, lines);
      offer.when.forEach(function (c) {
        if (offer.when.length !== 1 || c.unit !== 'amount') return;
        var have = measure(c, lines).have;
        if (!have) return;
        // reached: the spend is there, also when a top limit has since passed the offer by.
        levels.push({
          offerId: offer.id, label: brandOf(c, lines), min: c.min, max: c.max, have: have, met: have >= c.min,
          choice: offer.choose != null && gifts.length > 1, gift: gifts[0],
          listed: c.match.by !== 'vendor', // some of a brand's products count, not all of them
          shutsBelow: offer.stopLower ? offer.priority : Infinity,
        });
      });
      if (!times) {
        offer.when.forEach(function (c) {
          var m = measure(c, lines);
          if (m.have > 0 && m.have < c.min) {
            progress.push({ offerId: offer.id, unit: c.unit, have: m.have, need: c.min - m.have });
          }
        });
        return;
      }
      applied.push(offer.id);
      met[offer.id] = about(offer, lines);
      if (offer.stopLower) stopAfter = Math.min(stopAfter, offer.priority);

      if (offer.choose == null) {
        gifts.forEach(function (g) { add(desired, g, g.quantity * times, offer.id); });
        return;
      }
      var slots = offer.choose * times;
      // giftsListed: a gift without a free copy is not in `gifts`, but there was a choice.
      if ((offer.giftsListed || offer.gifts.length) === 1) {
        add(desired, gifts[0], slots, offer.id); // "2x FREE mask": one gift, several units
        return;
      }
      var chosen = (choices[offer.id] || []).filter(function (id) {
        return gifts.some(function (g) { return g.variantId === id; });
      }).slice(0, slots);
      chosen.forEach(function (id) {
        add(desired, gifts.filter(function (g) { return g.variantId === id; })[0], 1, offer.id);
      });
      var picker = met[offer.id];
      pickers.push({
        offerId: offer.id, slots: slots, chosen: chosen, options: gifts,
        unit: picker.unit, min: picker.min, label: picker.label,
      });
    });

    // Reaching a level can also take away gifts: those of the met offers that it shuts out.
    levels.forEach(function (level) {
      level.replaces = !level.met && ordered.some(function (o) {
        return met[o.id] && o.priority > level.shutsBelow;
      });
    });

    return {
      desired: Object.keys(desired).map(function (k) { return desired[k]; }),
      pickers: pickers,
      progress: progress,
      levels: levels,
      applied: applied,
      met: met
    };
  }

  /*
   * Changes that turn the cart into the desired state.
   * Returns { updates: {lineKey: quantity}, additions: [/cart/add.js items] }.
   * Any line holding a free copy is managed, so one added by hand is removed.
   */
  function diff(items, desired, offers) {
    var gifts = giftVariantIds(offers);
    var want = {};
    desired.forEach(function (d) { want[d.variantId] = d; });
    var updates = {};
    var seen = {};

    items.forEach(function (line) {
      if (!isGift(line, gifts)) return;
      var d = want[line.variant_id];
      var quantity = d && !seen[line.variant_id] ? d.quantity : 0;
      seen[line.variant_id] = true;
      if (quantity !== line.quantity) updates[line.key] = quantity;
    });

    var additions = desired.filter(function (d) { return !seen[d.variantId]; }).map(function (d) {
      var properties = {};
      properties[PROPERTY] = d.offerIds.join(',');
      return { id: d.variantId, quantity: d.quantity, properties: properties };
    });
    return { updates: updates, additions: additions };
  }

  return { PROPERTY: PROPERTY, evaluate: evaluate, diff: diff, giftVariantIds: giftVariantIds };
});
