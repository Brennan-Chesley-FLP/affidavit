-- transforms/nycoa.sql — New York Court of Appeals (CourtPass), via kent.
--
-- Assumes the Makefile has already attached the kent SQLite db as `kent`:
--   INSTALL sqlite; LOAD sqlite;
--   ATTACH '<run>.db' AS kent (TYPE sqlite, READ_ONLY);
-- and that schema.sql has created the empty CCC tables.
--
-- Source rows live in kent.results(result_type, data_json). Two types:
--   NYCourtPassDocket -> docket (+ docket_entry, party/attorney/role, opinion_cluster)
--   NYCourtPassFile   -> document  (linked to its docket by temp_case_id)
-- docket.id reuses kent.results.id so children can be keyed off it directly.

-- ── Docket ──────────────────────────────────────────────────────────────────
INSERT INTO docket (id, court_id, docket_number, docket_number_segment, case_name, case_name_short,
                    date_filed, date_argued, date_terminated, source, source_key)
SELECT r.id,
       json_extract_string(data_json, '$.court_id'),
       json_extract_string(data_json, '$.docket_number'),
       -- 'APL-2025-00045' -> 'APL-2025' (strip the trailing monotonic id)
       regexp_replace(json_extract_string(data_json, '$.docket_number'), '-?[0-9]+$', ''),
       json_extract_string(data_json, '$.case_name'),
       json_extract_string(data_json, '$.case_short_name'),
       NULL,                                                   -- NYCoA has no reliable filing date
       try_cast(json_extract_string(data_json, '$.argument_date') AS DATE),
       try_cast(json_extract_string(data_json, '$.decision_date') AS DATE),
       'nycoa-courtpass',
       json_extract_string(data_json, '$.temp_case_id')
FROM kent.results r
WHERE result_type = 'NYCourtPassDocket';

-- ── DocketEntry — union of the briefing-schedule array AND the files ─────────
-- (a) Briefing-schedule entries from docket_entries[] (filing_type + dates).
--     Negative ids so they can't collide with the file result ids used in (b).
--     No document attaches to these.
INSERT INTO docket_entry (id, docket_id, entry_number, date_filed, description)
SELECT -row_number() OVER (ORDER BY docket_id),
       docket_id,
       NULL,
       date_received,
       filing_type
FROM (
    SELECT r.id AS docket_id,
           try_cast(json_extract_string(e, '$.date_received') AS DATE) AS date_received,
           json_extract_string(e, '$.filing_type') AS filing_type
    FROM kent.results r,
         UNNEST(CAST(coalesce(json_extract(r.data_json, '$.docket_entries'), '[]') AS JSON[])) AS t(e)
    WHERE r.result_type = 'NYCourtPassDocket'
);

-- (b) One entry per NYCourtPassFile; entry.id reuses the file's results.id so
--     the document below links to it 1:1.
INSERT INTO docket_entry (id, docket_id, entry_number, date_filed, description)
SELECT f.id,
       d.id,
       try_cast(json_extract_string(f.data_json, '$.document_number') AS BIGINT),
       NULL,                                                   -- files carry no date
       json_extract_string(f.data_json, '$.file_name')
FROM kent.results f
JOIN docket d ON d.source_key = json_extract_string(f.data_json, '$.temp_case_id')
WHERE f.result_type = 'NYCourtPassFile';

-- ── Parties / Attorneys / Roles ───────────────────────────────────────────────
-- Flatten the attorneys[] array once; everything below derives from it.
CREATE TEMP TABLE stage_atty AS
SELECT r.id AS docket_id,
       json_extract_string(a, '$.party_name')    AS party_name,
       json_extract_string(a, '$.party_role')    AS party_role,
       json_extract_string(a, '$.attorney_name') AS attorney_name,
       json_extract_string(a, '$.firm')          AS firm
FROM kent.results r,
     UNNEST(CAST(coalesce(json_extract(r.data_json, '$.attorneys'), '[]') AS JSON[])) AS t(a)
WHERE r.result_type = 'NYCourtPassDocket';

CREATE TEMP TABLE stage_party AS
SELECT row_number() OVER (ORDER BY docket_id, party_name, party_role) AS id,
       docket_id, party_name, party_role
FROM (SELECT DISTINCT docket_id, party_name, party_role FROM stage_atty);

CREATE TEMP TABLE stage_attorney AS
SELECT row_number() OVER (ORDER BY attorney_name, firm) AS id, attorney_name, firm
FROM (SELECT DISTINCT attorney_name, firm FROM stage_atty WHERE attorney_name IS NOT NULL);

INSERT INTO party (id, docket_id, name, party_type)
SELECT id, docket_id, party_name, party_role FROM stage_party;

INSERT INTO attorney (id, name, firm)
SELECT id, attorney_name, firm FROM stage_attorney;

INSERT INTO role (id, docket_id, party_id, attorney_id, role)
SELECT row_number() OVER (ORDER BY sa.docket_id) AS id,
       sa.docket_id, p.id, att.id, sa.party_role
FROM stage_atty sa
LEFT JOIN stage_party p
       ON p.docket_id = sa.docket_id
      AND p.party_name IS NOT DISTINCT FROM sa.party_name
      AND p.party_role IS NOT DISTINCT FROM sa.party_role
LEFT JOIN stage_attorney att
       ON att.attorney_name IS NOT DISTINCT FROM sa.attorney_name
      AND att.firm IS NOT DISTINCT FROM sa.firm;

-- ── Documents (NYCourtPassFile) ───────────────────────────────────────────────
-- Linked to the docket via temp_case_id. NYCoA gives no file->entry link, so
-- docket_entry_id stays null (the "files per entry" chart is empty for NYCoA).
-- file_type derived from the stored file's extension (overwhelmingly pdf here).
-- Each document links 1:1 to its file-derived docket_entry (entry.id == f.id).
-- Files whose temp_case_id matches no docket are dropped (docket_id NOT NULL).
INSERT INTO document (id, docket_entry_id, docket_id, document_number,
                      description, file_type, is_available, file_path)
SELECT f.id,
       f.id,
       d.id,
       json_extract_string(f.data_json, '$.document_number'),
       json_extract_string(f.data_json, '$.file_name'),
       lower(regexp_extract(json_extract_string(f.data_json, '$.local_path'), '\.([A-Za-z0-9]+)$', 1)),
       try_cast(json_extract_string(f.data_json, '$.available') AS BOOLEAN),
       json_extract_string(f.data_json, '$.local_path')
FROM kent.results f
JOIN docket d ON d.source_key = json_extract_string(f.data_json, '$.temp_case_id')
WHERE f.result_type = 'NYCourtPassFile';

-- ── OpinionCluster ────────────────────────────────────────────────────────────
-- No opinion-level records in NYCoA; infer one cluster per distinct citation.
INSERT INTO opinion_cluster (id, docket_id, date_filed, citation, case_name, precedential_status)
SELECT row_number() OVER (ORDER BY citation) AS id,
       docket_id, date_filed, citation, case_name, NULL
FROM (
    SELECT DISTINCT ON (json_extract_string(data_json, '$.official_citation'))
           json_extract_string(data_json, '$.official_citation') AS citation,
           id AS docket_id,
           try_cast(json_extract_string(data_json, '$.decision_date') AS DATE) AS date_filed,
           json_extract_string(data_json, '$.case_short_name') AS case_name
    FROM kent.results
    WHERE result_type = 'NYCourtPassDocket'
      AND json_extract_string(data_json, '$.official_citation') IS NOT NULL
    ORDER BY citation, id
);

-- case_transfer: intentionally empty — NYCoA is single-court with no transfer signal.
