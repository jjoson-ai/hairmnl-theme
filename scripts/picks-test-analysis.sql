-- 50/50 test: our own picks against Google's (bd seo-platform-23yon)
--
-- Run against the seo-platform prod Postgres (read only, no table scans):
--   railway run --service Postgres bash -c 'psql "$DATABASE_PUBLIC_URL" \
--     -v start_date=2026-12-27 -v end_date=2027-01-24 -f scripts/picks-test-analysis.sql'
-- (the dates of the test switched on on Dec 25 2026: counted days Dec 27 to Jan 23)
--
-- WHAT IS DECIDED, AND WHEN. Fixed before the test, so nobody has to argue later:
--   Main measure  share of visitors who used one of the tested rails: clicked a
--                 pick or added it straight from its card. Block 2.
--   Length        28 full days, starting 2 days after the test is switched on
--                 (Shopify keeps serving old copies of pages for about 2 days).
--                 Read block 2 once, at the end. If it says "no clear winner",
--                 the test may run 28 more days and be read one last time.
--                 Looking more often and stopping on a good day finds winners
--                 that aren't there.
--   The bar       |z| of 2.18 or more. That is 95% certainty when a test is
--                 read twice (Pocock); 1.96 would only do for a single read.
--   Own picks win     switch PICKS_SOURCE to inhouse, PICKS_TEST to off.
--   Google's win      set PICKS_TEST to off, keep Google's lists.
--   No clear winner   after the last read: switch to our own anyway if
--                 add-to-carts and orders (block 3) aren't clearly worse. They
--                 relearn from new orders every night; Google's are frozen.
--   Stop early    only for harm: from day 14, if one side's add-to-carts are
--                 lower with |z| above 3 (block 3).
--
-- WHAT IT CAN SHOW. From the 28 days to Dec 24 2026: ~800 product page visitors
-- a day, 488 of them clicked a rail in 28 days (~2%). So 28 days can show a
-- difference of about 28% in rail use, 14% in add-to-carts and 27% in orders
-- (80% of the time); 56 days about 20%, 10% and 19%. Smaller differences stay
-- unproven, which is not the same as no difference.
--
-- WHO COUNTS. Visitors reported by a vertex-picks-side event: they had a rail in
-- their page during the test and carry the same id as the Custom Pixel, so their
-- add-to-carts and orders can be found. People with ad blockers are missing on
-- both sides alike. What they did before being reported is not counted.
-- A browser reports its side once. So a visitor first reported in the two days
-- before start_date is not in the test at all, on either side alike. Taking them
-- in was weighed on Dec 25 2026 and left: most never come back, so they would add
-- about 8% more visitors with little to count, and gain nothing.
--
-- About half of these visitors never show up in the Custom Pixel (first look, Dec 25:
-- 46 of 89). It leaves out bots, and blockers stop it; the theme counts them. They
-- can't show an add-to-cart or an order, so blocks 3 and 4 count only visitors the
-- pixel saw too. Clicks and adds in the rails come from the theme, so block 2 keeps
-- everyone. Written on Dec 25 2026, before the first counted day.
--
-- SETS. Since Dec 25 2026 our own picks never hold a set, duo or ritual (the team's
-- cross-selling rule). Google's lists still do: a set is among the cards on about
-- 6 of 10 product pages. So the two sides differ in two ways, the engine and the
-- sets. That was left so on purpose: Google's side is the row as shoppers had it.
-- It does not change how block 2 is read. If Google's side wins, block 6 says how
-- much of its rail use went to sets, which tells "sets draw clicks" apart from
-- "Google picks better". For information only. Written before the first counted day.

\if :{?start_date}
\else
  \echo 'Give -v start_date=YYYY-MM-DD (2 days after the test was switched on)'
  \quit
\endif
\if :{?end_date}
\else
  SELECT current_date AS end_date \gset
\endif
\if :{?slug}
\else
  \set slug hairmnl
\endif
\set bar 2.18
\echo '50/50 test of the picks, Manila days from' :start_date 'up to, not including,' :end_date

SET statement_timeout = '60s';

CREATE TEMP TABLE visitors AS
SELECT visitor_id, min(occurred_at) AS since,
       (array_agg(placement ORDER BY occurred_at))[1] AS side,
       count(DISTINCT placement) AS sides
FROM vertex_events
WHERE business_id = (SELECT id FROM businesses WHERE slug = :'slug')
  AND event_type = 'vertex-picks-side' AND placement IN ('google', 'own')
  AND occurred_at >= :'start_date'::timestamp AT TIME ZONE 'Asia/Manila'
  AND occurred_at < :'end_date'::timestamp AT TIME ZONE 'Asia/Manila'
GROUP BY visitor_id;

CREATE TEMP TABLE did AS
SELECT v.visitor_id, v.side,
       -- Only the tested rails: ones whose placement carries this visitor's side.
       coalesce(bool_or(e.event_type = 'vertex-rec-click' AND e.placement LIKE '%:' || v.side), false) AS clicked,
       coalesce(bool_or(e.event_type = 'vertex-rec-add' AND e.placement LIKE '%:' || v.side), false) AS rail_add,
       coalesce(bool_or(e.event_type NOT LIKE 'vertex-%'), false) AS seen,
       coalesce(bool_or(e.event_type = 'add-to-cart'), false) AS cart_add,
       coalesce(bool_or(e.event_type = 'purchase-complete'), false) AS bought,
       coalesce(sum(e.revenue) FILTER (WHERE e.event_type = 'purchase-complete'), 0) AS revenue,
       coalesce(bool_or(e.placement LIKE '%:%' AND split_part(e.placement, ':', 2) <> v.side), false) AS crossed
FROM visitors v
LEFT JOIN vertex_events e
  ON e.business_id = (SELECT id FROM businesses WHERE slug = :'slug')
 AND e.visitor_id = v.visitor_id
 -- The side can be reported a moment after the click that prompted it, and up to
 -- 10 seconds after the page view.
 AND e.occurred_at >= v.since - CASE WHEN e.event_type IN ('home-page-view', 'detail-page-view', 'shopping-cart-page-view', 'search')
                                     THEN interval '1 minute' ELSE interval '5 seconds' END
 AND e.occurred_at < :'end_date'::timestamp AT TIME ZONE 'Asia/Manila'
 AND e.event_type IN ('vertex-rec-click', 'vertex-rec-add', 'add-to-cart', 'purchase-complete',
                      'home-page-view', 'detail-page-view', 'shopping-cart-page-view', 'search')
WHERE v.sides = 1
GROUP BY v.visitor_id, v.side;

\echo
\echo '1. Is the test sound? Believe the rest only if every line says ok.'
WITH n AS (
  SELECT count(*) FILTER (WHERE side = 'google') AS g, count(*) FILTER (WHERE side = 'own') AS o,
         count(*) FILTER (WHERE crossed) AS crossed,
         count(*) FILTER (WHERE side = 'google' AND seen)::numeric AS g_seen,
         count(*) FILTER (WHERE side = 'own' AND seen)::numeric AS o_seen
  FROM did
), s AS (SELECT count(*) AS everyone, count(*) FILTER (WHERE sides > 1) AS two_sided FROM visitors)
SELECT 'visitors per side (google / own)' AS check, g || ' / ' || o AS value,
       CASE WHEN g + o = 0 THEN 'NO DATA'
            WHEN abs(g - o) / sqrt(g + o) > 3.3 THEN 'BROKEN: not a fair split' ELSE 'ok' END AS verdict
FROM n
UNION ALL
SELECT 'seen on both sides, left out', round(100.0 * two_sided / nullif(everyone, 0), 1) || '%',
       CASE WHEN two_sided > 0.05 * everyone THEN 'BROKEN: visitors change sides' ELSE 'ok' END FROM s
UNION ALL
SELECT 'used a rail of the other side', crossed::text,
       CASE WHEN crossed > 0.01 * (g + o) THEN 'BROKEN: wrong rail shown' ELSE 'ok' END FROM n
UNION ALL
SELECT 'also seen by the pixel (google / own)',
       round(100 * g_seen / nullif(g, 0)) || '% / ' || round(100 * o_seen / nullif(o, 0)) || '%',
       CASE WHEN g_seen + o_seen = 0 THEN 'NO DATA: blocks 3 and 4 are empty'
            WHEN abs(g_seen / g - o_seen / o) > 3.3 * sqrt((g_seen + o_seen) / (g + o)
                 * (1 - (g_seen + o_seen) / (g + o)) * (1.0 / g + 1.0 / o))
            THEN 'BROKEN: blocks 3 and 4 compare different groups' ELSE 'ok' END
FROM n WHERE g > 0 AND o > 0;

CREATE TEMP VIEW sides AS
SELECT side, count(*)::numeric AS n, m.measure, m.sort,
       count(*) FILTER (WHERE m.hit)::numeric AS x
FROM did, LATERAL (VALUES
  (1, 'used a rail (main measure)', clicked OR rail_add), (2, '  clicked a pick', clicked),
  (3, '  added from a card', rail_add), (4, 'added anything to cart', cart_add), (5, 'ordered', bought)
) AS m(sort, measure, hit)
WHERE m.sort <= 3 OR seen
GROUP BY side, m.sort, m.measure;

CREATE TEMP VIEW compared AS
SELECT g.sort, g.measure, g.n AS g_n, o.n AS o_n, g.x AS g_x, o.x AS o_x,
       g.x / g.n AS pg, o.x / o.n AS po,
       sqrt((g.x + o.x) / (g.n + o.n) * (1 - (g.x + o.x) / (g.n + o.n)) * (1 / g.n + 1 / o.n)) AS se
FROM sides g JOIN sides o USING (sort) WHERE g.side = 'google' AND o.side = 'own';

\echo
\echo '2. Main measure'
SELECT measure, g_x || ' of ' || g_n AS google, o_x || ' of ' || o_n AS own,
       round(100 * pg, 2) AS google_pct, round(100 * po, 2) AS own_pct,
       round(100 * (po - pg) / nullif(pg, 0), 1) AS own_vs_google_pct,
       round((po - pg) / nullif(se, 0), 2) AS z,
       CASE WHEN sort > 1 THEN ''
            WHEN abs(po - pg) < :bar * se OR se = 0 THEN 'no clear winner'
            WHEN po > pg THEN 'OWN PICKS WIN' ELSE 'GOOGLE''S PICKS WIN' END AS verdict
FROM compared WHERE sort <= 3 ORDER BY sort;

\echo
\echo '3. Safety: did either side sell less? (visitors the pixel saw)'
SELECT measure, g_x || ' of ' || g_n AS google, o_x || ' of ' || o_n AS own,
       round(100 * pg, 2) AS google_pct, round(100 * po, 2) AS own_pct,
       round(100 * (po - pg) / nullif(pg, 0), 1) AS own_vs_google_pct,
       round((po - pg) / nullif(se, 0), 2) AS z,
       CASE WHEN abs(po - pg) < :bar * se OR se = 0 THEN 'no clear difference'
            WHEN po > pg THEN 'own picks better' ELSE 'own picks worse' END AS verdict
FROM compared WHERE sort > 3 ORDER BY sort;

\echo
\echo '4. Money per visitor the pixel saw (for information: a few large orders move it)'
SELECT side, count(*) AS visitors, round(sum(revenue)::numeric) AS revenue_php,
       round(avg(revenue)::numeric, 1) AS per_visitor,
       round((1.96 * stddev_samp(revenue) / sqrt(count(*)))::numeric, 1) AS plus_minus
FROM did WHERE seen GROUP BY side ORDER BY side;

\echo
\echo '5. By rail (for information; cards shown are counted by UTC day)'
WITH shown AS (
  SELECT split_part(placement, ':', 1) AS rail, split_part(placement, ':', 2) AS side, sum(impressions) AS cards_shown
  FROM vertex_impression_daily
  WHERE business_id = (SELECT id FROM businesses WHERE slug = :'slug')
    AND placement LIKE '%:%' AND day >= :'start_date'::date AND day < :'end_date'::date
  GROUP BY 1, 2
), used AS (
  SELECT split_part(placement, ':', 1) AS rail, split_part(placement, ':', 2) AS side,
         count(*) FILTER (WHERE event_type = 'vertex-rec-click') AS clicks,
         count(*) FILTER (WHERE event_type = 'vertex-rec-add') AS adds
  FROM vertex_events
  WHERE business_id = (SELECT id FROM businesses WHERE slug = :'slug')
    AND event_type IN ('vertex-rec-click', 'vertex-rec-add') AND placement LIKE '%:%'
    AND occurred_at >= :'start_date'::timestamp AT TIME ZONE 'Asia/Manila'
    AND occurred_at < :'end_date'::timestamp AT TIME ZONE 'Asia/Manila'
  GROUP BY 1, 2
)
SELECT rail, side, coalesce(cards_shown, 0) AS cards_shown, coalesce(clicks, 0) AS clicks, coalesce(adds, 0) AS adds,
       round(100.0 * (coalesce(clicks, 0) + coalesce(adds, 0)) / nullif(cards_shown, 0), 3) AS used_per_100_cards
FROM shown FULL JOIN used USING (rail, side) ORDER BY rail, side;

\echo
\echo '6. What was clicked or added, by side (for information; top 40 products per side)'
\echo '   Product ids only. To see how much went to sets, classify them with'
\echo '   common/product_steps.py step_of() in hairmnl-vertex.'
WITH used AS (
  SELECT d.side, e.product_id,
         count(*) FILTER (WHERE e.event_type = 'vertex-rec-click') AS clicks,
         count(*) FILTER (WHERE e.event_type = 'vertex-rec-add') AS adds,
         count(DISTINCT e.visitor_id) AS visitors
  FROM did d
  JOIN vertex_events e
    ON e.business_id = (SELECT id FROM businesses WHERE slug = :'slug')
   AND e.visitor_id = d.visitor_id
   AND e.event_type IN ('vertex-rec-click', 'vertex-rec-add')
   AND e.placement LIKE '%:' || d.side
   AND e.occurred_at >= :'start_date'::timestamp AT TIME ZONE 'Asia/Manila'
   AND e.occurred_at < :'end_date'::timestamp AT TIME ZONE 'Asia/Manila'
  WHERE e.product_id IS NOT NULL
  GROUP BY d.side, e.product_id
), ranked AS (
  SELECT *, row_number() OVER (PARTITION BY side ORDER BY clicks + adds DESC, product_id) AS place,
         sum(clicks + adds) OVER (PARTITION BY side) AS side_total
  FROM used
)
SELECT side, place, product_id, clicks, adds, visitors,
       round(100.0 * (clicks + adds) / nullif(side_total, 0), 1) AS pct_of_side
FROM ranked WHERE place <= 40 ORDER BY side, place;

