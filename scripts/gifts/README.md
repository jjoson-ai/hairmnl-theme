# Our own free gifts (replacing BOGOS)

Tickets: bd `seo-platform-bgs` (in seo-platform).

- `assets/hm-gift-engine.js`: the rules. Pure functions.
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

- BOGOS sells untracked ₱0 copies of gift products. Who lowers the original's stock is not confirmed (bgs.4).
- The 14 mix-and-match bundles are separate Shopify discounts, not part of this engine (bgs.7).
