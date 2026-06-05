# affidavit

Turn a kent scrape run into a
local, interactive **scrape-evaluation dashboard** — the distributions and
transfer view from
[courtlistener#7422](https://github.com/freelawproject/courtlistener/issues/7422).

See [`DESIGN.md`](./DESIGN.md) for the full design and rationale.

## How it works

1. **Spec** — [`schema.sql`](./schema.sql): the target tables, CourtListener's
   common column classes (Docket, DocketEntry, Document, …), expressed as DuckDB
   DDL. This DDL *is* the input contract.
2. **Transform** — a per-source SQL script that `ATTACH`es the kent SQLite db
   and `INSERT`s into those tables. [`transforms/nycoa.sql`](./transforms/nycoa.sql)
   is the worked example.
3. **Dashboard** — Mosaic (`@uwdata/vgplot`) over the built DuckDB, served by the
   Python `duckdb-server`.

## Prerequisites

- [`duckdb`](https://duckdb.org/docs/installation/) CLI
- Node 18+ / npm
- `uvx` (or `pipx`) to run the Python `duckdb-server`

## Use

```sh
# Build build/affidavit.duckdb from a kent run (defaults shown):
make build SRC=../path/to/NYCoA-full-2026-05-27.db TRANSFORM=nycoa

# Install web deps once, then serve (duckdb-server + Vite dashboard):
make web-install
make serve
```

`make serve` opens the dashboard (Vite, usually http://localhost:5173) backed
by `duckdb-server` on :3000. Brush any docket-level chart to cross-filter the
rest.

## Adding a new scraper

1. Write `transforms/<name>.sql` that `INSERT`s into the `schema.sql` tables
   from your source (the kent db is attached as `kent`).
2. `make build SRC=<path-to-run.db> TRANSFORM=<name>`.

Optional tables (`opinion_cluster`, `case_transfer`, `originating_court_info`,
`trial_court_data`) may be left empty; the dashboard degrades gracefully.
