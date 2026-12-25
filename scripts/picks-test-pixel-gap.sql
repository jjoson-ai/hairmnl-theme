-- Why does the store's Custom Pixel see only part of the visitors the theme reports?
--
-- The theme reports every visitor who has a tested rail in the page (one
-- vertex-picks-side event per browser). The Custom Pixel reports page views,
-- add-to-carts and orders. On Dec 25 2026 about half of the theme's visitors had no
-- pixel event at all. Both carry the same visitor id (Shopify's), so this is not a
-- mismatch of ids. It is one of: bots (the pixel drops them by browser name, the
-- theme does not), content blockers that stop Shopify's pixel but not the theme, or
-- visitors who leave before the pixel loads.
--
-- This script tells them apart with counts only. It never splits by test side, so
-- it can be run at any time without looking at the test's result.
--
--   railway run --service Postgres bash -c 'psql "$DATABASE_PUBLIC_URL" \
--     -v since="2026-12-25 13:13" -v until="2026-12-29 10:00" -f scripts/picks-test-pixel-gap.sql'
--
-- since and until are Manila times. Read only, indexed lookups, 60 second limit.

\if :{?since}
\else
  \echo 'Give -v since="YYYY-MM-DD HH:MM" (Manila time)'
  \quit
\endif
\if :{?until}
\else
  SELECT to_char(now() AT TIME ZONE 'Asia/Manila', 'YYYY-MM-DD HH24:MI') AS until \gset
\endif
\if :{?slug}
\else
  \set slug hairmnl
\endif
SET statement_timeout = '60s';

CREATE TEMP TABLE reported AS
SELECT visitor_id, min(occurred_at) AS since
FROM vertex_events
WHERE business_id = (SELECT id FROM businesses WHERE slug = :'slug')
  AND event_type = 'vertex-picks-side'
  AND occurred_at >= :'since'::timestamp AT TIME ZONE 'Asia/Manila'
  AND occurred_at < :'until'::timestamp AT TIME ZONE 'Asia/Manila'
GROUP BY visitor_id;

CREATE TEMP TABLE acts AS
SELECT r.visitor_id, r.since,
       coalesce(bool_or(e.event_type NOT LIKE 'vertex-%'), false) AS seen,
       coalesce(bool_or(e.event_type IN ('vertex-rec-click', 'vertex-rec-add')), false) AS used_rail,
       count(*) FILTER (WHERE e.event_type NOT LIKE 'vertex-%') AS pixel_events
FROM reported r
LEFT JOIN vertex_events e
  ON e.business_id = (SELECT id FROM businesses WHERE slug = :'slug')
 AND e.visitor_id = r.visitor_id
 AND e.occurred_at >= r.since - interval '1 minute'
 AND e.occurred_at < :'until'::timestamp AT TIME ZONE 'Asia/Manila'
 AND e.event_type IN ('vertex-rec-click', 'vertex-rec-add', 'add-to-cart', 'purchase-complete', 'home-page-view',
                      'category-page-view', 'detail-page-view', 'shopping-cart-page-view', 'search')
GROUP BY r.visitor_id, r.since;

\echo
\echo '1. Visitors the theme reported, and how many the pixel saw too'
SELECT count(*) AS reported, count(*) FILTER (WHERE seen) AS pixel_saw,
       round(100.0 * count(*) FILTER (WHERE seen) / nullif(count(*), 0), 1) AS pixel_saw_pct
FROM acts;

\echo
\echo '2. Are the unseen ones people? Bots do not click picks.'
\echo '   If the unseen use the rails about as often as the seen, they are people with a'
\echo '   blocker. If they almost never do, they are mostly bots or left at once.'
SELECT CASE WHEN seen THEN 'pixel saw them' ELSE 'pixel did not' END AS visitors, count(*) AS n,
       count(*) FILTER (WHERE used_rail) AS used_a_rail,
       round(100.0 * count(*) FILTER (WHERE used_rail) / nullif(count(*), 0), 2) AS used_a_rail_pct
FROM acts GROUP BY seen ORDER BY seen DESC;

\echo
\echo '3. By hour of the day (Manila). People follow the day; bots are spread evenly.'
SELECT extract(hour FROM since AT TIME ZONE 'Asia/Manila')::int AS hour, count(*) AS reported,
       count(*) FILTER (WHERE seen) AS pixel_saw,
       count(*) FILTER (WHERE NOT seen) AS pixel_did_not
FROM acts GROUP BY 1 ORDER BY 1;

\echo
\echo '4. The other way round: product page visitors the pixel saw. Did the theme report them?'
\echo '   A low share means the theme misses people too (old copies of pages, no visitor id yet).'
WITH viewers AS (
  SELECT DISTINCT visitor_id
  FROM vertex_events
  WHERE business_id = (SELECT id FROM businesses WHERE slug = :'slug')
    AND event_type = 'detail-page-view'
    AND occurred_at >= :'since'::timestamp AT TIME ZONE 'Asia/Manila'
    AND occurred_at < :'until'::timestamp AT TIME ZONE 'Asia/Manila'
)
SELECT count(*) AS product_page_visitors_pixel_saw,
       count(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM vertex_events s
         WHERE s.business_id = (SELECT id FROM businesses WHERE slug = :'slug')
           AND s.visitor_id = v.visitor_id AND s.event_type = 'vertex-picks-side'
           AND s.occurred_at >= :'since'::timestamp AT TIME ZONE 'Asia/Manila' - interval '3 days')) AS theme_reported,
       round(100.0 * count(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM vertex_events s
         WHERE s.business_id = (SELECT id FROM businesses WHERE slug = :'slug')
           AND s.visitor_id = v.visitor_id AND s.event_type = 'vertex-picks-side'
           AND s.occurred_at >= :'since'::timestamp AT TIME ZONE 'Asia/Manila' - interval '3 days')) / nullif(count(*), 0), 1) AS theme_reported_pct
FROM viewers v;

\echo
\echo '5. How much the pixel saw of those it did see'
SELECT CASE WHEN pixel_events >= 10 THEN '10 or more' WHEN pixel_events >= 3 THEN '3 to 9'
            WHEN pixel_events = 2 THEN '2' ELSE '1' END AS pixel_events, count(*) AS visitors
FROM acts WHERE seen GROUP BY 1 ORDER BY min(pixel_events);
