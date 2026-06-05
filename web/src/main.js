import * as vg from "@uwdata/vgplot";

// ── Connect to the Python duckdb-server (Mosaic socket protocol, port 3000) ──
const coordinator = vg.coordinator();
coordinator.databaseConnector(vg.socketConnector("ws://localhost:3000/"));

// Disable Mosaic's pre-aggregation. It materializes session-local `preagg_*`
// temp tables for fast brushing, but the Python duckdb-server pools connections
// so those tables vanish between requests ("preagg_… does not exist"). Running
// queries live is instant at this scale and is pooling-safe.
coordinator.preaggregator.enabled = false;

const status = document.getElementById("status");
const grid = document.getElementById("grid");
const query = (sql) => coordinator.query(sql, { type: "json" });

// ── One shared crossfilter that links every chart across grains ──────────────
// Docket-grain charts publish their column predicates directly (those columns
// are denormalized onto every dash_* view, so they cascade everywhere).
// Child-grain charts relay their selection as a `docket_id IN (…)` clause.
const $cf = vg.Selection.crossfilter();

// Relay a child chart's private selection into $cf so e.g. picking a brief/file
// type filters the docket / entry / opinion charts and the table. We wrap the
// child's own predicate in a compact `docket_id IN (SELECT … WHERE <pred>)`
// subquery. Mosaic's crossfilter resolver applies every clause predicate to
// every client (no column gating), and the subquery is self-contained, so it
// filters all docket-keyed views. A subquery (vs. materializing the matching
// docket_id list as literals) stays small — a big IN-list crashes duckdb-server.
// Reuses the child clause's `clients` so the originating chart isn't self-filtered.
function relay(priv, table) {
  const source = {}; // stable identity → updates replace this chart's clause
  const facet = table === "dash_docket"; // its columns exist on every dash_* view
  priv.addEventListener("value", () => {
    const active = priv.active;
    let predicate = active?.predicate ?? null;
    // facet columns apply to every view directly; child-grain columns must be
    // wrapped in a compact docket_id subquery (never a materialized id list).
    if (predicate && !facet) {
      predicate = vg.sql`docket_id IN (SELECT docket_id FROM ${table} WHERE ${active.predicate})`;
    }
    $cf.update({ source, clients: active?.clients, value: active?.value ?? null, predicate, meta: active?.meta ?? { type: "point" } });
  });
}

// ── Tool palette: Brush (drag cross-filters) vs Pan/Zoom (drag pans, wheel ──
// zooms). They'd otherwise fight over the drag gesture, so the mode picks one.
// Zoom domains persist across mode switches (zoom in, then brush the zoomed view).
let mode = "brush"; // 'brush' | 'panzoom'
let gapBuckets = 60; // gap-heatmap resolution (buckets per group); slider adjusts it

// Parameterized docket-number coverage binning (mirrors the views.sql
// gap_heatmap, but with bucket count as a knob driven by the resolution slider).
// Used inline as a subquery so the SQL text carries `nb` — that cache-busts
// Mosaic's query cache, which is keyed on SQL text (a CREATE OR REPLACE VIEW
// would leave the cell querying identical text → stale cache hit).
function gapSQL(nb) {
  return `
WITH pq AS (
  SELECT coalesce(docket_number_segment,'') AS grp,
    try_cast(regexp_extract(docket_number,'([0-9]+)$',1) AS BIGINT) AS seq
  FROM docket WHERE docket_number IS NOT NULL
),
b AS (
  SELECT grp, min(seq) lo,
    greatest(1.0,(max(seq)-min(seq)+1)/${nb}.0) AS w,
    least(${nb},(max(seq)-min(seq)+1))::BIGINT AS nbuckets
  FROM pq WHERE seq IS NOT NULL GROUP BY grp
),
binned AS (
  SELECT pq.grp, floor((pq.seq-b.lo)/b.w)::INT bucket, count(*) present
  FROM pq JOIN b USING (grp) WHERE pq.seq IS NOT NULL GROUP BY 1,2
),
grid AS (SELECT grp, w, unnest(generate_series(0, nbuckets-1))::INT bucket FROM b)
SELECT g.grp, g.bucket, coalesce(bn.present,0) present,
  least(1.0, coalesce(bn.present,0)/g.w) coverage
FROM grid g LEFT JOIN binned bn ON bn.grp=g.grp AND bn.bucket=g.bucket`;
}

// Per-chart persistent selections: `zoom` holds the pan/zoom x-domain; `priv`
// holds this chart's brush/toggle, relayed into $cf and tracked as a filter chip.
const charts = new Map();
function chartState(key, table, kind) {
  if (!charts.has(key)) {
    const s = { zoom: vg.Selection.single(), priv: vg.Selection.single() };
    relay(s.priv, table);
    trackFilter(s.priv, key, kind);
    charts.set(key, s);
  }
  return charts.get(key);
}

// ── Active-filter store → chips ──────────────────────────────────────────────
const activeFilters = new Map(); // chart title -> { label, clear }
const shortTitle = (t) => t.replace(/\s*\(monthly\)\s*$/, "").replace(/.*—\s*/, "")
  .replace(/^Dockets over /, "").replace(/^Docket /, "");
function fmtVal(v, kind) {
  if (kind === "interval" && Array.isArray(v) && v.length === 2) {
    const f = (x) => x instanceof Date ? x.getUTCFullYear()
      : typeof x === "number" && x > 1e11 ? new Date(x).getUTCFullYear()
      : typeof x === "number" ? Math.round(x) : x;
    return `${f(v[0])}–${f(v[1])}`;
  }
  const vals = (Array.isArray(v) ? v : [v]).map((x) => (Array.isArray(x) ? x[0] : x));
  return vals.length > 3 ? `${vals.slice(0, 3).join(", ")} +${vals.length - 3}` : vals.join(", ");
}
function trackFilter(priv, title, kind) {
  priv.addEventListener("value", () => {
    const v = priv.active?.value;
    const empty = v == null || (Array.isArray(v) && v.length === 0);
    if (empty) activeFilters.delete(title);
    else activeFilters.set(title, { label: `${shortTitle(title)}: ${fmtVal(v, kind)}`, clear: () => priv.reset() });
    renderChips();
  });
}

function card(title, wide = false) {
  const el = document.createElement("div");
  el.className = wide ? "card wide" : "card";
  const h = document.createElement("h2");
  h.textContent = title;
  el.appendChild(h);
  grid.appendChild(el);
  return el;
}

function note(title, text) {
  const el = card(title);
  const n = document.createElement("div");
  n.className = "note";
  n.textContent = text;
  el.appendChild(n);
}

const PLOT = [vg.width(660), vg.height(380), vg.marginLeft(56), vg.marginBottom(40)];
// vg.highlight styling for non-selected bars (selected keep their blue fill).
const HILITE = { fill: "#cdd6df", fillOpacity: 0.55 };

// Histogram (monthly-binned date, or numeric). Brush mode → intervalX; Pan/Zoom
// mode → panZoomX. Null dates are excluded at the source (else time_bucket(NULL)
// makes one huge bucket that hides the real bars).
function histPlot(title, { table, col, date = false }) {
  const el = card(title);
  const st = chartState(title, table, "interval");
  const from = date
    ? vg.from(vg.Query.from(table).select("*").where(`${col} IS NOT NULL`), { filterBy: $cf })
    : vg.from(table, { filterBy: $cf });
  const x = date ? vg.bin(col, { interval: "month", step: 1 }) : vg.bin(col);
  const marks = [vg.rectY(from, { x, y: vg.count(), fill: "#4682b4" })];
  if (mode === "panzoom") marks.push(vg.panZoomX({ x: st.zoom }));
  else marks.push(vg.intervalX({ as: st.priv }));         // brush → priv → $cf
  const attrs = [vg.xLabel(col), vg.yLabel("count"), ...PLOT];
  if (st.zoom.value) attrs.push(vg.xDomain(st.zoom.value)); // keep zoom across modes
  el.appendChild(vg.plot(...marks, ...attrs));
}

// Bar chart over a categorical column. Click bars to filter; always active
// (categorical axes don't pan/zoom, so they're unaffected by the palette mode).
function barPlot(title, { table, col, sortByCount = false, xLabel }) {
  const el = card(title);
  const st = chartState(title, table, "point");   // toggle → priv, relayed into $cf
  const marks = [
    vg.barY(vg.from(table, { filterBy: $cf }), {
      x: col,
      y: vg.count(),
      fill: "#4682b4",
      ...(sortByCount ? { sort: { x: "-y", limit: 30 } } : {}),
    }),
    vg.toggleX({ as: st.priv }),
    vg.highlight({ by: st.priv, ...HILITE }), // selected bar stays blue, others mute
  ];
  el.appendChild(vg.plot(...marks, vg.xLabel(xLabel ?? col), vg.yLabel("count"), ...PLOT));
}

// Horizontal bar chart for high-cardinality categoricals: category labels on
// the left (readable), bars = count, top-N by count. Click a bar to filter
// (relayed to dockets via $cf when `link` is set), like barPlot.
function hBarPlot(title, { table, col, limit = 30 }) {
  const el = card(title);
  const st = chartState(title, table, "point");   // toggle → priv, relayed into $cf
  const sub = document.createElement("div");
  sub.className = "subhint";
  sub.textContent = `top ${limit} by count · click a bar to filter`;
  el.appendChild(sub);
  const marks = [
    vg.barX(vg.from(table, { filterBy: $cf }), {
      y: col, x: vg.count(), fill: "#4682b4", sort: { y: "-x", limit },
    }),
    vg.toggleY({ as: st.priv }),
    vg.highlight({ by: st.priv, ...HILITE }),
  ];
  el.appendChild(vg.plot(
    ...marks,
    vg.xLabel("count"), vg.yLabel(null),
    vg.width(660), vg.height(40 + limit * 15),
    vg.marginLeft(190), vg.marginBottom(34),
  ));
}

// ── Metadata (fetched once) ──────────────────────────────────────────────────
const dateCols = ["date_filed", "date_argued", "date_terminated"];
const dc = (await query(`SELECT ${dateCols.map((c) => `count(${c}) AS ${c}`).join(", ")} FROM dash_docket`))[0];
const populatedDateCols = dateCols.filter((c) => dc[c] > 0);
const nOpinions = (await query("SELECT count(*) AS n FROM dash_opinion"))[0].n;
const nTransfers = (await query("SELECT count(*) AS n FROM transfer_matrix"))[0].n;
const nFileTypes = (await query("SELECT count(*) AS n FROM dash_document WHERE file_type IS NOT NULL"))[0].n;
const gapGroups = (await query("SELECT DISTINCT grp FROM gap_heatmap ORDER BY grp")).map((r) => r.grp);
const nDocCategory = (await query("SELECT count(*) AS n FROM dash_document WHERE doc_category IS NOT NULL").catch(() => [{ n: 0 }]))[0].n;

// Per-run dashboard overrides (Option A): a JSON blob the transform may write to
// dashboard_config. Absent/empty → all defaults. Shape: { hide, enable, order,
// notes:{key:text}, titles:{key:text} }.
let dashboardConfig = {};
try {
  const rows = await query("SELECT config FROM dashboard_config WHERE config IS NOT NULL LIMIT 1");
  if (rows.length) dashboardConfig = JSON.parse(rows[0].config);
} catch { /* table absent on older builds → defaults */ }

// Capabilities probed from the data; chart specs test these to auto-include.
const caps = {
  dateCols: populatedDateCols,
  nOpinions, nTransfers, nFileTypes, nDocCategory,
  gapGroups: gapGroups.length,
};

// Sankey data for transfers. Destination courts (the appellate courts) are the
// "court" identities; an origin that is itself one of them (e.g. alactapp,
// after the transform normalizes 'Court of Civil Appeals'→'alactapp') unifies
// into the same node, so d3-sankey lays out a hierarchy: trial circuits →
// intermediate appellate → supreme. Appellate origins are always included; the
// trial-court origins.
let sankeyNodes = [], sankeyLinks = [], sankeyDests = [], nTrialShown = 0, nTrialTotal = 0;
if (nTransfers > 0) {
  sankeyDests = (await query("SELECT destination_court d, sum(n) tot FROM transfer_matrix GROUP BY 1 ORDER BY tot DESC")).map((r) => r.d);
  const destSet = new Set(sankeyDests);
  const originRows = await query("SELECT origin_court o, sum(n) tot FROM transfer_matrix GROUP BY 1 ORDER BY tot DESC");
  const appellateOrigins = originRows.filter((r) => destSet.has(r.o)).map((r) => r.o);
  const trialRows = originRows.filter((r) => !destSet.has(r.o));
  nTrialTotal = trialRows.length;
  const trialOrigins = trialRows.map((r) => r.o); // all of them
  nTrialShown = trialOrigins.length;
  const origins = [...appellateOrigins, ...trialOrigins];
  const inSet = origins.map((o) => `'${String(o).replace(/'/g, "''")}'`).join(", ");
  const rawFlows = await query(`SELECT origin_court o, destination_court d, n FROM transfer_matrix WHERE origin_court IN (${inSet})`);
  // Collapse reciprocal pairs (e.g. alactapp↔ala) to the dominant direction —
  // d3-sankey needs a DAG; the small reverse flows would create cycles.
  const byPair = new Map();
  for (const f of rawFlows) {
    const key = [f.o, f.d].sort().join(" ");
    const cur = byPair.get(key);
    if (!cur || f.n > cur.n) byPair.set(key, f);
  }
  const flows = [...byPair.values()];
  // Unified node set across origins and destinations (a court_id appears once).
  const names = [];
  const seen = new Set();
  const add = (nm) => { if (!seen.has(nm)) { seen.add(nm); names.push(nm); } };
  flows.forEach((f) => { add(f.o); add(f.d); });
  const idx = new Map(names.map((n, i) => [n, i]));
  sankeyNodes = names.map((name) => ({ name, appellate: destSet.has(name) }));
  sankeyLinks = flows
    .map((f) => ({ source: idx.get(f.o), target: idx.get(f.d), value: f.n }))
    .filter((l) => l.source != null && l.target != null && l.source !== l.target);
}

// ── Chart registry ───────────────────────────────────────────────────────────
// Each spec renders one card (or several) via build(title). `applies(caps)` is
// the auto-include test; `emptyNote` (if set) is shown when a chart doesn't
// apply, else the chart is omitted. Per-run config can hide/enable/reorder and
// override notes/titles (see dashboardConfig).
const REGISTRY = [
  { key: "docketsOverTime", title: "Dockets over time", applies: (c) => c.dateCols.length > 0,
    build: (title) => caps.dateCols.forEach((col) =>
      histPlot(`${title} — ${col} (monthly)`, { table: "dash_docket", col, date: true })) },
  { key: "docketsOverCourts", title: "Dockets over courts", applies: () => true,
    build: (title) => barPlot(title, { table: "dash_docket", col: "court_id", sortByCount: true }) },
  { key: "entriesPerDocket", title: "Docket entries per docket", applies: () => true,
    build: (title) => histPlot(title, { table: "dash_docket", col: "num_entries" }) },
  { key: "attorneysPerDocket", title: "Attorneys per docket", applies: () => true,
    build: (title) => histPlot(title, { table: "dash_docket", col: "num_attorneys" }) },
  { key: "opinionsOverTime", title: "Opinions over time (monthly)", applies: (c) => c.nOpinions > 0,
    emptyNote: "No opinion records for this source.",
    build: (title) => histPlot(title, { table: "dash_opinion", col: "opinion_date", date: true }) },
  { key: "fileTypes", title: "File types over files", applies: (c) => c.nFileTypes > 0,
    emptyNote: "No file-type (suffix) data for this source.",
    build: (title) => barPlot(title, { table: "dash_document", col: "file_type", sortByCount: true }) },
  { key: "briefTypes", title: "Brief / filing types", applies: (c) => c.nDocCategory > 0,
    build: (title) => hBarPlot(title, { table: "dash_document", col: "doc_category" }) },
  { key: "filesPerEntry", title: "Files per docket entry", applies: () => true,
    build: (title) => barPlot(title, { table: "dash_entry", col: "files_in_entry" }) },
  { key: "transfers", title: "Transfers (no filters) (court → court)", applies: (c) => c.nTransfers > 0,
    emptyNote: "No transfer data for this source.", build: () => buildTransferCard() },
  { key: "docketCoverage", title: "Docket-number coverage [no filters] — gaps in the id sequence", applies: (c) => c.gapGroups > 0,
    build: () => buildGapCard() },
  { key: "detailTable", title: "Dockets — court · filing date · docket number", applies: () => true,
    build: (title) => {
      const el = card(title, true);
      el.appendChild(vg.table({
        from: "dash_docket", columns: ["court_id", "date_filed", "docket_number"],
        filterBy: $cf, width: 1160, height: 360, rowBatch: 100,
        align: { court_id: "left", docket_number: "left" },
      }));
    } },
];

const titleOf = (spec) => dashboardConfig.titles?.[spec.key] ?? spec.title;

// Resolve the ordered, non-hidden key list from defaults + config.
function resolvedKeys() {
  const all = REGISTRY.map((s) => s.key);
  const ordered = dashboardConfig.order?.length
    ? [...dashboardConfig.order.filter((k) => all.includes(k)),
       ...all.filter((k) => !dashboardConfig.order.includes(k))]
    : all;
  const hidden = new Set(dashboardConfig.hide || []);
  return ordered.filter((k) => !hidden.has(k));
}

// ── Render all charts for the current mode ───────────────────────────────────
function renderAll() {
  grid.replaceChildren();
  const byKey = Object.fromEntries(REGISTRY.map((s) => [s.key, s]));
  const enabled = new Set(dashboardConfig.enable || []);
  for (const key of resolvedKeys()) {
    const spec = byKey[key];
    if (!spec) continue;
    if (enabled.has(key) || spec.applies(caps)) {
      spec.build(titleOf(spec));
    } else {
      const text = dashboardConfig.notes?.[key] ?? spec.emptyNote;
      if (text) note(titleOf(spec), text);
    }
  }
}

// Transfer "appeal hierarchy": a custom layered flow (left→right) where each
// court LEVEL is confined to its own non-overlapping vertical band — trial
// courts top-left, intermediate appellate middle, supreme bottom-right — so the
// levels cascade diagonally and trial labels stay horizontal/readable. Node bar
// heights and ribbon widths are flow-proportional (one shared scale, sized so
// each band fits); the small same-level sibling edge bulges out as a connector.
const SANKEY_PALETTE = ["#4e79a7", "#f28e2b", "#59a14f", "#e15759", "#76b7b2", "#edc948"];

function buildTransferCard() {
  const capped = nTrialTotal > nTrialShown;
  const title = "Transfers [no filters]— court → court appeal hierarchy" +
    (capped ? ` — top ${nTrialShown} of ${nTrialTotal} trial-court origins` : "");
  const el = card(title, true);
  const sub = document.createElement("div");
  sub.className = "subhint";
  sub.textContent = "trial courts (top) → intermediate appellate (middle) → supreme (bottom) · ribbon width = appeals · colored by destination";
  el.appendChild(sub);

  // ── levels: 0 trial, 1 intermediate appellate, 2 terminal (supreme) ──
  const ap = new Set(sankeyDests);
  const apMid = new Set(sankeyLinks
    .filter((l) => l.source !== l.target && ap.has(sankeyNodes[l.source].name) && ap.has(sankeyNodes[l.target].name))
    .map((l) => sankeyNodes[l.source].name));
  const levelOf = (nm) => (!ap.has(nm) ? 0 : apMid.has(nm) ? 1 : 2);
  const colorOf = new Map(sankeyDests.map((d, i) => [d, SANKEY_PALETTE[i % SANKEY_PALETTE.length]]));

  const nodes = sankeyNodes.map((n, i) => ({ i, name: n.name, appellate: n.appellate, level: levelOf(n.name), inSum: 0, outSum: 0 }));
  const links = sankeyLinks.map((l) => ({ s: l.source, t: l.target, v: l.value }));
  for (const l of links) { nodes[l.s].outSum += l.v; nodes[l.t].inSum += l.v; }
  nodes.forEach((n) => (n.total = Math.max(n.inSum, n.outSum, 1)));

  // ── geometry: 3 vertical bands, 3 left→right columns; height is content-
  // driven so every origin gets at least a label row (the card scrolls). ──
  const W = 1180, nodeW = 13, nodePad = 2, gap = 26, top = 12, minRow = 12, labelGap = 18;
  const xcol = [240, W * 0.52, W - 150];          // column x per level
  const maxTotal = Math.max(...nodes.map((n) => n.total));
  const scale = 170 / maxTotal;                   // busiest node ≈ 170px tall
  const levels = [0, 1, 2].map((L) =>
    nodes.filter((n) => n.level === L).sort((a, b) => b.total - a.total));
  let y = top;
  for (let L = 0; L < 3; L++) {
    for (const n of levels[L]) {
      if (n.appellate) y += labelGap;             // reserve room for the above-bar label
      const barH = n.total * scale;
      const slotH = Math.max(barH, minRow);       // ≥ a label row
      n.x0 = xcol[L]; n.x1 = xcol[L] + nodeW;
      n.y0 = y + (slotH - barH) / 2; n.y1 = n.y0 + barH; // bar centered in slot
      y += slotH + nodePad;
    }
    y += gap;
  }
  const H = y + top;

  // ── link attachment offsets along each node's height ──
  const cy = (n) => (n.y0 + n.y1) / 2;
  nodes.forEach((n) => { n._so = n.y0; n._to = n.y0; });
  for (const n of nodes) {
    links.filter((l) => l.s === n.i).sort((a, b) => cy(nodes[a.t]) - cy(nodes[b.t]))
      .forEach((l) => { l.w = l.v * scale; l.sy = nodes[l.s]._so + l.w / 2; nodes[l.s]._so += l.w; });
    links.filter((l) => l.t === n.i).sort((a, b) => cy(nodes[a.s]) - cy(nodes[b.s]))
      .forEach((l) => { l.w = l.v * scale; l.ty = nodes[l.t]._to + l.w / 2; nodes[l.t]._to += l.w; });
  }

  const NS = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(NS, "svg");
  svg.setAttribute("width", W); svg.setAttribute("height", H);
  svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
  svg.setAttribute("font-family", "system-ui, sans-serif");
  svg.style.maxWidth = "100%"; svg.style.height = "auto";

  const ribbon = (l) => {
    const a = nodes[l.s], b = nodes[l.t], w = Math.max(l.w, 1) / 2; // min 1px so tiny flows show
    if (a.level === b.level) { // same band (sibling): bulge out to the right
      const x = a.x1, bx = x + 36, ym = (l.sy + l.ty) / 2;
      return `M${x},${l.sy - w} Q${bx},${ym} ${x},${l.ty - w} L${x},${l.ty + w} Q${bx},${ym} ${x},${l.sy + w} Z`;
    }
    const x0 = a.x1, x1 = b.x0, xm = (x0 + x1) / 2;
    return `M${x0},${l.sy - w} C${xm},${l.sy - w} ${xm},${l.ty - w} ${x1},${l.ty - w} L${x1},${l.ty + w} C${xm},${l.ty + w} ${xm},${l.sy + w} ${x0},${l.sy + w} Z`;
  };

  // ribbons (widest first so thin ones stay visible on top)
  for (const l of links.slice().sort((a, b) => b.w - a.w)) {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", ribbon(l));
    p.setAttribute("fill", colorOf.get(nodes[l.t].name) || "#9aa7b3");
    p.setAttribute("fill-opacity", "0.42");
    svg.appendChild(p);
  }

  // nodes + labels (trial: horizontal label on the left; appellate: above)
  for (const n of nodes) {
    const rect = document.createElementNS(NS, "rect");
    rect.setAttribute("x", n.x0); rect.setAttribute("y", n.y0);
    rect.setAttribute("width", n.x1 - n.x0); rect.setAttribute("height", Math.max(1, n.y1 - n.y0));
    rect.setAttribute("fill", n.appellate ? (colorOf.get(n.name) || "#9aa7b3") : "#9aa7b3");
    svg.appendChild(rect);

    const t = document.createElementNS(NS, "text");
    if (n.level === 0) {
      t.setAttribute("x", n.x0 - 5); t.setAttribute("y", cy(n)); t.setAttribute("dy", "0.35em");
      t.setAttribute("text-anchor", "end"); t.setAttribute("font-size", "9"); t.setAttribute("fill", "#555");
    } else {
      t.setAttribute("x", (n.x0 + n.x1) / 2); t.setAttribute("y", n.y0 - 5);
      t.setAttribute("text-anchor", "middle"); t.setAttribute("font-size", "12");
      t.setAttribute("font-weight", "600"); t.setAttribute("fill", "#111");
    }
    t.textContent = n.name;
    svg.appendChild(t);
  }
  el.appendChild(svg);
}

function renderGapPlot(container) {
  container.replaceChildren();
  const src = vg.Query.from({ g: vg.sql`(${gapSQL(gapBuckets)})` }).select("*");
  container.appendChild(
    vg.plot(
      vg.cell(vg.from(src), { x: "bucket", y: "grp", fill: "coverage" }),
      vg.colorScheme("blues"),
      vg.colorDomain([0, 1]),
      vg.colorLabel("coverage"),
      vg.yDomain(gapGroups),
      vg.xLabel("sequence position within group (binned →)"),
      vg.yLabel(null),
      vg.width(1320),
      vg.height(60 + gapGroups.length * 13),
      vg.marginLeft(82),
      vg.marginTop(8),
      vg.marginBottom(36)
    )
  );
}

function buildGapCard() {
  const el = card("Docket-number coverage [no filters] — gaps in the id sequence", true);

  // Resolution slider: bins per group (4–1000). Re-bins the heatmap live.
  const controls = document.createElement("div");
  controls.className = "subhint controls";
  const lab = document.createElement("label");
  lab.textContent = "bins / group:";
  const slider = document.createElement("input");
  slider.type = "range";
  slider.min = "4";
  slider.max = "1000";
  slider.step = "1";
  slider.value = String(gapBuckets);
  const val = document.createElement("span");
  val.className = "val";
  val.textContent = String(gapBuckets);
  controls.append(lab, slider, val);
  el.appendChild(controls);

  const plotDiv = document.createElement("div");
  // Reserve the plot's fixed height so the card doesn't collapse during the
  // async re-render (which would reflow the page and jump scroll).
  plotDiv.style.minHeight = `${60 + gapGroups.length * 13}px`;
  el.appendChild(plotDiv);
  renderGapPlot(plotDiv);

  let timer;
  slider.addEventListener("input", () => {
    const n = +slider.value;
    val.textContent = String(n);
    clearTimeout(timer);
    timer = setTimeout(() => { gapBuckets = n; renderGapPlot(plotDiv); }, 150);
  });
}

// ── Floating tool palette (draggable): icon tools + active-filter chips ──────
const ICONS = {
  // lasso, magnifier, magnifier-with-slash (reset zoom)
  lasso: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="11" cy="9" rx="8" ry="6"/><path d="M6 14c-2 2-1 4 1 5.5"/><circle cx="8.7" cy="20.5" r="1.4" fill="currentColor" stroke="none"/></svg>`,
  zoom: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="6"/><line x1="14.5" y1="14.5" x2="20.5" y2="20.5"/></svg>`,
  zoomOff: `<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10" cy="10" r="6"/><line x1="14.5" y1="14.5" x2="20.5" y2="20.5"/><line x1="6.5" y1="13.5" x2="13.5" y2="6.5"/></svg>`,
};
let toolsEl, chipsEl;

function renderTools() {
  toolsEl.replaceChildren();
  const mk = (icon, label, on, fn) => {
    const b = document.createElement("button");
    b.innerHTML = icon;
    b.title = label;
    b.setAttribute("aria-label", label);
    if (on) b.className = "active";
    b.onclick = fn;
    toolsEl.appendChild(b);
  };
  mk(ICONS.lasso, "Brush — drag to filter · click bars to filter", mode === "brush", () => setMode("brush"));
  mk(ICONS.zoom, "Pan / Zoom — drag to pan · scroll to zoom (x-axis)", mode === "panzoom", () => setMode("panzoom"));
  mk(ICONS.zoomOff, "Reset zoom", false, () => { for (const s of charts.values()) s.zoom.reset(); renderAll(); });
}

function renderChips() {
  if (!chipsEl) return;
  chipsEl.replaceChildren();
  if (activeFilters.size === 0) {
    const e = document.createElement("span");
    e.className = "pal-empty";
    e.textContent = "no active filters";
    chipsEl.appendChild(e);
    return;
  }
  for (const [, f] of activeFilters) {
    const chip = document.createElement("span");
    chip.className = "chip";
    chip.textContent = f.label;
    const x = document.createElement("span");
    x.className = "x";
    x.textContent = "✕";
    x.title = "remove filter";
    x.onclick = f.clear;
    chip.appendChild(x);
    chipsEl.appendChild(chip);
  }
  const clr = document.createElement("button");
  clr.className = "pal-clear";
  clr.textContent = "clear all";
  clr.onclick = () => [...activeFilters.values()].forEach((f) => f.clear());
  chipsEl.appendChild(clr);
}

function makeDraggable(panel, handle) {
  let sx, sy, ox, oy, dragging = false;
  handle.addEventListener("pointerdown", (e) => {
    dragging = true;
    const r = panel.getBoundingClientRect();
    sx = e.clientX; sy = e.clientY; ox = r.left; oy = r.top;
    panel.style.right = "auto";
    handle.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  handle.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    panel.style.left = `${Math.max(0, ox + e.clientX - sx)}px`;
    panel.style.top = `${Math.max(0, oy + e.clientY - sy)}px`;
  });
  const end = (e) => { dragging = false; try { handle.releasePointerCapture(e.pointerId); } catch {} };
  handle.addEventListener("pointerup", end);
  handle.addEventListener("pointercancel", end);
}

function buildPalette() {
  const bar = document.getElementById("toolbar");
  bar.replaceChildren();
  const handle = document.createElement("div");
  handle.className = "pal-handle";
  handle.textContent = "⠿ tools";
  toolsEl = document.createElement("div");
  toolsEl.className = "pal-tools";
  chipsEl = document.createElement("div");
  chipsEl.className = "pal-chips";
  bar.append(handle, toolsEl, chipsEl);
  renderTools();
  renderChips();
  makeDraggable(bar, handle);
}

function setMode(m) {
  mode = m;
  renderTools();
  renderAll();
}

buildPalette();
renderAll();
status.textContent = "ready — data via duckdb-server";
