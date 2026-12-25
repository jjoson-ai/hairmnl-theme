# Our own free gifts (replacing BOGOS)

Tickets: bd `seo-platform-bgs` (in seo-platform).

- `assets/hm-gift-engine.js`: the rules. Pure functions.
- `assets/hm-gifts.js`, `snippets/hm-gifts.liquid`, `sections/hm-gift-cart.liquid`: the cart side.
  Off unless the theme setting "Use our own free gifts" is on.
- `scripts/gifts/import-bogos.js`: converts BOGOS's public storefront rules to our format.
- Tests: `node --test scripts/gifts/*.test.js`

## What was checked against BOGOS on the live store (guest carts, no orders, Dec 25 2026)

| Cart | BOGOS added |
|---|---|
| 1 LP shampoo | 2 x Vitamino mask (one gift, "choose 2") |
| 1 Kérastase Genesis shampoo | Genesis serum x1, Gloss drops x2 (two offers add up) |
| 3 x the same Davines shampoo | nothing (a bundle needs each product) |
| 3 x K18 mask 15ml + Genesis shampoo | K18 5ml only (stop-lower-priority) |

## Not the same as BOGOS yet

- BOGOS sells untracked ₱0 copies of gift products and takes the original's stock on every order
  (admin adjustment history, Dec 25). Our own stock job must take over at the switch (bgs.4).
- The 14 mix-and-match bundles are not in the offers file. All give a free item, so they can
  probably be rules here (bgs.7).
- A gift the shopper takes out stays out for that cart; an "Add back" button returns it.
- A gift Shopify refuses (422, sold out) is not tried again on that page. Any other failed add
  gets one more try after two seconds.
- A page that loads with an empty cart asks only for `/cart.js`.
- The ₱0 copies can be bought by link without the cart script, as with BOGOS today. The order
  report in seo-platform (`gift_orders.py`) lists those as extra gifts.

## Trying it on a preview theme

1. Make `assets/hm-gift-offers.json` with the importer (command at the top of `import-bogos.js`).
   Offers change weekly, so make it again first. 45 of the 46 committed ones end Dec 31, 2026.
2. Push the branch to an unpublished theme.
3. In that theme: turn the BOGOS app embed off, then turn "Use our own free gifts" on.

Still open: Buy it now skips the cart, so it skips gifts; the gift picker and progress bar are unstyled
until the Figma prototype (bgs.6).
