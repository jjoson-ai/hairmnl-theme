# encoding: UTF-8
# Renders snippets/hm-delivery-note.liquid against fake carts.
# Run: gem install liquid && ruby scripts/tests/delivery_note_test.rb
require "liquid"
SRC = File.read(File.expand_path("../../snippets/hm-delivery-note.liquid", __dir__), encoding: "UTF-8")
PAY = "Pay online with GCash, Maya, GrabPay, card or BillEase."
FEES = "Delivery, when not free: ₱60 in Metro Manila, ₱100 in Rizal, ₱195 to ₱205 elsewhere."
PAID = "#{FEES} Cash on delivery (₱180) is for Metro Manila only."
FREE = "#{FEES} Cash on delivery is for Metro Manila only."
def item(price, vendor: "Davines", sku: "X1") = { "sku" => sku, "vendor" => vendor, "final_price" => price }
def render(items)
  Liquid::Template.parse(SRC, error_mode: :strict).render!(
    { "settings" => { "free_shipping_limit" => "1800" },
      "cart" => { "item_count" => items.size, "total_price" => items.sum { |i| i["final_price"] }, "items" => items } },
    strict_filters: true
  ).gsub(/<[^>]+>/, " ").gsub(/\s+/, " ").strip
end
cases = {
  "plain cart" => [[item(100000)], "#{PAID} #{PAY}"],
  "Kerastase under the limit" => [[item(100000, vendor: "Kérastase")], "#{PAID} #{PAY}"],
  "Kerastase at the limit" => [[item(180000, vendor: "Kérastase")], "#{FREE} #{PAY}"],
  "free Kerastase item only" => [[item(0, vendor: "Kérastase"), item(200000)], "#{PAID} #{PAY}"],
  "bulky" => [[item(500000, sku: "BLK-7"), item(100000)], PAY],
  "salon package" => [[item(500000, sku: "HMS-1")], PAY],
  "tigips" => [[item(500000, sku: " tigips-1")], PAY],
  "only free items" => [[item(0)], PAY],
  "no sku" => [[item(100000, sku: nil)], "#{PAID} #{PAY}"],
}
bad = 0
cases.each do |name, (items, want)|
  got = render(items)
  next if got == want
  bad += 1
  puts "FAIL #{name}\n  got:  #{got}\n  want: #{want}"
end
puts "#{cases.size - bad} of #{cases.size} pass"
exit(bad.zero? ? 0 : 1)
