# Renders sections/hm-gift-offers.liquid against fake admin entries made from our offer file, and
# checks that the cart code gets the same offers back.
# Run: gem install liquid && ruby scripts/tests/gift_offers_section_test.rb
require "liquid"
require "json"
Encoding.default_external = Encoding::UTF_8

ROOT = File.expand_path("../..", __dir__)
SRC = File.read(File.join(ROOT, "sections/hm-gift-offers.liquid"))
module Json
  def json(v) = JSON.generate(v)
end

# A list as Shopify gives it: `size` is right, but only the first 50 come out unless paginated.
class ShopifyList
  include Enumerable
  attr_writer :page
  def initialize(items) = (@items, @page = items, 50)
  def each(&) = @items.first(@page).each(&)
  def size = @items.size
  def to_liquid = self
end

class Paginate < Liquid::Block
  def initialize(tag, markup, options)
    super
    list, @by = markup.split(" by ")
    @list = parse_expression(list.strip)
  end

  def render_to_output_buffer(context, output)
    list = context.evaluate(@list)
    raise Liquid::ArgumentError, "Array is not paginateable." unless list.is_a?(ShopifyList)
    list.page = @by.to_i
    super
  end
end
ENV_ = Liquid::Environment.build { |e| e.register_filter(Json); e.register_tag("paginate", Paginate) }

OFFERS = JSON.parse(File.read(File.join(ROOT, "assets/hm-gift-offers.json")))["offers"]
ADMIN = JSON.parse(`node #{ROOT}/scripts/gifts/to-admin.js #{ROOT}/assets/hm-gift-offers.json`)
abort "converter failed" unless $?.success?

def number(gid) = gid.split("/").last.to_i

# Real and copy variants as Liquid shows them.
GIFTS = OFFERS.flat_map { |o| o["gifts"] }.uniq { |g| g["stockVariantId"] }
VARIANTS = {}
def variant(id) = VARIANTS[id] ||= { "id" => id, "price" => 100 }
GIFTS.each do |g|
  copy = { "id" => g["variantId"], "price" => 0, "product" => { "title" => "» #{g['title']} (100% off)" } }
  real = variant(g["stockVariantId"])
  real["product"] = { "handle" => g["stockHandle"] }
  real["metafields"] = { "hm_gifts" => { "free_copy" => { "value" => copy } } }
end

def drop(entry)
  values = entry["metaobject"]["fields"].to_h { |f| [f["key"], f["value"]] }
  fields = values.to_h do |key, value|
    value = case key
            when "variants", "variants_2", "variants_3", "gifts" then ShopifyList.new(JSON.parse(value).map { |g| variant(number(g)) })
            when "collections" then ShopifyList.new(JSON.parse(value).map { |g| { "id" => number(g) } })
            when "brands" then JSON.parse(value)
            when "spend_at_least", "spend_at_most", "items_at_least", "choose", "priority" then value.to_i
            when "one_of_each", "repeat", "stop_lower" then value == "true"
            else value
            end
    [key, { "value" => value }]
  end
  fields.merge("system" => { "handle" => entry["handle"]["handle"] })
end

def render(entries)
  html = Liquid::Template.parse(SRC, error_mode: :strict, environment: ENV_)
    .render({ "shop" => { "metaobjects" => { "gift_offer" => { "values" => ShopifyList.new(entries) } } } }, strict_filters: true)
  JSON.parse(html[%r{data-hm-gift-offers>(.*)</script>}m, 1])["offers"]
end

# The same offer, written the one way the section writes it.
def expected(o)
  c = o["when"][0]
  match = { "by" => c["match"]["by"], "values" => c["match"]["values"] }
  match["each"] = c["match"]["values"].map { |v| { "variantIds" => [v], "quantity" => 1 } } if c["match"]["each"]
  o.merge(
    "startsAt" => o["startsAt"]&.sub(/\.\d+Z$/, "Z"), "endsAt" => o["endsAt"]&.sub(/\.\d+Z$/, "Z"),
    "when" => [c.merge("match" => match)],
    "giftsListed" => o["gifts"].size,
    "gifts" => o["gifts"].map { |g| g.slice("variantId", "stockVariantId", "stockHandle", "quantity", "title") },
  )
end

$failed = 0
$total = 0
def check(name, got, want)
  $total += 1
  return if got == want
  $failed += 1
  puts "FAIL #{name}\n  got  #{got.inspect[0, 700]}\n  want #{want.inspect[0, 700]}"
end

got = render(ADMIN["entries"].map { |e| drop(e) }).to_h { |o| [o["id"], o] }
check "every offer comes through", got.keys.sort, OFFERS.map { |o| o["id"] }.sort
OFFERS.each do |o|
  want = expected(o)
  # Bundle groups may come in another order than the product list.
  have = got[o["id"]] || {}
  if want["when"][0]["match"]["each"] && have["when"]
    [want, have].each { |x| x["when"][0]["match"]["each"].sort_by! { |e| e["variantIds"] } }
  end
  check "offer #{o['id']}", have, want
end

# Entries filled in wrongly give nothing.
base = ADMIN["entries"].find { |e| e["metaobject"]["fields"].any? { |f| f["key"] == "brands" } }
def changed(base, set = {}, remove = [])
  fields = base["metaobject"]["fields"].reject { |f| remove.include?(f["key"]) || set.key?(f["key"]) }
  { "handle" => base["handle"], "metaobject" => { "fields" => fields + set.map { |k, v| { "key" => k, "value" => v } } } }
end
check "as it is", render([drop(base)]).size, 1
{
  "no product list" => changed(base, {}, ["brands"]),
  "two kinds of product list" => changed(base, { "collections" => '["gid://shopify/Collection/1"]' }),
  "spend and count" => changed(base, { "spend_at_least" => "500", "items_at_least" => "2" }),
  "no condition" => changed(base, {}, ["spend_at_least", "items_at_least"]),
  "one of each with brands" => changed(base, { "one_of_each" => "true" }),
  "no gifts" => changed(base, { "gifts" => "[]" }),
  "gift without a free copy" => changed(base, { "gifts" => '["gid://shopify/ProductVariant/5"]' }),
}.each { |name, entry| check name, render([drop(entry)]), [] }

paid = drop(base)
paid["gifts"] = { "value" => [{ "id" => 6, "product" => { "handle" => "x" },
  "metafields" => { "hm_gifts" => { "free_copy" => { "value" => { "id" => 7, "price" => 500 } } } } }] }
check "a copy that costs money", render([paid]), []

only_second = changed(base, { "variants_2" => '["gid://shopify/ProductVariant/9"]' }, ["brands"])
check "products only in the second field", render([drop(only_second)])[0]["when"][0]["match"]["values"], [9]
check "a time without a zone is UTC", render([drop(changed(base, { "ends_at" => "2027-01-05T15:59:00" }))])[0]["endsAt"], "2027-01-05T15:59:00Z"
check "no priority is 10", render([drop(changed(base, {}, ["priority"]))])[0]["priority"], 10
check "no entries", render([]), []

# A product that was unpublished since comes out as nothing.
gone = drop(only_second)
gone["variants_2"] = { "value" => ShopifyList.new([nil, { "id" => 9 }, {}]) }
check "a product that is gone", render([gone])[0]["when"][0]["match"]["values"], [9]
gone["one_of_each"] = { "value" => true }
gone.delete("spend_at_least")
gone.delete("items_at_least")
check "a bundle with a product that is gone", render([gone]), []
two = changed(base, { "gifts" => JSON.generate(["gid://shopify/ProductVariant/5", "gid://shopify/ProductVariant/#{GIFTS[0]["stockVariantId"]}"]) })
check "one of two gifts has no copy", render([drop(two)])[0].then { |o| [o["gifts"].size, o["giftsListed"]] }, [1, 2]
check "the longest list is longer than Shopify gives unasked",
  OFFERS.map { |o| o["when"][0]["match"]["values"].size }.max > 50, true

puts "#{$total - $failed} of #{$total} pass"
exit($failed.zero? ? 0 : 1)
