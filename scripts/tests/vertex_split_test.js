// Runs the 50/50 test's scripts in a real browser on a made-up page: which rail
// a visitor sees and which events are sent. No store access.
//
//   node scripts/tests/vertex_split_test.js     (needs playwright)
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { chromium } = require("playwright");

const snippet = (name) => fs.readFileSync(path.join(__dirname, "../../snippets", name + ".liquid"), "utf8")
  .replace(/{%-? comment -?%}[\s\S]*?{%-? endcomment -?%}/g, "")
  .replace(/{{ shop\.metafields\.vertex\.seo_platform_base[^}]*}}/, "https://events.test")
  .replace(/{{ shop\.metafields\.vertex\.seo_platform_slug[^}]*}}/, "hm")
  .replace(/{%-? render 'vertex-visitor-id' -?%}/, () => snippet("vertex-visitor-id"))
  .replace(/{%[\s\S]*?%}/g, "");

const rail = (side, widget = "pdp-fbt", placement = "pdp_below_atc") => `
  <section class="vrec-slot" data-vx-side="${side}" data-vertex-widget-id="${widget}"
    data-vertex-placement="${placement}:${side}" data-vertex-anchor-product-id="1" data-vertex-products="${side}1,${side}2">
    <div class="vrec-card" data-vertex-product-id="${side}1"><a href="#/products/x">${side}</a>
      <div class="home"><button class="one" data-vrec-add>+</button><div data-qb-popover><button class="many" data-vrec-add>+</button></div></div>
    </div></section>`;
const pageWith = (rails) => `<!doctype html><html><body>${snippet("vertex-picks-side")}
  <script>window.sideBeforeRails = window.__vxSide</script>${rails}<div id="drawer"></div>
  ${snippet("vertex-picks-side")}${snippet("vertex-recs-instrumentation")}</body></html>`;
const page = pageWith(rail("google") + rail("own"));

const ID = "6f0c1c1e-0000-4000-8000-00000000000a";

(async () => {
  const browser = await chromium.launch();
  // id: Shopify's visitor id, in the response headers, or in the cookie `after` ms into the page.
  const visit = async ({ side, id = ID, after = 0, url = "https://shop.test/", ctx, body = page } = {}) => {
    ctx = ctx || (await browser.newContext());
    const p = await ctx.newPage();
    const events = [];
    const errors = [];
    p.on("pageerror", (e) => errors.push(e.message));
    await p.addInitScript(([side, id, after]) => {
      if (side) localStorage.setItem("__vx_picks_side", side);
      if (id && after) setTimeout(() => { document.cookie = "shopify_client_id=" + id; }, after);
    }, [side, id, after]);
    await p.route("**/*", (r) => {
      if (r.request().url().startsWith("https://events.test")) {
        events.push(...JSON.parse(r.request().postData()).events);
        return r.fulfill({ status: 204 });
      }
      const headers = id && !after ? { "server-timing": `cfRequestDuration;dur=1, _y;desc="${id}"` } : {};
      return r.fulfill({ contentType: "text/html", body, headers });
    });
    await p.goto(url);
    await p.waitForTimeout(300 + (after ? after + 1000 : 0));
    const seen = await p.$$eval(".vrec-slot", (els) => els.filter((e) => e.offsetParent !== null).map((e) => e.dataset.vxSide));
    return { p, ctx, events, errors, seen, before: await p.evaluate(() => window.sideBeforeRails) };
  };
  const brief = (events) => events.map((e) => [e.event_type, e.product_id, e.placement, e.visitor_id]);

  for (const side of ["google", "own"]) {
    const at = "pdp_below_atc:" + side;
    const v = await visit({ side });
    assert.deepStrictEqual(v.seen, [side]);
    assert.strictEqual(v.before, side, "the side is known before the rails");
    assert.deepStrictEqual(brief(v.events), [
      ["vertex-rec-impression", side + "1", at, ID],
      ["vertex-rec-impression", side + "2", at, ID],
      ["vertex-picks-side", undefined, side, ID],
    ]);
    v.events.length = 0;
    await v.p.click(`[data-vx-side=${side}] a`);
    await v.p.click(`[data-vx-side=${side}] .one`);
    // hairmnl-common.js moves an open variant list to <body>.
    await v.p.evaluate((s) => {
      const pop = document.querySelector(`[data-vx-side=${s}] [data-qb-popover]`);
      pop._qbHome = pop.parentNode;
      document.body.appendChild(pop);
    }, side);
    await v.p.click("body > [data-qb-popover] .many");
    await v.p.waitForTimeout(200);
    assert.deepStrictEqual(brief(v.events), [
      ["vertex-rec-click", side + "1", at, ID],
      ["vertex-rec-add", side + "1", at, ID],
      ["vertex-rec-add", side + "1", at, ID],
    ], "the side is reported once, not with every event");
    // A drawer that arrives later follows the same side.
    const late = await v.p.evaluate((html) => {
      document.getElementById("drawer").innerHTML = html;
      return [...document.querySelectorAll("#drawer .vrec-slot")].filter((e) => e.offsetParent !== null).map((e) => e.dataset.vxSide);
    }, rail("google", "cart-drawer", "d") + rail("own", "cart-drawer", "d"));
    assert.deepStrictEqual(late, [side]);
    // The cart code says when it drew a row. The side in view is counted, once per set of products.
    v.events.length = 0;
    await v.p.evaluate(() => {
      const root = document.getElementById("drawer");
      const drawn = () => document.dispatchEvent(new CustomEvent("hm:rail:rendered", { detail: { root } }));
      drawn();
      drawn();
    });
    await v.p.waitForTimeout(200);
    assert.deepStrictEqual(brief(v.events), [
      ["vertex-rec-impression", side + "1", "d:" + side, ID],
      ["vertex-rec-impression", side + "2", "d:" + side, ID],
    ]);
    assert.deepStrictEqual(v.errors, []);
  }

  // Every pick of this visitor's side was filtered out: still in the test.
  const empty = await visit({ side: "own", body: pageWith(rail("google")) });
  assert.deepStrictEqual([empty.seen, brief(empty.events)], [[], [["vertex-picks-side", undefined, "own", ID]]]);

  // First page: the id shows up late. The side is reported once it does.
  const slow = await visit({ side: "own", after: 1500 });
  assert.deepStrictEqual(brief(slow.events).at(-1), ["vertex-picks-side", undefined, "own", ID]);
  assert.match(slow.events[0].visitor_id, /^anon-/);

  // No id at all (ad blocker): the rail works, the visitor is not counted.
  const blocked = await visit({ id: null });
  assert.strictEqual(blocked.seen.length, 1);
  assert(!blocked.events.some((e) => e.event_type === "vertex-picks-side"));

  const looking = await visit({ url: "https://shop.test/?vx_picks=own" });
  assert.deepStrictEqual([looking.seen, looking.events], [["own"], []]);
  assert.strictEqual(await looking.p.evaluate(() => localStorage.getItem("__vx_picks_side")), null, "looking is not kept");

  // The id decides the first time, also after the browser cleared its storage.
  for (const [last, side] of [["0", "google"], ["7", "own"], ["a", "google"], ["f", "own"]]) {
    const v = await visit({ id: ID.slice(0, -1) + last });
    assert.deepStrictEqual(v.seen, [side]);
    await v.p.evaluate(() => localStorage.clear());
    assert.deepStrictEqual((await visit({ id: ID.slice(0, -1) + last, ctx: v.ctx })).seen, [side]);
  }

  // Without one: roughly half and half, and the same side on every page.
  const twice = async () => {
    const first = await visit({ id: null });
    const again = await visit({ id: null, ctx: first.ctx });
    assert.deepStrictEqual(again.seen, first.seen);
    await first.ctx.close();
    return first.seen[0];
  };
  const drawn = [];
  for (let i = 0; i < 5; i++) drawn.push(...(await Promise.all(Array.from({ length: 6 }, twice))));
  const own = drawn.filter((side) => side === "own").length;
  assert(own > 3 && own < 27, `own side for ${own} of 30`);

  await browser.close();
  console.log("ok");
})().catch((e) => { console.error(e); process.exit(1); });
