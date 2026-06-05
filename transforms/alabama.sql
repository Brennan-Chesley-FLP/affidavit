-- transforms/alabama.sql — Alabama appellate courts (alacrimapp, ala, alactapp).
--
-- Assumes the Makefile has attached the kent SQLite db as `kent` and that
-- schema.sql has created the empty CCC tables.
--
-- One result_type: AlaDocket. Each is an appeal INTO an appellate court
-- (court_id) FROM an originating trial court (originating_court) — which gives
-- real CaseTransfer rows (trial court → appellate court). Rich nested
-- parties[] (with attorneys[]) and entries[] (filings, typed by document_type).
-- docket.id reuses kent.results.id so children can key off it.

-- Normalize appellate origin-court NAMES to their court_ids so they unify with
-- the destination court_ids — this lets the Sankey form a real hierarchy
-- (trial court → intermediate appellate → supreme). Trial-court names pass through.
CREATE OR REPLACE MACRO norm_alabama_court(x) AS CASE x
    WHEN 'Alabama Court of Civil Appeals'    THEN 'alactapp'
    WHEN 'Alabama Court of Criminal Appeals' THEN 'alacrimapp'
    WHEN 'Alabama Supreme Court'             THEN 'ala'
    ELSE x END;

-- ── Docket ────────────────────────────────────────────────────────────────────
INSERT INTO docket (id, court_id, docket_number, docket_number_segment, case_name, case_name_short,
                    date_filed, date_argued, date_terminated, source, source_key)
SELECT r.id,
       json_extract_string(data_json, '$.court_id'),
       json_extract_string(data_json, '$.case_number'),
       -- 'CR-020591' -> 'CR'; bare-numeric case numbers -> '' (one series)
       regexp_replace(json_extract_string(data_json, '$.case_number'), '-?[0-9]+$', ''),
       json_extract_string(data_json, '$.case_name'),
       NULL,
       try_cast(json_extract_string(data_json, '$.date_filed') AS DATE),
       NULL,
       NULL,
       'alabama-appellate',
       json_extract_string(data_json, '$.case_instance_uuid')
FROM kent.results r
WHERE result_type = 'AlaDocket';

-- ── OriginatingCourtInformation (1:1) ─────────────────────────────────────────
-- The originating court is a free-text trial-court NAME, stored in court_id.
INSERT INTO originating_court_info (docket_id, court_id, docket_number, date_filed, date_judgment, assigned_to)
SELECT r.id,
       norm_alabama_court(nullif(json_extract_string(data_json, '$.originating_court'), '')),
       nullif(json_extract_string(data_json, '$.originating_court_number'), ''),
       NULL, NULL, NULL
FROM kent.results r
WHERE result_type = 'AlaDocket'
  AND coalesce(json_extract_string(data_json, '$.originating_court'), '') <> '';

-- ── Entries → DocketEntry + Document + OpinionCluster ─────────────────────────
-- Flatten entries[] once into a staging table (eid = stable unique id reused
-- for the 1:1 document). No real files (no document_url), so file_type (suffix)
-- is null; the filing category goes to doc_category (the "brief types" chart).
CREATE TEMP TABLE stage_entry AS
SELECT row_number() OVER () AS eid,
       r.id AS docket_id,
       try_cast(json_extract_string(e, '$.date_filed') AS DATE) AS date_filed,
       json_extract_string(e, '$.document_type')    AS doc_type,
       json_extract_string(e, '$.document_subtype')  AS doc_subtype,
       json_extract_string(e, '$.description')        AS description,
       json_extract_string(e, '$.document_url')       AS url
FROM kent.results r,
     UNNEST(CAST(coalesce(json_extract(r.data_json, '$.entries'), '[]') AS JSON[])) AS t(e)
WHERE r.result_type = 'AlaDocket';

INSERT INTO docket_entry (id, docket_id, entry_number, date_filed, description)
SELECT eid, docket_id,
       row_number() OVER (PARTITION BY docket_id ORDER BY eid) AS entry_number,
       date_filed, description
FROM stage_entry;

-- file_type is the file SUFFIX, parsed from the document URL. Alabama's scrape
-- carries no document URLs (or oral-argument audio), so this is null here and
-- the "file types" chart shows its empty state. The filing category
-- (document_type, e.g. Brief/Record/Decision) is kept in `description`.
INSERT INTO document (id, docket_entry_id, docket_id, document_number,
                      description, file_type, doc_category, is_available, file_path)
SELECT eid, eid, docket_id, NULL,
       nullif(trim(coalesce(doc_type, '') || coalesce(' — ' || doc_subtype, '')), ''),
       lower(regexp_extract(url, '\.([A-Za-z0-9]+)$', 1)),
       doc_type,                                 -- filing category → "brief types" chart
       (url IS NOT NULL), url
FROM stage_entry;

-- Opinions: appellate "Decision" filings, one cluster each (date = filing date).
INSERT INTO opinion_cluster (id, docket_id, date_filed, citation, case_name, precedential_status)
SELECT row_number() OVER (), docket_id, date_filed, NULL, NULL, NULL
FROM stage_entry
WHERE doc_type = 'Decision';

-- ── Parties → Party + Attorney + Role ─────────────────────────────────────────
CREATE TEMP TABLE stage_party AS
SELECT row_number() OVER () AS pid,
       r.id AS docket_id,
       json_extract_string(p, '$.name') AS party_name,
       json_extract_string(p, '$.role') AS party_role,
       p AS pjson
FROM kent.results r,
     UNNEST(CAST(coalesce(json_extract(r.data_json, '$.parties'), '[]') AS JSON[])) AS t(p)
WHERE r.result_type = 'AlaDocket';

INSERT INTO party (id, docket_id, name, party_type)
SELECT pid, docket_id, party_name, party_role FROM stage_party;

-- One row per (party, attorney) appearance.
CREATE TEMP TABLE stage_atty AS
SELECT sp.pid, sp.docket_id, sp.party_role,
       json_extract_string(a, '$.name') AS attorney_name
FROM stage_party sp,
     UNNEST(CAST(coalesce(json_extract(sp.pjson, '$.attorneys'), '[]') AS JSON[])) AS t(a);

CREATE TEMP TABLE stage_attorney AS
SELECT row_number() OVER (ORDER BY attorney_name) AS aid, attorney_name
FROM (SELECT DISTINCT attorney_name FROM stage_atty WHERE attorney_name IS NOT NULL);

INSERT INTO attorney (id, name, firm)
SELECT aid, attorney_name, NULL FROM stage_attorney;

INSERT INTO role (id, docket_id, party_id, attorney_id, role)
SELECT row_number() OVER (), sa.docket_id, sa.pid, att.aid, sa.party_role
FROM stage_atty sa
LEFT JOIN stage_attorney att ON att.attorney_name IS NOT DISTINCT FROM sa.attorney_name;

-- ── CaseTransfer — the appeal: originating trial court → appellate court ──────
-- origin docket isn't in our data (trial courts aren't scraped), so
-- origin_docket_id stays null; destination_docket_id is this docket.
INSERT INTO case_transfer (id, origin_court, origin_docket_number, origin_docket_id,
                           destination_court, destination_docket_number, destination_docket_id,
                           transfer_date, transfer_type)
SELECT r.id,
       -- A certiorari case's immediate origin is the lower APPELLATE court, named
       -- explicitly in the case_name ("...CERTIORARI TO THE COURT OF CRIMINAL/CIVIL
       -- APPEALS..."). originating_court holds the ultimate trial court, so prefer
       -- the case_name signal here; the trial->intermediate leg is recorded by the
       -- intermediate court's own docket.
       CASE
         WHEN lower(json_extract_string(data_json, '$.case_name')) LIKE '%certiorari to the court of criminal appeals%' THEN 'alacrimapp'
         WHEN lower(json_extract_string(data_json, '$.case_name')) LIKE '%certiorari to the court of civil appeals%'    THEN 'alactapp'
         ELSE norm_alabama_court(json_extract_string(data_json, '$.originating_court'))
       END,
       coalesce(nullif(json_extract_string(data_json, '$.originating_court_number'), ''), '(unknown)'),
       NULL,
       json_extract_string(data_json, '$.court_id'),
       json_extract_string(data_json, '$.case_number'),
       r.id,
       try_cast(json_extract_string(data_json, '$.date_filed') AS DATE),
       'Appeal'
FROM kent.results r
WHERE result_type = 'AlaDocket'
  AND coalesce(json_extract_string(data_json, '$.originating_court'), '') <> '';

-- ── Dashboard overrides (Option A) ────────────────────────────────────────────
-- No document files in this scrape, so replace the file-types chart with a note.
-- The brief-types chart appears automatically because doc_category is populated.
INSERT INTO dashboard_config VALUES (
  '{"notes": {"fileTypes": "Alabama has no files — this scrape has docket entries but no document files."}}'
);
