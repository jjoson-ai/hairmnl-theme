# Our own free gifts (replacing BOGOS)

Tickets: bd `seo-platform-bgs` (in seo-platform).

- `assets/hm-gift-engine.js`: the rules. Pure functions.
- `assets/hm-gifts.js`, `snippets/hm-gifts.liquid`, `sections/hm-gift-cart.liquid`: the cart side.
  Off unless the theme setting "Use our own free gifts" is on.
- `scripts/gifts/import-bogos.js`: converts BOGOS's public storefront rules to our format.
- Tests: `node --test scripts/gifts/*.test.js`

## Where the offers come from

The theme setting "Read gift offers from Content > Gift offers" picks one of two places:

- off (today): `assets/hm-gift-offers.json`, made by `import-bogos.js`;
- on: entries the team edits in Shopify admin (metaobject `gift_offer`), turned into the same JSON
  by `sections/hm-gift-offers.liquid`. seo-platform reads the same entries
  (`api/app/services/gift_offers.py`), checks them, and makes the free copies.

The fields are in `gift-offer-definition.json`. `to-admin.js` turns the offer file into entries,
to seed the editor. Neither writes to the store. Test:
`ruby scripts/tests/gift_offers_section_test.rb`.

An entry filled in wrongly is left out, never guessed at. The team picks the real product as a
gift; its ₱0 copy is found through the variant metafield `hm_gifts.free_copy`, and a gift without
one is not given.

Shopify gives a theme only the first 50 of a list unless it is paginated (the Davines offer lists
285), so before the setting goes on, compare what the theme reads with what the platform reads:
save `/cart?section_id=hm-gift-offers` from the preview and run, in seo-platform/api,
`python -m app.services.gift_offers --theme page.html`. Do it again after changing either reader.

The seeded links point at BOGOS's own ₱0 copies. Check that they are still there after the app is
removed: a gift without its copy is not given.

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
- The 14 mix-and-match bundles all give a free item, so they are offers here (`bundle-<id>`). BOGOS
  makes the full-price product free with its own discount; ours needs a ₱0 copy, listed in
  `copies.json` (pass it to the importer). The six Aveda ones have theirs: five drafts made by hand
  on Dec 29. **Set them to Active and put them on Online Store at the switch, or those gifts can't be
  added to a cart.** The TYMO bundle repeats offer 87758 and two Davines OI ones have no copy, so
  the importer leaves those out and names them.
- Bundle 25047 (Botanical Repair) gives nothing while the real Nutriplenish 40ml is a draft with 0
  in stock (Dec 29).
- A bundle here counts whatever is in the cart, gives its gift once, and adds up with other offers.
  How BOGOS treats 4 units, or products added outside its bundle box, is not checked yet.
- "OI Duo + Oil or Milk" needs the Duo here, as its name says. BOGOS's own setting also accepts
  Oil + Milk.
- A gift the shopper takes out stays out for that cart; an "Add back" button returns it.
- A gift Shopify refuses (422, sold out) is not tried again on that page. Any other failed add
  gets one more try after two seconds.
- While the cart is empty, each pass asks only for `/cart.js`. Product pages also load the offers
  (9 KB), to know whether Buy it now earns a gift.
- No BOGOS script or style hides the ₱0 copies. On live (Dec 25) search and suggestions don't show
  them, but /collections/all sorted by lowest price does (35 of the first 36). Skipping them in the
  section leaves an almost empty page, because Shopify splits the pages first. The fix is a
  collection with the handle `all` and the rule "price above 0", made in the admin.
- BOGOS gave no Davines bundle gift to products added normally, so its bundles seem to need the
  bundle box. Ours count any cart.
- The ₱0 copies can be bought by link without the cart script, as with BOGOS today. The order
  report in seo-platform (`gift_orders.py`) lists those as extra gifts.

## Trying it on a preview theme

1. Make `assets/hm-gift-offers.json` with the importer (command at the top of `import-bogos.js`).
   Offers change weekly, so make it again first. 45 of the 46 committed ones end Dec 31, 2026.
2. Push the branch to an unpublished theme.
3. In that theme: turn the BOGOS app embed off, then turn "Use our own free gifts" on.

Buy it now skips the cart. When the product alone earns an automatic gift, `hm-gifts.js` takes the
click: it adds the product, waits for the gift and goes to checkout (to the cart if something was
in it already). Pressing it again after coming back from checkout does not add the product twice, and a
product left behind by an earlier Buy it now goes when another one is bought. A gift the shopper would only get to choose does not stop Buy it now.

## What the shopper sees

The panel above the cart items has the spend bar of the brand closest to its next gift, then one
open choice with any others folded. Gifts are listed under the products, with what they are worth.
`assets/hm-gifts.js` draws the panel; `snippets/hm-gift-row.liquid` draws the rows, from hidden
line properties the script writes (`_hm_why`, `_hm_was`, `_hm_change`).

- A choice with only one gift left in stock is added without asking.
- A spend level with a top limit (Aveda ₱3,900 stops at ₱6,999) is replaced by the next gift, and
  the bar says "instead".
- The bar also says "instead" when the next offer has "stop lower priority" and so takes other
  gifts away (K18 at ₱6,000), and "selected K18 products" when only listed products count.
- When Shopify refuses a gift, the choice is shown again without it.
- Offers that count products (buy 2) have no bar yet.
