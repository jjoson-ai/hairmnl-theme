# Renders snippets/vertex-recommendations.liquid with made-up products and
# checks what a shopper would see. No store access.
#
#   gem install liquid minitest && ruby scripts/tests/vertex_rail_test.rb
require "liquid"
require "minitest/autorun"

SNIPPETS = File.expand_path("../../snippets", __dir__)

class Snippets
  def read_template_file(name)
    return "[{{ product.handle }}]" if name == "vertex-rec-card"
    File.read(File.join(SNIPPETS, "#{name}.liquid"), encoding: "UTF-8")
  end
end

# A list of products in a metafield, as Shopify hands it to Liquid: it can be
# looped over and counted with .count, but has no .size and no [0].
class ProductList < Liquid::Drop
  include Enumerable

  def initialize(items) = @items = items
  def each(&block) = @items.each(&block)
  def count = @items.size
end

# Shopify's all_products: any handle can be looked up.
class AllProducts < Hash
  def key?(_) = true
end

class VertexRailTest < Minitest::Test
  TEMPLATE = "{% render 'vertex-recommendations', placement: placement, product: product, cart: cart, title: title %}"

  # google:/own: are the 50/50 test's lists: products, not handles.
  def product(handle, recs: nil, google: nil, own: nil, **extra)
    base = { "id" => handle.hash.abs, "handle" => handle, "title" => handle, "available" => true, "price" => 90_000,
             "vendor" => "Davines", "tags" => [], "metafields" => { "vertex" => {} } }
    base["metafields"]["vertex"]["recs"] = { "value" => recs.map { |h| { "handle" => h } } } if recs
    { "picks_google" => google, "picks_own" => own }.each do |key, handles|
      next unless handles
      base["metafields"]["vertex"][key] = { "value" => ProductList.new(handles.map { |h| h.is_a?(Hash) ? h : product(h) }) }
    end
    base.merge(extra.transform_keys(&:to_s))
  end

  def line(product, price: 90_000)
    { "product" => product, "final_price" => price }
  end

  def cart(*lines)
    { "items" => lines, "item_count" => lines.size }
  end

  def render(placement, title: "Complete Your Routine", catalog: {}, trending: nil, excluded: [], test_on: nil, lookups: true, theme_id: 141, **vars)
    all = AllProducts.new { |h, k| lookups ? h[k] = product(k) : raise("looked up #{k}") }
    catalog.each { |handle, extra| all[handle] = product(handle, **extra) }
    vertex = { "excluded_handles" => { "value" => excluded } }
    vertex["homepage_trending"] = { "value" => trending.map { |h| { "handle" => h } } } if trending
    vertex["picks_test"] = { "value" => test_on.is_a?(Hash) ? test_on : { "on" => test_on } } unless test_on.nil?
    env = { "placement" => placement, "title" => title, "all_products" => all, "theme" => { "id" => theme_id },
            "shop" => { "metafields" => { "vertex" => vertex } } }
    env.merge!(vars.transform_keys(&:to_s))
    template = Liquid::Template.parse(TEMPLATE, error_mode: :strict)
    # Shopify globals (shop, all_products, cart) are visible inside {% render %}.
    ctx = Liquid::Context.new([{}], {}, { file_system: Snippets.new }, false, nil, [env])
    @html = template.render!(ctx)
  end

  def cards = @html.scan(/\[([^\]]+)\]/).flatten.reject { |h| h.start_with?("data-") }

  # {"google" => [handles shown], "own" => [...]} of a page rendered for the 50/50 test
  def sides
    @html.scan(/<section.*?<\/section>/m).to_h do |rail|
      [rail[/data-vx-side="([^"]*)"/, 1], rail.scan(/\[([a-z0-9]+)\]/).flatten]
    end
  end
  def heading = @html[/vrec-slot__title">([^<]*)/, 1]
  def attr(name) = @html[/data-vertex-#{name}="([^"]*)"/, 1]

  PICKS = (1..12).map { |i| "p#{i}" }

  def test_eight_cards_in_stored_order
    render("pdp_below_atc", product: product("me", recs: PICKS))
    assert_equal PICKS.first(8), cards
    assert_equal "Complete Your Routine", heading
    assert_equal PICKS.first(8).join(","), attr("handles")
    assert_equal ["pdp-fbt", "metafield"], [attr("widget-id"), attr("source")]
  end

  def test_skipped_picks_are_replaced_by_the_next_ones
    render("pdp_below_atc", product: product("me", recs: PICKS), excluded: ["p1"], cart: cart(line(product("p2"))),
           catalog: { "p3" => { available: false }, "p4" => { price: 0 } })
    assert_equal %w[p5 p6 p7 p8 p9 p10 p11 p12], cards
  end

  def test_no_picks_shows_best_sellers_under_an_honest_heading_without_the_product_itself
    render("pdp_below_atc", product: product("b2"), trending: %w[b1 b2 b3])
    assert_equal %w[b1 b3], cards
    assert_equal "Popular Right Now", heading
    assert_equal "fallback_trending", attr("source")
  end

  def test_nothing_to_show_renders_nothing
    render("pdp_below_atc", product: product("me", recs: []))
    assert_empty @html.strip
  end

  def test_cart_takes_turns_over_three_paid_items
    lines = [line(product("gift", recs: %w[g1]), price: 0), line(product("a", recs: %w[a1 x a3])),
             line(product("none")), line(product("b", recs: %w[b1 a b3])), line(product("c", recs: %w[c1 x c3])),
             line(product("d", recs: %w[d1]))]
    %w[cart_above_checkout cart_drawer_below_items].each do |placement|
      render(placement, title: "Complete Your Cart", cart: cart(*lines))
      assert_equal %w[a1 b1 c1 x a3 b3 c3], cards
      assert_equal "Complete Your Cart", heading
    end
    assert_equal "cart-drawer", attr("widget-id")
  end

  def test_cart_stops_at_eight
    render("cart_above_checkout", cart: cart(line(product("a", recs: PICKS)), line(product("b", recs: PICKS.reverse))))
    assert_equal %w[p1 p12 p2 p11 p3 p10 p4 p9], cards
  end

  def test_homepage_best_sellers_are_not_called_for_you
    render("home_below_hero", title: "Recommended for You", trending: %w[b1 b2])
    assert_equal ["Popular Right Now", "homepage-trending", "trending"], [heading, attr("widget-id"), attr("source")]
    render("home_below_hero", title: "Trending now", trending: %w[b1])
    assert_equal "Trending now", heading
  end

  def test_homepage_personal_picks_keep_the_heading
    customer = { "metafields" => { "vertex" => { "recommended_for_you" => { "value" => [{ "handle" => "mine" }] } } } }
    render("home_below_hero", title: "Recommended for You", trending: %w[b1], customer: customer)
    assert_equal %w[mine], cards
    assert_equal "Recommended for You", heading
  end

  G = (1..12).map { |i| "g#{i}" }
  O = (1..12).map { |i| "o#{i}" }

  def test_split_shows_both_lists_on_the_same_rail
    # Nothing here may use the 20 handle lookups a page gets.
    render("pdp_below_atc", product: product("me", recs: PICKS, google: G, own: O), test_on: true, lookups: false)
    assert_equal({ "google" => G.first(8), "own" => O.first(8) }, sides)
    assert_equal %w[pdp_below_atc:google pdp_below_atc:own], @html.scan(/data-vertex-placement="([^"]*)"/).flatten
    assert_equal %w[pdp-fbt pdp-fbt], @html.scan(/data-vertex-widget-id="([^"]*)"/).flatten
    ids = @html.scan(/ id="([^"]*)"/).flatten
    assert_equal ids.uniq, ids
    assert_operator @html.index("__vxSide"), :<, @html.index("<section"), "the side must be known before the rails"
  end

  def test_split_applies_the_same_filters_to_both_sides
    sold_out = product("s1", available: false)
    render("pdp_below_atc", product: product("me", google: [sold_out, "x", *G], own: [sold_out, "x", "free", *O]),
           excluded: %w[free], cart: cart(line(product("x"))), test_on: true)
    assert_equal({ "google" => G.first(8), "own" => O.first(8) }, sides)
  end

  def test_no_split_when_off_or_when_a_list_is_missing
    both = product("me", recs: PICKS, google: G, own: O)
    cases = [[both, nil], [both, false], [both, "true"], [both, { "on" => false, "preview_theme_id" => 140 }],
             [both, { "on" => false, "preview_theme_id" => nil }], [both, {}],
             [product("me", recs: PICKS, google: G), true], [product("me", recs: PICKS, own: O), true],
             [product("me", recs: PICKS, google: [], own: O), true]]
    cases.each do |item, on|
      render("pdp_below_atc", product: item, test_on: on)
      assert_equal PICKS.first(8), cards
      assert_equal "pdp_below_atc", attr("placement")
      refute_includes @html, "vx-side"
    end
    render("home_below_hero", title: "Trending now", trending: %w[b1], test_on: true)
    assert_equal %w[b1], cards
  end

  def test_an_unpublished_theme_can_show_the_test_before_it_starts
    flag = { "on" => false, "preview_theme_id" => 140 }
    render("pdp_below_atc", product: product("me", recs: PICKS, google: G, own: O), test_on: flag, theme_id: 140)
    assert_equal %w[google own], sides.keys
  end

  def test_split_cart_only_when_an_item_that_feeds_the_rail_has_both_lists
    plain = (1..3).map { |i| line(product("n#{i}", recs: %w[r1 r2])) }
    paired = line(product("a", recs: PICKS, google: %w[g1], own: %w[o1]))
    render("cart_drawer_below_items", cart: cart(*plain, paired), test_on: true)
    refute_includes @html, "vx-side"
    render("cart_drawer_below_items", cart: cart(line(product("gift", own: %w[o9], google: %w[g9]), price: 0), *plain.first(2), paired), test_on: true)
    assert_equal %w[google own], sides.keys
  end

  def test_split_cart_takes_turns_per_side
    a = product("a", recs: PICKS, google: %w[g1 x g3], own: %w[o1 b o3])
    b = product("b", recs: PICKS, google: %w[g4 x], own: %w[o4 x])
    render("cart_drawer_below_items", cart: cart(line(a), line(b)), test_on: true, lookups: false)
    assert_equal({ "google" => %w[g1 g4 x g3], "own" => %w[o1 o4 x o3] }, sides)
  end

  def test_split_cart_item_without_a_pair_gives_both_sides_the_same_picks
    a = product("a", google: %w[g1], own: %w[o1])
    render("cart_above_checkout", cart: cart(line(a), line(product("new", recs: %w[n1]))), test_on: true)
    assert_equal({ "google" => %w[g1 n1], "own" => %w[o1 n1] }, sides)
  end

  def sold_out_page(swaps, available: false, **opts)
    page = product("me", recs: PICKS, available: available)
    page["metafields"]["vertex"]["swaps"] = { "value" => ProductList.new(swaps) } if swaps
    render("pdp_sold_out", title: "In stock now", product: page, lookups: false, **opts)
  end

  def test_sold_out_page_shows_in_stock_stand_ins_without_lookups
    sold_out_page([product("s1"), product("s2", available: false), product("s3"), product("s4")], excluded: ["s4"])
    assert_equal %w[s1 s3], cards
    assert_equal "In stock now", heading
    assert_equal ["pdp-swaps", "metafield_swaps"], [attr("widget-id"), attr("source")]
  end

  def test_no_stand_in_row_when_in_stock_or_without_a_list
    sold_out_page([product("s1")], available: true, trending: %w[t1 t2])
    assert_equal "", @html.strip
    sold_out_page(nil, trending: %w[t1 t2])
    assert_equal "", @html.strip
    sold_out_page([product("s1", available: false)], trending: %w[t1 t2])
    assert_equal "", @html.strip
  end

  def test_stand_in_row_is_not_split_by_the_test
    sold_out_page([product("s1")], test_on: true)
    assert_equal 1, @html.scan("<section").size
    refute_includes @html, "data-vx-side"
  end
end
