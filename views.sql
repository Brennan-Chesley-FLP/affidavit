-- views.sql — dashboard-facing derived objects, built on top of the CCC tables.
--
-- Cross-grain linking strategy: docket-level filter columns (court_id, the
-- date columns, and the per-docket counts) are denormalized onto every grain's
-- view. A single Mosaic crossfilter Selection then resolves a docket-level
-- brush against whichever table a chart reads, so brushing dockets cascades
-- into the document / entry / opinion views.

-- Per-docket aggregates, computed once.
CREATE OR REPLACE TABLE docket_stats AS
SELECT d.id AS docket_id,
       count(DISTINCT de.id)                              AS num_entries,
       count(DISTINCT doc.id)                             AS num_documents,
       count(DISTINCT r.attorney_id)                      AS num_attorneys
FROM docket d
LEFT JOIN docket_entry de ON de.docket_id = d.id
LEFT JOIN document doc     ON doc.docket_id = d.id
LEFT JOIN role r           ON r.docket_id = d.id
GROUP BY d.id;

-- A compact bundle of docket columns reused as the denormalized "docket facet".
CREATE OR REPLACE VIEW docket_facet AS
SELECT d.id AS docket_id,
       d.court_id,
       d.docket_number,
       d.date_filed,
       d.date_argued,
       d.date_terminated,
       s.num_entries,
       s.num_documents,
       s.num_attorneys
FROM docket d
JOIN docket_stats s ON s.docket_id = d.id;

-- 1,2,4,7 — docket grain.
CREATE OR REPLACE VIEW dash_docket AS
SELECT * FROM docket_facet;

-- 6 — document grain, with docket facet denormalized on for cross-grain cascade.
CREATE OR REPLACE VIEW dash_document AS
SELECT doc.id AS document_id,
       doc.docket_entry_id,
       doc.file_type,
       doc.doc_category,
       f.*
FROM document doc
JOIN docket_facet f ON f.docket_id = doc.docket_id;

-- 5 — entry grain: files per entry, with docket facet on.
CREATE OR REPLACE VIEW dash_entry AS
SELECT de.id AS entry_id,
       coalesce(c.files_in_entry, 0) AS files_in_entry,
       f.*
FROM docket_entry de
JOIN docket_facet f ON f.docket_id = de.docket_id
LEFT JOIN (
    SELECT docket_entry_id, count(*) AS files_in_entry
    FROM document WHERE docket_entry_id IS NOT NULL
    GROUP BY docket_entry_id
) c ON c.docket_entry_id = de.id;

-- 3 — opinion grain: opinion date + docket facet.
CREATE OR REPLACE VIEW dash_opinion AS
SELECT oc.id AS opinion_id,
       oc.date_filed AS opinion_date,
       oc.precedential_status,
       f.*
FROM opinion_cluster oc
JOIN docket_facet f ON f.docket_id = oc.docket_id;

-- 8 — transfer matrix: origin court -> destination court counts.
CREATE OR REPLACE VIEW transfer_matrix AS
SELECT origin_court, destination_court, count(*) AS n
FROM case_transfer
GROUP BY origin_court, destination_court;

-- 9 — docket-number coverage: catch gaps in the monotonic id sequence.
-- A docket_number parses into (prefix, optional year, trailing seq); the seq
-- increases monotonically within each (prefix, year) group. We bin each group's
-- [min,max] seq range into <=60 buckets and report the fraction present per
-- bucket. A fully-missing bucket (a run of >= bucket-width consecutive missing
-- ids) shows as a pale cell — long stretches read as pale bands in a row, while
-- isolated sealed cases barely dent a bucket. No cells past a group's max seq,
-- so short sequences just have short rows (not false gaps).
CREATE OR REPLACE VIEW gap_heatmap AS
WITH pq AS (
    -- Group by the transform-computed segment; seq = trailing monotonic id.
    SELECT coalesce(docket_number_segment, '') AS grp,
           try_cast(regexp_extract(docket_number, '([0-9]+)$', 1) AS BIGINT) AS seq
    FROM docket
    WHERE docket_number IS NOT NULL
),
b AS (
    SELECT grp,
           min(seq) AS lo,
           greatest(1.0, (max(seq) - min(seq) + 1) / 60.0) AS w,
           least(60, (max(seq) - min(seq) + 1))::BIGINT AS nbuckets
    FROM pq WHERE seq IS NOT NULL
    GROUP BY grp
),
binned AS (
    SELECT pq.grp, floor((pq.seq - b.lo) / b.w)::INT AS bucket, count(*) AS present
    FROM pq JOIN b USING (grp) WHERE pq.seq IS NOT NULL
    GROUP BY 1, 2
),
grid AS (
    SELECT grp, w, unnest(generate_series(0, nbuckets - 1))::INT AS bucket FROM b
)
SELECT g.grp,
       g.bucket,
       coalesce(bn.present, 0) AS present,
       least(1.0, coalesce(bn.present, 0) / g.w) AS coverage
FROM grid g
LEFT JOIN binned bn ON bn.grp = g.grp AND bn.bucket = g.bucket;
