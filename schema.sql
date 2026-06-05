-- affidavit — canonical CourtListener "common column class" (CCC) schema.
--
-- This DDL IS the input spec. A per-source transform (transforms/*.sql) reads
-- a scrape and INSERTs into these tables; the dashboard reads them back.
-- Field names/grains mirror cl/search/models.py (and people_db) so the data
-- maps cleanly into CourtListener later. Optional tables may be left empty.
--
-- Insert order matters: parents before children (FKs are enforced).

-- Docket — the root. (cl.search.models.Docket)
CREATE TABLE docket (
    id              BIGINT PRIMARY KEY,
    court_id        VARCHAR NOT NULL,         -- CL Court.id, e.g. 'ny'
    docket_number   VARCHAR,
    -- The non-monotonic grouping part of the docket number (classifier +
    -- year), with the trailing monotonic id removed — computed per-court by
    -- the transform, which knows the format. E.g. 'APL-2025-00045'->'APL-2025',
    -- 'CR-020591'->'CR', 'A123456'->'A'. Drives the docket-number gap heatmap.
    docket_number_segment VARCHAR,
    case_name       VARCHAR,
    case_name_short VARCHAR,
    date_filed      DATE,                     -- usual primary date; often null for state appellate
    date_argued     DATE,
    date_terminated DATE,
    source          VARCHAR,                  -- free-form provenance label
    source_key      VARCHAR,                  -- scraper-local natural key (e.g. temp_case_id) for joins
);

-- DocketEntry — a row on the docket. (cl.search.models.DocketEntry)
CREATE TABLE docket_entry (
    id           BIGINT PRIMARY KEY,
    docket_id    BIGINT NOT NULL REFERENCES docket (id),
    entry_number BIGINT,
    date_filed   DATE,
    description  VARCHAR,                      -- e.g. NYCoA filing_type
);

-- Document — RECAPDocument-shaped. (cl.search.models.RECAPDocument)
-- docket_entry_id may be null when the source can't link a file to an entry
-- (NYCoA case); docket_id is denormalized so documents always attach somewhere.
CREATE TABLE document (
    id              BIGINT PRIMARY KEY,
    docket_entry_id BIGINT REFERENCES docket_entry (id),
    docket_id       BIGINT NOT NULL REFERENCES docket (id),
    document_number VARCHAR,
    description     VARCHAR,
    file_type       VARCHAR,                   -- file SUFFIX (pdf, mp3, …); drives "file types"
    doc_category    VARCHAR,                   -- optional court-specific filing category
                                               -- (e.g. AL document_type: Brief/Record/Decision)
    is_available    BOOLEAN,
    file_path       VARCHAR,
);

-- OriginatingCourtInformation — optional, 1:1 with docket.
CREATE TABLE originating_court_info (
    docket_id      BIGINT PRIMARY KEY REFERENCES docket (id),
    court_id       VARCHAR,
    docket_number  VARCHAR,
    date_filed     DATE,
    date_judgment  DATE,
    assigned_to    VARCHAR,
);

-- TrialCourtData — optional, 1:1 with docket. (cl.search.models.TrialCourtData)
CREATE TABLE trial_court_data (
    docket_id     BIGINT PRIMARY KEY REFERENCES docket (id),
    court_id      VARCHAR,
    docket_number VARCHAR,
    date_filed    DATE,
);

-- OpinionCluster — optional. (cl.search.models.OpinionCluster)
-- For sources without opinion-level records, infer one row per citation.
CREATE TABLE opinion_cluster (
    id                  BIGINT PRIMARY KEY,
    docket_id           BIGINT REFERENCES docket (id),
    date_filed          DATE,
    citation            VARCHAR,
    case_name           VARCHAR,
    precedential_status VARCHAR,
);

-- Party. (cl.people_db.models.Party / PartyType)
CREATE TABLE party (
    id         BIGINT PRIMARY KEY,
    docket_id  BIGINT NOT NULL REFERENCES docket (id),
    name       VARCHAR,
    party_type VARCHAR,                        -- role string, e.g. 'Appellant'
);

-- Attorney. (cl.people_db.models.Attorney + AttorneyOrganization)
-- Firm folded in here for v1; a dedicated attorney_org_association table can
-- be added later if org-level metadata is needed.
CREATE TABLE attorney (
    id    BIGINT PRIMARY KEY,
    name  VARCHAR,
    firm  VARCHAR,
);

-- Role — attorney + party ↔ docket. (cl.people_db.models.Role)
-- Backs the "attorneys per docket" distribution.
CREATE TABLE role (
    id          BIGINT PRIMARY KEY,
    docket_id   BIGINT NOT NULL REFERENCES docket (id),
    party_id    BIGINT REFERENCES party (id),
    attorney_id BIGINT REFERENCES attorney (id),
    role        VARCHAR,
);

-- CaseTransfer — optional; links two courts/dockets. (cl.search.models.CaseTransfer)
-- x_court + x_docket_number always set; at least one docket FK must be set.
CREATE TABLE case_transfer (
    id                        BIGINT PRIMARY KEY,
    origin_court              VARCHAR NOT NULL,
    origin_docket_number      VARCHAR NOT NULL,
    origin_docket_id          BIGINT REFERENCES docket (id),
    destination_court         VARCHAR NOT NULL,
    destination_docket_number VARCHAR NOT NULL,
    destination_docket_id     BIGINT REFERENCES docket (id),
    transfer_date             DATE,
    transfer_type             VARCHAR,         -- Appeal | Workload | Merge | Jurisdiction
    CHECK (origin_docket_id IS NOT NULL OR destination_docket_id IS NOT NULL),
);

-- Per-run dashboard overrides (Option A): a single JSON blob the transform may
-- write to tune which charts show, their order, and empty-state notes. Left
-- empty here; the dashboard treats an absent/empty row as "{}" (all defaults).
-- Shape: { "hide":[key…], "enable":[key…], "order":[key…],
--          "notes": { key: "text" }, "titles": { key: "text" } }
CREATE TABLE dashboard_config (
    config VARCHAR,
);
