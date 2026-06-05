# affidavit — design

Infrastructure to turn a kent scrape run  into a local, interactive dashboard for
**evaluating a fresh scrape** before integrating it into CourtListener —
the questions from
[courtlistener#7422](https://github.com/freelawproject/courtlistener/issues/7422).

## Pipeline

```
kent run (SQLite: results.data_json)
        │
        │  transform SQL  (you write, per source)   ── ATTACH + json_extract + INSERT
        ▼
build/affidavit.duckdb   (CCC tables — see schema.sql)
        │
        │  Python duckdb-server  (Mosaic-recommended serving layer)
        ▼
Mosaic / vgplot dashboard  (Vite, localhost)
```

Three languages, each doing the one thing it's best at:

| Stage     | Tool                                    |
| --------- | --------------------------------------- |
| Build     | `duckdb` CLI driven by a **Makefile**   |
| Serve     | **Python `duckdb-server`** (`uvx`/`pipx`) |
| Dashboard | **Node**: Vite + Mosaic (`@uwdata/vgplot`) |

## 1. Input spec — the CCC schema (`schema.sql`)

The "spec" is **DuckDB DDL**, not a JSON/jsonl contract. The target tables
mirror CourtListener's *common column classes* (CCC) — the shared models
state scrapers hang data off of
([cl/search/models.py](../courtlistener/cl/search/models.py),
[issue #7404](https://github.com/freelawproject/courtlistener/issues/7404)):

- `docket` — root
- `docket_entry` (FK → docket)
- `document` — `RECAPDocument`-shaped (FK → docket_entry / docket)
- `originating_court_info` — optional, 1:1 docket
- `trial_court_data` — optional, 1:1 docket
- `case_transfer` — optional; origin/destination court + docket_number, ≥1 docket FK
- `opinion_cluster` — optional
- `party`, `role`, `attorney_org_association` — party/attorney ↔ docket (people_db)

The DDL's types/keys/constraints **are** the contract. Optional tables may
be empty; the dashboard degrades gracefully (e.g. an empty transfer matrix).

## 2. Transform — per-source SQL (`transforms/*.sql`)

Each source gets a hand-written SQL script that reads it and `INSERT`s into
the CCC tables. There is **no jsonl intermediary** — DuckDB `ATTACH`es the
kent SQLite DB directly and pulls fields out of `results.data_json` with
`json_extract`.

`transforms/nycoa.sql` is the worked example (New York Court of Appeals,
CourtPass). Mapping notes specific to this source:

- `NYCourtPassDocket` → `docket` (+ `party`/`role` from `attorneys[]`).
- `docket_entry` is the **union** of two sources: the `docket_entries[]`
  briefing schedule (filing_type + received dates, no document attached) and
  one entry per `NYCourtPassFile`.
- `NYCourtPassFile` → one `docket_entry` **and** one `document` (1:1), linked
  to its docket via `temp_case_id`. So "files per entry" is 1 for file-entries
  and 0 for schedule-entries.
- `opinion_cluster` — **one row per distinct non-null `official_citation`**
  (NYCoA has no opinion-level records; ~2,636 citations).
- `case_transfer` — **empty** for NYCoA (single court, no transfer signal).
- Dates: NYCoA reliably has `argument_date` / `decision_date`, **not**
  `date_filed` (which is the usual default elsewhere).

## 3. Build (`Makefile`)

```
make build SRC=path/to/NYCoA-full-2026-05-27.db TRANSFORM=nycoa
```

Runs, against a fresh `build/affidavit.duckdb`: `schema.sql` →
`transforms/$(TRANSFORM).sql` → `views.sql`. The source path is passed to
the transform as a DuckDB variable. No sampling — the whole `results` table
is small by court standards.

`views.sql` builds the dashboard-facing derived objects: per-docket
aggregate columns (`num_entries`, `num_documents`, `num_attorneys`),
cross-grain joined sources (so a docket-level brush filters document/entry
views via shared `docket_id`), and the `transfer_matrix` (origin court,
destination court, count) that feeds the Sankey.

## 4. Dashboard

Vite app using Mosaic `vgplot`, data served by the Python `duckdb-server`
over the socket connector. On boot the client `ATTACH`es
`build/affidavit.duckdb` and exposes the views, then renders:

| # | Chart                       | Grain    | Source                                   |
| - | --------------------------- | -------- | ---------------------------------------- |
| 1 | Dockets over time (monthly) | docket   | each populated date column               |
| 2 | Dockets over courts         | docket   | `docket.court_id`                        |
| 3 | Opinions over time (monthly)| cluster  | `opinion_cluster.date_filed`             |
| 4 | Docket-entries per docket   | docket   | `num_entries` histogram                  |
| 5 | Files per docket entry      | entry    | count(document) per entry                |
| 6 | File types over files       | document | `document.file_type`                     |
| 7 | Attorneys per docket        | docket   | `num_attorneys` histogram                |
| 8 | Transfers                   | transfer | appeal-hierarchy flow: trial → appellate → supreme (custom layered SVG) |
| 9 | Docket-number coverage      | docket#  | gap heatmap (`gap_heatmap` view, `cell`) |

Plus a crossfilter-aware **detail table** at the bottom (`vg.table` over
`dash_docket`: court, filing date, docket number; first 100 rows, `filterBy`
the shared crossfilter) — most useful after brushing down to a few cases.

### Per-run chart config (which charts a run shows)

Charts are a **declarative registry** in the frontend; each spec has an
`applies(caps)` test, an optional `emptyNote`, and a `build()`. On load the
dashboard probes **capabilities** (`caps`: populated date columns, opinion /
transfer / file-type / doc-category counts, gap groups) and auto-includes every
chart whose `applies` is true — others are shown as their `emptyNote` or omitted.

A run can override this via a JSON blob the transform writes to the
`dashboard_config` table (absent → all defaults):

```json
{ "hide": ["filesPerEntry"], "enable": ["briefTypes"],
  "order": ["docketsOverTime", "transfers"],
  "notes": { "fileTypes": "Alabama has no files…" },
  "titles": { "briefTypes": "Brief / filing types" } }
```

So per-court chart sets are mostly **data-driven** (the chart appears iff its
column has data), with a small JSON override only for exceptions. Adding a new
chart *type* still means a registry entry + (usually) an optional schema column.
Worked example — Alabama: `file_type` (suffix) is empty, so the config replaces
that chart with a custom note; `document.doc_category` is populated, so the
`briefTypes` chart auto-appears.

Chart 9 catches **gaps in the monotonic docket-number id sequence** (missed
scrape stretches vs. isolated sealed cases). The grouping key is
`docket.docket_number_segment` — the classifier + year with the trailing
monotonic id stripped — **computed per-court in the transform** (which knows the
format), not by a query-time regex. E.g. `APL-2025-00045`→`APL-2025`,
`CR-020591`→`CR`, `A123456`→`A`. (A query-time regex was tried first but
mis-parsed `20xx` substrings out of un-delimited numeric ids like `CR-020591`,
exploding the group count.) The monotonic `seq` is the unambiguous trailing
digit run, parsed in the view. Each segment's `[min,max]` seq range is binned
into ≤N buckets (N = resolution, default 60); cell shade = fraction present
(dark = present, pale = missing). A **resolution slider (4–1000 bins/group)**
adjusts N live — finer buckets reveal smaller gaps. The
binning is done inline as a parameterized subquery so the SQL text carries N,
which cache-busts Mosaic's text-keyed query cache (a `CREATE OR REPLACE VIEW`
would leave the cell querying identical text → stale cache hit). The
`gap_heatmap` view in `views.sql` is the N=60 default, used for row ordering
and ad-hoc SQL.
A bucket only goes fully pale when ≥ a bucket-width of consecutive ids is missing,
so a long run reads as a pale band while isolated sealed cases barely register.
No cells are drawn past a group's max seq (short sequences → short rows, not
false gaps). Caveat: this detects gaps *within* the observed range; pure
end-truncation (scrape stopped before the true max) has no ground truth to
compare against. x is normalized position within each group, not absolute seq.

**Cross-grain linking is bidirectional.** A single shared crossfilter
`Selection` links everything:
- Docket-grain charts (dates, court, per-docket counts) publish their column
  predicates directly; those columns are denormalized onto every `dash_*`
  view, so they cascade everywhere.
- Child-grain charts (file/brief types, files-per-entry, opinions) can't push
  their own column predicate onto the other tables, so a `relay()` helper wraps
  the child predicate in a compact `docket_id IN (SELECT docket_id FROM
  <child_view> WHERE <child predicate>)` subquery clause. Mosaic's crossfilter
  resolver applies every clause predicate to every client (no column gating), so
  this filters all docket-keyed views; the originating chart is excluded via the
  clause `clients` set. (A subquery, **not** a materialized id list — a literal
  `IN (…66k ids…)` list crashes duckdb-server.) Toggle bar charts (court, file
  types, brief types, files-per-entry) each carry a `vg.highlight({ by: priv })`
  so the clicked bar(s) stay full-color while the rest mute — a selection cue,
  since the relay design means the chart isn't self-filtered (no built-in mark
  emphasis). Histograms already show the interval brush rect.

Two operational notes:
- Mosaic **pre-aggregation is disabled** (`coordinator.preaggregator.enabled
  = false`). It materializes session-local `preagg_*` temp tables, but the
  Python `duckdb-server` pools connections so those tables vanish between
  requests. Live queries are instant at scrape-eval sizes.

**Time bins are monthly.** "Over time" charts expose every populated date
column for now; pare back if the layout gets busy.

**Tool palette.** A floating, **draggable** panel (drag the handle) with three
icon tools — *Brush* (lasso; drag cross-filters, default), *Pan / Zoom*
(magnifier; drag pans, wheel zooms the x-axis), *Reset zoom* (magnifier-slash) —
because brush and pan both want the drag gesture, so a mode switch picks one.
Histograms switch interactor by mode; categorical bar charts always
click-to-filter. Each histogram zooms independently and the zoom domain persists
across mode switches.

**Active-filter chips.** Every interactive chart writes to its own private
selection (`chartState`), which is (a) relayed into the shared `$cf` — directly
for `dash_docket` facet columns, or as a `docket_id IN (subquery)` for
child-grain columns — and (b) tracked in an `activeFilters` store. The palette
renders one removable **chip** per active filter (e.g. `date_argued: 2012–2015`,
`filing types: Brief`) with a *clear all*; removing a chip resets that chart's
selection, which cascades through `$cf`. This makes the otherwise-invisible
combined crossfilter state visible and clearable. Selected toggle-bars also keep
their fill while others mute (`vg.highlight`).

## Conventions / decisions

- Falcon was the original ask; we use **Mosaic/vgplot** instead — same
  authors (UW IDL), DuckDB-native, and built for cross-table linking, which
  Falcon (single-table crossfilter) is not.
- Transfers shown as a **custom layered "appeal hierarchy" flow** (hand-rolled
  SVG): each court LEVEL gets its own non-overlapping vertical band — trial
  circuits top-left, intermediate appellate (`alactapp`/`alacrimapp`) middle,
  supreme (`ala`) bottom-right — so the levels cascade diagonally (left→right
  flow) while trial-court labels stay horizontal/readable. Ribbon width =
  appeals, colored by destination; one shared flow scale, sized so each band
  fits. Levels are derived generically (trial = non-appellate; appellate that
  appeals onward = intermediate; terminal appellate = supreme). This works
  because the transform **normalizes appellate origin names to court_ids**
  (`'Alabama Court of Civil Appeals'`→`alactapp`), unifying a court's identity
  as origin and destination. For Alabama, a certiorari case's *immediate* origin
  is the lower appellate court named in the `case_name` ("…CERTIORARI TO THE
  COURT OF CRIMINAL/CIVIL APPEALS…"); the transform uses that for the transfer
  origin (≈13.6k inter-appellate edges) rather than `originating_court`, which
  for cert cases holds the ultimate *trial* court. Reciprocal pairs and
  self-loops are collapsed/dropped (the sibling `alactapp↔alacrimapp` flow is
  kept, drawn as a small same-band connector). All origins are shown (each gets
  at least a label row, so the card grows tall and scrolls). (Earlier iterations: a
  matrix heatmap → a d3-sankey diagram → this banded layout, which separates the
  levels most clearly.) It's the one chart outside Mosaic's vocabulary — a
  standalone diagnostic, not in the crossfilter.
- `build/` (incl. the `.duckdb`) is git-ignored; the Makefile reproduces it.
