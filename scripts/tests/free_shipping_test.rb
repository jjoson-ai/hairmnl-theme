# Renders snippets/hm-free-shipping.liquid against fake carts. The wanted lines follow the
# shipping-rate Worker (seo-platform infra/shipping-rates-worker/src/engine.mjs).
# Run: gem install liquid && ruby scripts/tests/free_shipping_test.rb
require "liquid"
require "ostruct"
src = File.read(File.expand_path("../../snippets/hm-free-shipping.liquid", __dir__))
module Money
  def money_without_trailing_zeros(c) = "P" + (c.to_i / 100).to_s.reverse.scan(/\d{1,3}/).join(",").reverse
end
ENV_ = Liquid::Environment.build { |e| e.register_filter(Money) }
def item(price, qty: 1, vendor: "Davines", sku: "X1", tags: [], ship: true, final: nil)
  final ||= price
  { "sku" => sku, "vendor" => vendor, "requires_shipping" => ship, "final_price" => final,
    "final_line_price" => final * qty, "product" => { "tags" => tags } }
end
def render(src, items, on: true)
  total = items.sum { |i| i["final_line_price"] }
  Liquid::Template.parse(src, error_mode: :strict, environment: ENV_).render!(
    { "settings" => { "show_free_shipping_message" => on, "free_shipping_limit" => "1800" },
      "cart" => { "total_price" => total, "items" => items } }, strict_filters: true
  ).gsub(/<[^>]+>/, " ").gsub(/\s+/, " ").strip
end
cases = {
  "empty" => [[], ""],
  "under MM" => [[item(100000)], "Add P800 more for free prepaid shipping in Metro Manila. Outside Metro Manila it starts at P3,800."],
  "MM reached" => [[item(180000)], "Free prepaid shipping in Metro Manila. Add P2,000 more for free shipping elsewhere."],
  "nationwide" => [[item(190000, qty: 2)], "Free prepaid shipping anywhere in the Philippines."],
  "KR small" => [[item(50000, vendor: "Kérastase")], "Free prepaid shipping in Metro Manila. Add P1,300 more for free shipping outside it."],
  "KR 1800" => [[item(90000, vendor: "KERASTASE"), item(90000)], "Free prepaid shipping anywhere in the Philippines."],
  "KR free unit is not a purchase" => [[item(0, vendor: "Kérastase"), item(100000)], "Add P800 more for free prepaid shipping in Metro Manila. Outside Metro Manila it starts at P3,800."],
  "reward tag not counted" => [[item(100000, tags: ["hrewards"]), item(100000)], "Add P800 more for free prepaid shipping in Metro Manila. Outside Metro Manila it starts at P3,800."],
  "reward vendor not counted, not KR" => [[item(200000, vendor: "HairMNL Rewards"), item(100000)], "Add P800 more for free prepaid shipping in Metro Manila. Outside Metro Manila it starts at P3,800."],
  "reward sku on a KR item" => [[item(200000, vendor: "Kérastase", sku: "REWARD-1"), item(100000)], "Add P800 more for free prepaid shipping in Metro Manila. Outside Metro Manila it starts at P3,800."],
  "promo sku" => [[item(200000, sku: "promo-9"), item(190000)], "Free prepaid shipping in Metro Manila. Add P1,900 more for free shipping elsewhere."],
  "rewards only" => [[item(100000, tags: ["hrewards"])], ""],
  "gift card not counted" => [[item(500000, ship: false), item(100000)], "Add P800 more for free prepaid shipping in Metro Manila. Outside Metro Manila it starts at P3,800."],
  "bulky" => [[item(500000, sku: "BLK-77")], ""],
  "salon package" => [[item(500000, sku: "hms-1"), item(100000)], ""],
  "tigips" => [[item(500000, sku: " TIGIPS-1")], ""],
  "no sku" => [[item(500000, sku: nil)], "Free prepaid shipping anywhere in the Philippines."],
}
bad = 0
cases.each do |name, (items, want)|
  got = render(src, items)
  next if got == want
  bad += 1
  puts "FAIL #{name}\n  got:  #{got}\n  want: #{want}"
end
bad += 1 unless render(src, [item(100000)], on: false) == ""
puts "#{cases.size + 1 - bad} of #{cases.size + 1} pass"
exit(bad.zero? ? 0 : 1)
