# Citations — citation graph, references, bibliometrics, related works and network for a work

This domain exposes the **citation relationships of a single work**: who cites it, what it cites, its bibliometric summary, the works related to it and a bounded citation-network graph. All five operations are nested under `/works/{id}` and backed by the MariaDB `work_references` table (`status` ∈ `PENDING|RESOLVED|FAILED`, `citation_type` ∈ `POSITIVE|NEUTRAL|NEGATIVE|SELF` or `null`; the API reports, filters and counts a `null` type as `NEUTRAL` everywhere, so the per-type counts add up to the totals — 7539537 had 2,565 untyped references on 2026-12-29) joined to `works`/`publications`/`venues`/`authorships` for hydration. No Manticore is involved. The parent work lives in [./works.md](./works.md); envelope, pagination (default page size 10; an explicit `offset` is served as given and echoed in `meta.pagination_extras.offset`), error codes and rate limiting are in [../00-conventions.md](../00-conventions.md).

An edge records "citing work cites cited work". It is resolved by a **direct work link** (`cited_work_id` set, status `RESOLVED`: the cited work exists locally) or carries only a **DOI** (`cited_work_id` null, status `PENDING`: the cited work is not yet in the corpus — the normal state, not an error; `FAILED`: resolution gave up).

Shared behaviour:

- All five endpoints are **public**. A non-existent work id returns **404** `NOT_FOUND` (message like `"Citations for work with ID … not found"`); invalid params return **400** `VALIDATION_ERROR` with the express-validator `errors[]`.
- Failures are surfaced, never masked as empty or zeroed data. On the most cited works, `/metrics` over its budget keeps the total, returns `null` for what it could not compute and names it in `meta.degraded_blocks`; `/related` does the same with its list; `/citations` reports an inexact total with `meta.pagination_total_exact: false`. Any other budget overrun returns **503** `REQUEST_TIMEOUT`, other failures **500**.
- **Two citation totals can disagree.** `/works` and `/publications` surface the denormalized `works.citation_count` as `cited_by_count`; this domain counts `work_references` rows. Measured 2026-10-14 for `7539537`: `cited_by_count` 21,493 vs 44,750 resolved citing works here. Decide per screen which is authoritative.
- Row DTO artifacts: every citation row carries both `citing_work_id` and `cited_work_id`, but only one is populated (`citing_work_id` on `/citations`, `cited_work_id` on `/references`); `citation.context` is always `null` (no context text is stored).

---

## `GET /works/{id}/citations`

Works that **cite** the target (incoming edges), one row per citing work, matched by `cited_work_id = id` **or** by `cited_doi` equal to any DOI of the target's publications. Ordered by the newest edge (`MAX(wr.id) DESC`).

### Query parameters

| param | type | default | accepted values / bounds | effect |
|---|---|---|---|---|
| `type` | string | `all` | `all`, `POSITIVE`, `NEUTRAL`, `NEGATIVE`, `SELF` (case-insensitive, so `ALL` works too) | Filter by `citation_type`; `all` = no filter; `NEUTRAL` includes untyped references. Other values → 400. |
| `page` / `limit` / `offset` | integer | 1 / 10 / — | `limit` 1..100 | Pagination. |

No `sort_by` / `cited_by_*` params.

### Example requests

```
GET /works/7539537/citations?limit=1
GET /works/7539537/citations?type=neutral&limit=20
GET /works/7539537/citations?limit=20&offset=40
GET /works/22519667/citations?limit=5        # a work with zero citations
```

### Example response (`/works/7539537/citations?limit=1`, measured 2026-10-14; an untyped edge has been reported as `NEUTRAL` since 2026-12-29)

```json
{
  "status": "success",
  "data": {
    "work_id": 7539537,
    "citing_works": [
      {
        "citing_work_id": 24221083,
        "cited_work_id": null,
        "title": "Ethical AI for language assessment",
        "type": "ARTICLE",
        "publication_year": 2025,
        "venue_name": "Annual Review of Applied Linguistics",
        "venue_abbreviated_name": "Annu. Rev. Appl. Linguist.",
        "doi": "10.1017/s0267190525100081",
        "authors_count": 2,
        "citation": { "type": "NEUTRAL", "status": "RESOLVED", "context": null }
      }
    ],
    "filters": { "type": "all" }
  },
  "pagination": { "page": 1, "limit": 1, "total": 44750, "totalPages": 44750, "hasNext": true, "hasPrev": false },
  "meta": {
    "query_time_ms": 221,
    "source": "citations_analysis",
    "filters": { "type": "all" },
    "request": { "method": "GET", "path": "/works/7539537/citations?limit=1" },
    "pagination_extras": { "offset": 0 }
  }
}
```

With no citations (`22519667`) the envelope is identical with `citing_works: []` and `pagination.total: 0`.

### Fields

| field (dot-path) | type | notes |
|---|---|---|
| `data.work_id` | integer | Path id. |
| `data.citing_works[]` | array | One entry per citing work. |
| `.citing_work_id` | integer | Link to `/works/{citing_work_id}`. |
| `.title` | string \| null | Citing work title. |
| `.type` | string \| null | Type of the citing work's shown publication. |
| `.publication_year` | integer \| null | Year of that publication. |
| `.venue_name` | string \| null | Falls back to the abbreviated name when the full name is null. |
| `.venue_abbreviated_name` | string \| null | |
| `.doi` | string \| null | DOI of that publication. |
| `.authors_count` | integer | Distinct contributors (persons) of the citing work. |
| `.citation.type` | string | `MIN(citation_type)` over the edges from that citing work, an untyped edge counting as `NEUTRAL`. Essentially every edge is `NEUTRAL` (7539537: all 45,200 on 2026-12-29). |
| `.citation.status` | string | `RESOLVED` if any edge is resolved, else `PENDING`, else `FAILED`. |
| `data.filters.type` / `meta.filters.type` | string | Effective filter, upper-cased, or `all` (when unset or any casing of `all`). |
| `pagination.total` | integer | Distinct citing works over the same match, counted under a 2 s budget; see `meta.pagination_total_exact`. |
| `meta.source` | string | `"citations_analysis"`. |
| `meta.pagination_total_exact` | boolean | `false` → `pagination.total` counts reference rows, slightly above the number of distinct citing works. |

Latency grows with the citation count: ~0.2 s for 44,750 citations (measured 2026-10-14); a page at offset 29,900 of 7539537 took 0.12 s warm on 2026-12-29. The page is read from the newest references, widening the window while repeated citing works leave it short; a window that has not filled the page after 8 rounds or 2.5 s answers 503 `REQUEST_TIMEOUT` instead of a short page.

---

## `GET /works/{id}/references`

What the target work **references** (outgoing edges), paginated over its `work_references` rows (`id DESC`) and split into resolved and unresolved lists, plus whole-work `counts`. No `type` filter.

### Query parameters

| param | type | default | bounds | effect |
|---|---|---|---|---|
| `page` / `limit` / `offset` | integer | 1 / 10 / — | `limit` 1..100 | Paginates the reference rows. |

### Example requests

```
GET /works/22519667/references?limit=3
GET /works/22519667/references?limit=100      # the whole list (57 rows) in one page
```

### Example response (`/works/22519667/references?limit=100`, measured 2026-10-14; arrays trimmed)

```json
{
  "status": "success",
  "data": {
    "work_id": 22519667,
    "referenced_works": [
      {
        "citing_work_id": null,
        "cited_work_id": 2689413,
        "title": "The Book of Jerry Falwell",
        "type": "BOOK",
        "publication_year": 2018,
        "venue_name": "Book of Jerry Falwell",
        "venue_abbreviated_name": null,
        "doi": "10.2307/j.ctv301gc8",
        "authors_count": 2,
        "citation": { "type": null, "context": null }
      }
    ],
    "unresolved_references": [
      { "cited_doi": "10.1093/oso/9780198797852.003.0013", "status": "PENDING", "citation_type": "NEUTRAL", "created_at": "2026-07-23T00:25:16.000Z", "resolved_at": null }
    ],
    "unsolved": [
      { "cited_doi": "10.1093/oso/9780198797852.003.0013", "status": "PENDING", "citation_type": "NEUTRAL", "created_at": "2026-07-23T00:25:16.000Z", "resolved_at": null }
    ],
    "counts": { "total": 57, "resolved": 47, "unresolved": 10 }
  },
  "pagination": { "page": 1, "limit": 100, "total": 57, "totalPages": 1, "hasNext": false, "hasPrev": false },
  "meta": {
    "query_time_ms": 5,
    "source": "references_analysis",
    "request": { "method": "GET", "path": "/works/22519667/references?limit=100" },
    "pagination_extras": { "offset": 0 }
  }
}
```

### Fields

| field (dot-path) | type | notes |
|---|---|---|
| `data.referenced_works[]` | array | RESOLVED rows **of the current page**, one entry per `cited_work_id`. |
| `.cited_work_id` | integer | Link to `/works/{cited_work_id}`. |
| `.title` / `.type` / `.publication_year` / `.venue_name` / `.venue_abbreviated_name` / `.authors_count` | mixed | Same definitions as on `/citations`, for the referenced work. |
| `.doi` | string \| null | Referenced work's DOI, falling back to the edge's `cited_doi`. |
| `.citation` | object | `{ type, context }` — no `status` key here; an untyped edge is `NEUTRAL`. |
| `data.unresolved_references[]` | array | PENDING/FAILED rows **of the current page**: `{ cited_doi, status, citation_type (NEUTRAL when untyped), created_at, resolved_at }`. |
| `data.unsolved[]` | array | Exact alias of `unresolved_references`, kept for back-compat. |
| `data.counts.total` | integer | All reference rows of the work (`= pagination.total`). |
| `data.counts.resolved` | integer | RESOLVED rows with a `cited_work_id`, whole work. |
| `data.counts.unresolved` | integer | PENDING + FAILED rows, whole work. |
| `meta.source` | string | `"references_analysis"`. |

The two lists are **page-scoped** while `counts` covers the whole work: drive summary badges ("47 resolved · 10 unresolved") off `counts` and render the lists off the arrays. A page can show `unresolved_references: []` while `counts.unresolved > 0`. Single-digit milliseconds typical.

---

## `GET /works/{id}/metrics`

Bibliometric summary for one work: citations received, references made, citation-type breakdown, citations by year and how recent they are. No query params.

### Example requests

```
GET /works/7539537/metrics       # highly cited
GET /works/22519667/metrics      # zero citations
```

### Example response (`/works/7539537/metrics`, measured 2026-12-19, totals re-measured 2026-12-29; series trimmed)

```json
{
  "status": "success",
  "data": {
    "work_id": 7539537,
    "title": "Using thematic analysis in psychology",
    "type": "ARTICLE",
    "publication_year": 2006,
    "citation_metrics": {
      "total_citations_received": 45200,
      "total_references_made": 34,
      "unique_citing_works": 45200,
      "citations_per_year": 2260,
      "citation_types": { "positive": 0, "neutral": 45200, "negative": 0, "self": 0 }
    },
    "temporal_metrics": {
      "first_citation_year": 2006,
      "latest_citation_year": 2026,
      "citation_span_years": 21,
      "citations_by_year": [ { "year": 2006, "count": 3 }, { "year": 2007, "count": 8 }, { "year": 2026, "count": 8079 } ]
    },
    "impact_indicators": { "citation_velocity": "current" }
  },
  "meta": {
    "query_time_ms": 85,
    "source": "bibliometric_analysis",
    "request": { "method": "GET", "path": "/works/7539537/metrics" }
  }
}
```

Zero-citation case (`24902413`): every citation count `0`, `citations_per_year: 0`, `citations_by_year: []`, the other `temporal_metrics` `null`, `citation_velocity: null`.

### Fields

| field (dot-path) | type | notes |
|---|---|---|
| `data.type` | string \| null | Type of the shown publication, as on `/works/{id}`. |
| `data.publication_year` | integer \| null | **Earliest** publication year of the work. |
| `citation_metrics.total_citations_received` | integer | RESOLVED rows with `cited_work_id = id` (DOI-only matches are not counted, unlike `/citations`). |
| `citation_metrics.total_references_made` | integer | All rows with `citing_work_id = id` (= `counts.total` on `/references`). |
| `citation_metrics.unique_citing_works` | integer \| null | Distinct citing works among the resolved rows. `null`, like `citation_types`, `citations_per_year`, `citation_velocity` and the `temporal_metrics`, when `meta.degraded_blocks` is present: the work has too many citations to read within the budget, the total is still right, and a retry can be complete. |
| `citation_metrics.citations_per_year` | number \| null | `unique_citing_works ÷ max(1, currentYear − publication_year)`, 2 dp: the rate since publication. `0` without citations, `null` when the work has no publication year. |
| `citation_metrics.citation_types.{positive,neutral,negative,self}` | integer | Counts per `citation_type`, untyped edges in `neutral`; they add up to `total_citations_received`. |
| `temporal_metrics.citations_by_year[]` | array \| null | `{ year, count }`, ascending, only years with citations (fill the gaps in the client); `[]` without citations. Each citing work counts once, in the year of its earliest publication. Citing works without a year (1000..currentYear+1) or dated before `publication_year` are left out, so the sum can be below `unique_citing_works`. |
| `temporal_metrics.first_citation_year` / `latest_citation_year` | integer \| null | First and last year of `citations_by_year`; `null` when it is empty. |
| `temporal_metrics.citation_span_years` | integer \| null | `latest − first + 1`. |
| `impact_indicators.citation_velocity` | string \| null | `current` (latest citation year = this year or later), `recent` (≥ this year − 2), else `historical`; `null` when `citations_by_year` is empty (no citations, or none with a usable year). |
| `meta.source` | string | `"bibliometric_analysis"`. |

Citing-work years come from `publications.year`. Records dated before the cited work are left out of the series, but a wrong date after it cannot be told apart, and next year's date is valid (online first). A work without a publication year has no lower bound: its series keeps every dated citing work.

`impact_indicators.highly_cited` was removed on 2026-12-19: it was only `total_citations_received > 100`, whatever the age or field of the work.

---

## `GET /works/{id}/related`

Works a reader of this one is likely to want, drawn from the citation graph. A short ranking, not a listing: no pagination. Two rules are tried in order, and the first that finds **3 works or more** is used alone:

1. **`co_citation`** — works cited together with this one by at least 2 of the same citing works, among its 500 newest citing works. The number in common is divided by the square root of the candidate's own citations, so that works cited everywhere do not head every list. The order is therefore not the order of `shared_count`.
2. **`shared_references`** — works that cite at least 2 of the same works as this one, most in common first. References cited more than 500 times are ignored. It serves recent and uncited works.

A work that cites itself (a data error) does not count as evidence in either rule.

### Query parameters

| param | type | default | bounds | effect |
|---|---|---|---|---|
| `limit` | integer | 10 | 1..20 | Works returned; out of range → 400. It cuts the list and never changes `basis`. |

### Example requests

```
GET /works/2724973/related            # co_citation
GET /works/24333048/related?limit=5   # uncited work: shared_references
GET /works/7144245/related            # neither rule finds 3 works
```

### Example response (`/works/2724973/related?limit=1`, measured 2026-12-19)

```json
{
  "status": "success",
  "data": {
    "work_id": 2724973,
    "basis": "co_citation",
    "related_works": [
      {
        "work_id": 2724970,
        "title": "O dois e seu múltiplo",
        "type": "ARTICLE",
        "publication_year": 1996,
        "venue_name": "Mana",
        "venue_abbreviated_name": "Mana",
        "doi": "10.1590/s0104-93131996000200002",
        "authors": "Tânia Stolze Lima",
        "authors_count": 1,
        "open_access": true,
        "shared_count": 91
      }
    ]
  },
  "meta": {
    "query_time_ms": 17,
    "source": "related_works",
    "request": { "method": "GET", "path": "/works/2724973/related?limit=1" }
  }
}
```

### Fields

| field (dot-path) | type | notes |
|---|---|---|
| `data.work_id` | integer | Path id. |
| `data.basis` | string \| null | `co_citation` or `shared_references`; `null` when the list is empty or degraded. |
| `data.related_works[]` | array \| null | Best match first. `[]` = neither rule found 3 works (about 60% of the corpus). `null` = not computed, see below. |
| `.work_id` | integer | Link to `/works/{work_id}`. Never the work itself, never repeated. |
| `.title` / `.type` / `.publication_year` / `.venue_name` / `.venue_abbreviated_name` / `.doi` / `.open_access` | mixed | From the related work's shown publication, as on `/citations`. |
| `.authors` | string \| null | First 3 contributors, joined by `"; "`, as in the `citations` rows of `/works/{id}`. |
| `.authors_count` | integer | Distinct contributors (persons), so a client can tell that `authors` is cut. |
| `.shared_count` | integer | `co_citation`: citing works that cite both. `shared_references`: references in common. At least 2. |
| `meta.source` | string | `"related_works"`. |
| `meta.degraded_blocks` | string[] | `["related_works"]` when a rule exceeded its budget: `related_works` and `basis` are `null`, the response is not cached, and a retry can be complete. Do not show it as "no related works". |

Typical latency is a few milliseconds; ~0.15 s for the most cited works (measured 2026-12-19, warm).

---

## `GET /works/{id}/network`

Bounded citation-network graph around a central work: BFS over **RESOLVED** edges in both directions (references and citations) up to `depth` levels. No pagination.

### Query parameters

| param | type | default | bounds | effect |
|---|---|---|---|---|
| `depth` | integer | 1 | 1..3 | BFS levels; out of range → 400. |

Caps: at most **100 edges**, ~120 nodes, 200 rows per direction per level. A work with 100 or more resolved edges fills the edge cap at depth 1, so `depth=2`/`3` return the same graph (measured 2026-10-14: `7539537` → 101 nodes / 100 edges / `max_depth: 1` at every depth). `22519667` → 48 nodes / 47 edges at depth 1, 98 nodes / 100 edges / `max_depth: 2` at depth 2.

### Example response (`/works/22519667/network`, measured 2026-10-14; maps trimmed)

```json
{
  "status": "success",
  "data": {
    "central_work_id": 22519667,
    "network_depth": 1,
    "nodes": {
      "22519667": { "id": 22519667, "title": "Theological Possibilities and the Anthropology of Eastern Orthodox Christianity", "year": 2026, "is_central": true },
      "2689413": { "id": 2689413, "title": "The Book of Jerry Falwell", "year": 2018, "is_central": false }
    },
    "edges": [
      { "source": 22519667, "target": 2689413, "depth": 1, "citation_type": null, "source_year": 2026, "target_year": 2018 }
    ],
    "network_stats": { "total_nodes": 48, "total_edges": 47, "max_depth": 1 }
  },
  "meta": {
    "query_time_ms": 3,
    "source": "network_analysis",
    "complexity": { "total_nodes": 48, "total_edges": 47, "max_depth": 1 },
    "request": { "method": "GET", "path": "/works/22519667/network" }
  }
}
```

### Fields

| field (dot-path) | type | notes |
|---|---|---|
| `data.central_work_id` | integer | The path id. |
| `data.network_depth` | integer | The requested `depth` (see `max_depth` for the level actually reached). |
| `data.nodes` | object (map) | **Keyed by work-id string**, not an array; includes the central node. |
| `data.nodes.<id>.{id,title,year,is_central}` | mixed | `year` = earliest publication year; `is_central` only for the central work. |
| `data.edges[]` | array | Directed: `source` cites `target`. `{ source, target, depth, citation_type, source_year, target_year }`; `depth` = BFS level at which the edge was found; an untyped edge is `NEUTRAL`. |
| `data.network_stats.total_nodes` / `total_edges` | integer | Graph size. |
| `data.network_stats.max_depth` | integer | Deepest edge level present (`0` for an empty graph). |
| `meta.complexity` | object | Duplicate of `network_stats`. |

The graph is a sample, sparser than `/references` when references are unresolved; citation type lives on edges only.
