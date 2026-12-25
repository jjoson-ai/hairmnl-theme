# Renders the "Time to restock" home row (snippets/vertex-buy-it-again.liquid and
# its section) with a made-up customer and checks what they would see. No store access.
#
#   gem install liquid minitest && ruby scripts/tests/vertex_restock_test.rb
require "liquid"
require "minitest/autorun"

ROOT = File.expand_path("../..", __dir__)

class RestockSnippets
  def read_template_file(name)
    return "[{{ product.handle }}]" if name == "vertex-rec-card"
    File.read(File.join(ROOT, "snippets", "#{name}.liquid"), encoding: "UTF-8")
  end
end

# The theme engine reads {% schema %}; the Liquid gem doesn't know the tag.
class SchemaTag < Liquid::Raw
  def render_to_output_buffer(_context, output) = output
end

class VertexRestockTest < Minitest::Test
  DAY = 86_400

  def product(handle, **extra)
    { "id" => handle.sum, "handle" => handle, "title" => handle, "available" => true, "price" => 90_000, "vendor" => "Davines",
      "type" => "Damaged Hair", "tags" => [] }.merge(extra.transform_keys(&:to_s))
  end

  def order(days_ago, *items, cancelled: false)
    lines = items.map { |i| i.is_a?(Hash) && i.key?("product") ? i : { "product" => i.is_a?(String) ? product(i) : i } }
    { "created_at" => Time.now - days_ago * DAY - 3600, "cancelled" => cancelled, "line_items" => lines }
  end

  def env(orders, cart: nil, excluded: [], trending: %w[t1 t2 t3])
    vertex = { "excluded_handles" => { "value" => excluded },
               "homepage_trending" => { "value" => trending.map { |h| { "handle" => h } } } }
    all = Hash.new { |h, k| h[k] = product(k) }
    def all.key?(_) = true
    e = { "shop" => { "metafields" => { "vertex" => vertex } }, "cart" => cart, "all_products" => all,
          "theme" => { "id" => 141 } }
    e["customer"] = { "orders" => orders } if orders
    e
  end

  def render_source(source, environment)
    template = Liquid::Template.parse(source, error_mode: :strict)
    ctx = Liquid::Context.new([{}], {}, { file_system: RestockSnippets.new }, false, nil, [environment])
    @html = template.render!(ctx)
  end

  def row(orders, **opts)
    render_source("{% render 'vertex-buy-it-again' %}", env(orders, **opts))
  end

  def cards = @html.scan(/\[([^\]]+)\]/).flatten
  def heading = @html[/vrec-slot__title">([^<]*)/, 1]

  def test_earlier_purchases_newest_first
    row([order(40, "shampoo", "mask"), order(90, "oil"), order(200, "serum")])
    assert_equal %w[shampoo mask oil serum], cards
    assert_equal "Time to restock", heading
    assert_includes @html, 'data-vertex-placement="buy_it_again"'
    assert_includes @html, 'data-vertex-widget-id="buy-it-again"'
    assert_includes @html, 'data-vertex-handles="shampoo,mask,oil,serum"'
    assert_includes @html, %(data-vertex-products="#{%w[shampoo mask oil serum].map(&:sum).join(',')}")
  end

  def test_nothing_for_a_visitor_who_is_not_logged_in
    row(nil)
    assert_empty @html.strip
  end

  def test_a_product_bought_again_lately_is_left_out_even_if_an_older_order_has_it
    row([order(5, "shampoo"), order(60, "shampoo", "mask", "oil", "serum")])
    assert_equal %w[mask oil serum], cards
  end

  def test_a_recent_order_hides_the_product_whatever_order_the_orders_come_in
    row([order(60, "shampoo", "mask", "oil", "serum"), order(5, "shampoo")])
    assert_equal %w[mask oil serum], cards
  end

  def test_each_product_once_and_eight_at_most
    many = (1..12).map { |i| "p#{i}" }
    row([order(45, *many.first(6)), order(100, "p1", *many.last(6))])
    assert_equal many.first(8), cards
  end

  def test_things_nobody_restocks_or_that_cannot_be_shown_are_skipped
    row(
      [order(50, product("dryer", type: "Hair Tools"), product("brush", tags: ["hm tools"]),
             product("clip", type: "Hair Accessories"), { "product" => product("card", type: "Gift Card"), "gift_card" => true },
             product("gift", price: 0), product("» promo copy"), product("gone", available: false),
             product("salon", tags: ["hm salon professional"]), product("backbar", vendor: "Backbar Davines"),
             product("hidden"), product("incart"), { "product" => nil }, "a", "b", "c"),
       order(70, "void1", "void2", "void3", cancelled: true)],
      excluded: ["hidden"], cart: { "item_count" => 1, "items" => [{ "product" => product("incart") }] }
    )
    assert_equal %w[a b c], cards
  end

  def test_fewer_than_three_products_shows_no_row
    row([order(45, "a", "b"), order(3, "c", "d")])
    assert_empty @html.strip
  end

  def test_the_number_of_days_can_be_set
    render_source("{% render 'vertex-buy-it-again', min_days: 60, min_cards: 1 %}", env([order(45, "a"), order(61, "b")]))
    assert_equal %w[b], cards
  end

  # The home section: the restock row when there is one, else the usual row.
  SECTION = File.read(File.join(ROOT, "sections", "vertex-recommendations.liquid"), encoding: "UTF-8")

  def section(orders)
    Liquid::Template.register_tag("schema", SchemaTag)
    e = env(orders).merge("template" => "index", "section" => { "settings" => { "placement" => "home_below_hero", "title" => "Recommended for you" } })
    render_source(SECTION, e)
  end

  def test_home_section_shows_restock_for_a_customer_with_past_orders
    section([order(45, "a", "b", "c")])
    assert_equal %w[a b c], cards
    assert_equal "Time to restock", heading
    assert_equal 1, @html.scan("<section").size
  end

  def test_home_section_falls_back_to_the_usual_row
    [nil, [], [order(2, "a", "b", "c")]].each do |orders|
      section(orders)
      assert_equal %w[t1 t2 t3], cards, orders.inspect
      refute_equal "Time to restock", heading
    end
  end
end
