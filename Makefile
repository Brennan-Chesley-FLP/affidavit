# affidavit — build a CCC DuckDB from a kent scrape, then serve the dashboard.
#
#   make build SRC=../juriscraper/runs/NYCoA-full-2026-05-27.db TRANSFORM=nycoa
#   make serve            # runs duckdb-server + the Vite/Mosaic dashboard
#
# Build = schema.sql -> transforms/$(TRANSFORM).sql -> views.sql, run by the
# duckdb CLI against a fresh database. The kent SQLite db is ATTACHed as `kent`.

SRC       ?= ../juriscraper/runs/NYCoA-full-2026-05-27.db
TRANSFORM ?= nycoa
DB        := build/affidavit.duckdb

.PHONY: build serve web-install clean nycoa alabama

# Convenience targets per court (each is just `build` with SRC/TRANSFORM set).
nycoa:
	@$(MAKE) build SRC=path/to/NYCoA-full-2026-05-27.db TRANSFORM=nycoa

alabama:
	@$(MAKE) build SRC=path/to/alabama-2026-05-13.db TRANSFORM=alabama

build:
	@mkdir -p build
	@rm -f $(DB)
	@{ \
	  echo "INSTALL sqlite; LOAD sqlite;"; \
	  echo "ATTACH '$(SRC)' AS kent (TYPE sqlite, READ_ONLY);"; \
	  cat schema.sql transforms/$(TRANSFORM).sql views.sql; \
	} | duckdb $(DB)
	@echo "Built $(DB) from $(SRC) [transform: $(TRANSFORM)]"

web-install:
	cd web && npm install

serve:
	@test -f $(DB) || { echo "No $(DB) — run 'make build' first."; exit 1; }
	@bin/serve

clean:
	rm -rf build
