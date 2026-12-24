-- 50/50 test: our own picks against Google's (bd seo-platform-23yon)
--
-- Run against the seo-platform prod Postgres (read only, no table scans):
--   railway run --service Postgres bash -c 'psql "$DATABASE_PUBLIC_URL" \
--     -v start_date=2027-01-06 -v end_date=2027-02-03 -f scripts/picks-test-analysis.sql'
--
-- WHAT IS DECIDED, AND WHEN. Fixed before the test, so nobody has to argue later:
--   Main measure  share of visitors who used a rail: clicked a pick or added it
--                 straight from its card. Block 2.
--   Length        28 full days, starting 2 days after the test is switched on
--                 (Shopify keeps serving old copies of pages for about 2 days).
--                 Read block 2 once, at the end. Looking earlier and stopping on
--                 a good day finds winners that aren't there.
--   Own picks win     if they are ahead at 95%. Switch PICKS_SOURCE to inhouse.
--   Google's win      if they are ahead at 95%. Turn the test off, keep Google's.
--   No clear winner   switch to our own anyway if add-to-carts and orders (block
--                 3) aren't worse at 95%: they learn from new orders, Google's
--                 lists are frozen.
--   Stop early    only for harm: after 14 days, if add-to-carts on one side are
--                 lower with |z| above 3 (block 3).
--
-- WHAT IT CAN SHOW. From the 28 days to Dec 24 2026: ~800 product page visitors
-- a day, 488 of them clicked a rail (~2.4%). So 28 days find a difference of
-- about 25% in rail use, 14% in add-to-carts and 25% in orders (80% power).
-- Smaller differences stay unproven; that is not the same as no difference.
--
-- WHO COUNTS. Visitors reported by a vertex-picks-side event: they had a rail in
-- their page during the test and carry the same id as the Custom Pixel, so their
-- add-to-carts and orders can be found. People with ad blockers are missing on
-- both sides alike. What they did before being reported is not counted.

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
       coalesce(bool_or(e.event_type = 'vertex-rec-click'), false) AS clicked,
       coalesce(bool_or(e.event_type = 'vertex-rec-add'), false) AS rail_add,
       coalesce(bool_or(e.event_type = 'add-to-cart'), false) AS cart_add,
       coalesce(bool_or(e.event_type = 'purchase-complete'), false) AS bought,
       coalesce(sum(e.revenue) FILTER (WHERE e.event_type = 'purchase-complete'), 0) AS revenue,
       coalesce(bool_or(e.placement LIKE '%:%' AND split_part(e.placement, ':', 2) <> v.side), false) AS crossed
FROM visitors v
LEFT JOIN vertex_events e
  ON e.business_id = (SELECT id FROM businesses WHERE slug = :'slug')
 AND e.visitor_id = v.visitor_id
 -- The side can be reported a moment after the click that prompted it.
 AND e.occurred_at >= v.since - interval '5 seconds'
 AND e.occurred_at < :'end_date'::timestamp AT TIME ZONE 'Asia/Manila'
 AND e.event_type IN ('vertex-rec-click', 'vertex-rec-add', 'add-to-cart', 'purchase-complete')
WHERE v.sides = 1
GROUP BY v.visitor_id, v.side;

\echo
\echo '1. Is the test sound? Believe the rest only if every line says ok.'
WITH n AS (
  SELECT count(*) FILTER (WHERE side = 'google') AS g, count(*) FILTER (WHERE side = 'own') AS o,
         count(*) FILTER (WHERE crossed) AS crossed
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
       CASE WHEN crossed > 0.01 * (g + o) THEN 'BROKEN: wrong rail shown' ELSE 'ok' END FROM n;

CREATE TEMP VIEW sides AS
SELECT side, count(*)::numeric AS n, m.measure, m.sort,
       count(*) FILTER (WHERE m.hit)::numeric AS x
FROM did, LATERAL (VALUES
  (1, 'used a rail (main measure)', clicked OR rail_add), (2, '  clicked a pick', clicked),
  (3, '  added from a card', rail_add), (4, 'added anything to cart', cart_add), (5, 'ordered', bought)
) AS m(sort, measure, hit)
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
            WHEN abs(po - pg) <= 1.96 * se OR se = 0 THEN 'no clear winner'
            WHEN po > pg THEN 'OWN PICKS WIN' ELSE 'GOOGLE''S PICKS WIN' END AS verdict
FROM compared WHERE sort <= 3 ORDER BY sort;

\echo
\echo '3. Safety: did either side sell less?'
SELECT measure, g_x || ' of ' || g_n AS google, o_x || ' of ' || o_n AS own,
       round(100 * pg, 2) AS google_pct, round(100 * po, 2) AS own_pct,
       round(100 * (po - pg) / nullif(pg, 0), 1) AS own_vs_google_pct,
       round((po - pg) / nullif(se, 0), 2) AS z,
       CASE WHEN abs(po - pg) <= 1.96 * se OR se = 0 THEN 'no clear difference'
            WHEN po > pg THEN 'own picks better' ELSE 'own picks worse' END AS verdict
FROM compared WHERE sort > 3 ORDER BY sort;

\echo
\echo '4. Money per visitor (for information: a few large orders move it)'
SELECT side, count(*) AS visitors, round(sum(revenue)::numeric) AS revenue_php,
       round(avg(revenue)::numeric, 1) AS per_visitor,
       round((1.96 * stddev_samp(revenue) / sqrt(count(*)))::numeric, 1) AS plus_minus
FROM did GROUP BY side ORDER BY side;
