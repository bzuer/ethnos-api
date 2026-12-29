# Venues — journals, conferences, repositories, book series & source books

The venues domain exposes the venue-level entity: journals, conferences, repositories, book series, "source books", and other publishing outlets. All five endpoints are backed by the MariaDB base table `venues v LEFT JOIN organizations pub ON pub.id = v.publisher_id` (the publisher hydrates from `organizations`). Free-text search here is **MariaDB** — a substring `LIKE` over the venue name, abbreviation and ISSNs plus the publisher name, **not Manticore** (unlike [works](./works.md) and [persons](./persons.md)) and not the `ft_venues_search` FULLTEXT index (that one backs the `venue_name` filter on works/publications). Top subjects come from `venue_subjects + subjects`. Venues relate to [publications](./publications.md) (each publication carries a `venue_id`), to [works](./works.md) via `/venues/{id}/works`, and to [institutions](./institutions.md) via the publisher org.

Corpus scale (live, 2026-10-14): **359,932 venues** — `SOURCE_BOOK` 334,660 (~93%), `JOURNAL` 23,738, `REPOSITORY` 653, `BOOK_SERIES` 541, `CONFERENCE` 241, `OTHER` 99. Any type-filter UI must offer all six types, `SOURCE_BOOK` included.

Global response envelope, pagination (`page`/`limit` + `offset`/`limit`), rate-limiting, error codes, and boolean/date normalization are described once in [../00-conventions.md](../00-conventions.md) and are **not** repeated here. This chapter covers only what is venue-specific. All venue endpoints are public (no key required).

---

## `GET /venues`

Paginated list of venues. Default sort is `score DESC` (global ranking, most important venues first). Free-text term uses `search=` or its alias `q=` (a MariaDB `LIKE`). Backing table `venues LEFT JOIN organizations`. Browse is **activity-based**: only venues whose stored `works_count` is above zero are listed, as `/institutions` lists only organizations with `publication_count > 0`; every venue still resolves on `/venues/{id}`, and `/venues/statistics` reports the browsed population as `with_works`.

### Query parameters

| param | type | default | accepted values / bounds | effect |
|---|---|---|---|---|
| `limit` | integer | 20 | 1..100 | page size; an empty `limit=` is the default 20 |
| `page` | integer | 1 | ≥1 | 1-based page |
| `offset` | integer | 0 | ≥0 | alternative to `page`; served as given (no snapping) and echoed at `meta.pagination_extras.offset` (e.g. `offset=5&limit=2` → rows 6–7, `pagination.page` 3, echoed offset 5) |
| `type` | string | — | `JOURNAL`,`CONFERENCE`,`REPOSITORY`,`BOOK_SERIES`,`SOURCE_BOOK`,`OTHER` (case-insensitive) | filter by venue type; invalid value → 400. `SOURCE_BOOK` dominates the corpus |
| `search` / `q` | string | — | 1..200 chars | free-text substring; MariaDB `LIKE` over `name`, `abbreviated_name`, `issn`, `eissn`, publisher name. `%` and `_` match themselves (until 2026-12-29 `q=%` or `q=_` listed every venue). `q` is an alias (until 2026-12-17 it was silently ignored here); when both are sent, `search` wins unless it is empty. Echoed, trimmed, as `meta.filters.search`; a blank term is no filter |
| `sortBy` / `sort_by` | string | `score` | `name`,`type`,`id`,`score`,`ranking`,`works_count`,`cited_by_count`,`impact_factor`,`citescore`,`sjr`,`snip`,`h_index`,`i10_index`,`two_yr_mean_citedness`,`overton`,`female_share`,`coverage_start_year`,`coverage_end_year`,`oldest`,`newest`,`created_at`,`updated_at` | sort key; invalid → 400. `oldest`=alias of `coverage_start_year`, `newest`=alias of `coverage_end_year`, `ranking`=`score`. Rows with a NULL value on any nullable metric sort are pushed to the tail, and so are venues without a name on the `name` sort |
| `sortOrder` / `sort_order` | string | see effect | `ASC`,`DESC` (snake alias is upper-cased) | direction. Default when omitted: numeric/ranking fields → `DESC`; `id`,`name`,`type`,`coverage_start_year`,`oldest` → `ASC`; `coverage_end_year`,`newest` → `DESC` |

Every alias pair (`search`/`q`, `sortBy`/`sort_by`, `sortOrder`/`sort_order`, `country`/`country_code`, `language`/`lang`, `sjr_best_quartile`/`quartile`) reads the alias when the first name is absent **or empty**: `?search=&q=anthropology` searches for `anthropology` (until 2026-12-29 the empty `search` won and the whole listing came back).
| `coverage_from` | integer | — | ≥0 | keep venues whose `coverage_start_year` ≥ value |
| `coverage_to` | integer | — | ≥0 | keep venues whose `coverage_end_year` ≤ value |
| `coverage_start_from` / `coverage_start_to` | integer | — | ≥0 | inclusive bounds on `coverage_start_year` |
| `coverage_end_from` / `coverage_end_to` | integer | — | ≥0 | inclusive bounds on `coverage_end_year` |
| `active_in_year` | integer | — | ≥0 | keep venues whose range encloses the year (`start ≤ year ≤ end`) |
| `min_id` | integer | — | ≥1 | keyset helper — only venues with `id ≥ value` |
| `country` / `country_code` | string | — | ISO-2, upper-cased | venue country |
| `language` / `lang` | string | — | 2..3 chars, lower-cased | venue language (`venues.lang`) |
| `aggregation_type` | string | — | live values: `journal`, `bookseries`, `conferenceproceeding`, `tradejournal` | source aggregation label |
| `publisher_id` | integer | — | ≥1 | only venues published by this organization (`/institutions/{id}`) |
| `sjr_best_quartile` / `quartile` | string | — | `Q1`,`Q2`,`Q3`,`Q4` | best SJR subject quartile |
| `validation_status` | string | — | `PENDING`,`VALIDATED`,`NOT_FOUND`,`FAILED` | operator validation audit status |
| `open_access` | boolean | — | `true`/`false`/`1`/`0`/`yes`/`no` | fully-OA policy flag |
| `is_in_doaj` | boolean | — | idem | DOAJ indexing |
| `is_in_scielo` | boolean | — | idem | SciELO indexing |
| `is_indexed_in_scopus` | boolean | — | idem | Scopus indexing |
| `is_oa_diamond` | boolean | — | idem | diamond OA. `false` also matches rows where the flag is NULL |
| `has_issn` | boolean | — | idem | venue carries `issn` or `eissn` (serial surface) |
| `has_isbn13` | boolean | — | idem | venue carries `isbn13` — the identifier that matters for `SOURCE_BOOK` |
| `has_summary` | boolean | — | idem | venue carries a non-empty editorial `summary` |
| `works_min` / `works_max` | integer | — | ≥0 | inclusive bounds on `works_count` |
| `cited_by_min` / `cited_by_max` | integer | — | ≥0 | inclusive bounds on `cited_by_count` |
| `impact_factor_min` / `impact_factor_max` | number | — | ≥0 | inclusive bounds on `impact_factor`; NULL impact factors are excluded |
| `h_index_min` | integer | — | ≥0 | inclusive lower bound on `h_index` |
| `score_min` | number | — | any | inclusive lower bound on the ranking score (`venues.total_score`) |

Rows with NULL coverage years are always pushed to the tail regardless of sort direction. Every order ends with `total_score DESC, id ASC`: the default `score` (and `ranking`) sort is `total_score DESC, id ASC`, any other key is followed by `total_score DESC, id ASC`, and `sortBy=id` sorts by the id alone. The exception (since 2026-12-29) is a key that has an index, asked against the index's direction: `score`/`ranking` `ASC`, `cited_by_count` `ASC`, `coverage_end_year`/`newest` `ASC` and `coverage_start_year`/`oldest` `DESC` end with `total_score ASC, id ASC` reversed, i.e. `total_score ASC, id DESC`. That list is the exact reverse of the default-direction one (with NULL coverage years still at the end), so the index is read backwards instead of sorting the table. The order is therefore total and adjacent pages never repeat or skip a venue, although large groups share a score (46,175 venues at 5.000 and 25,751 at 8.000 on 2026-12-23). Since 2026-12-23, venues with the same score are listed by id; before, they were listed by name, which forced a scan of the whole table on every request (see *Performance*). `meta.sort` reports the effective `{by,order}`; `meta.filters` appears only when a filter is applied.

`meta.pagination_total_exact` is always present. It is `false` when the count exceeded its 2 s budget: `pagination.total` is then the number of venues in the corpus (467,581 on 2026-12-23), not the number that match, and the page is cached for 10 minutes at most (the lifetime of that estimate). A page that exceeds its 3.5 s budget is served empty with `meta.page_degraded: true` and a `meta.note`, and is not cached. Retry it, or use the default sort or a `type` filter, which are served from an index.

### Example requests

```
GET /venues?limit=20
GET /venues?type=JOURNAL&sortBy=impact_factor&sort_order=DESC&limit=20
GET /venues?search=Nature&limit=10
GET /venues?active_in_year=2010&coverage_from=1990&sortBy=works_count
GET /venues?type=SOURCE_BOOK&min_id=1000000&limit=50
GET /venues?sjr_best_quartile=Q1&sortBy=citescore&limit=20
GET /venues?type=SOURCE_BOOK&has_isbn13=true&limit=50
GET /venues?country=BR&language=pt&is_in_doaj=true&sortBy=works_count
GET /venues?publisher_id=986434&sortBy=impact_factor
GET /venues?is_oa_diamond=true&sortBy=cited_by_count
```

### Example response

```json
{
  "status": "success",
  "data": [
    {
      "id": 1012121,
      "_links": { "self": "/venues/1012121" },
      "name": "Annual Review of Anthropology",
      "abbreviated_name": "Annu. Rev. Anthropol.",
      "summary": "The Annual Review of Anthropology is a premier publication for the entire field of anthropology, including social and cultural anthropology. It publishes comprehensive review articles that are foundational to the discipline, making it a core venue",
      "summary_truncated": false,
      "type": "BOOK_SERIES",
      "aggregation_type": "bookseries",
      "country_code": "US",
      "language": "en",
      "homepage_url": "http://www.annualreviews.org/journal/anthro",
      "open_access": false,
      "coverage_start_year": 1972,
      "coverage_end_year": 2026,
      "first_publish_year": null,
      "works_count": 1230,
      "cited_by_count": 62126,
      "publisher": {
        "id": 2428364, "name": "Annual Reviews Inc.", "type": "PUBLISHER", "country_code": "US",
        "url": null,
        "identifiers": { "ror_id": null, "grid_id": null, "wikidata_id": null, "openalex_id": null },
        "_links": { "self": "/institutions/2428364" }
      },
      "identifiers": {
        "issn": "0084-6570", "eissn": "1545-4290", "isbn13": null, "scopus_id": "68623",
        "wikidata_id": "Q4769665", "openalex_id": "S195167216", "scielo_id": null,
        "mag_id": "195167216", "openlibrary_work": null, "mohrsiebeck_category_id": null
      },
      "indexing": {
        "is_in_doaj": false, "is_in_scielo": false, "is_indexed_in_scopus": true, "is_oa_diamond": false,
        "validation_status": "VALIDATED"
      },
      "metrics": {
        "impact_factor": 4.163, "citescore": 6.4, "sjr": 1.341, "sjr_best_quartile": "Q1", "snip": 4.007,
        "h_index": 114, "i10_index": 768, "two_yr_mean_citedness": 0.2903, "overton": 0, "female_share": 63.16
      },
      "ranking": {
        "score": 25.006,
        "components": { "subject": 10, "oa": 0, "impact": 5.006, "llm": 10 },
        "llm": { "relevance": 5, "justification": "The Annual Review of Anthropology is a premier publication ..." }
      },
      "subjects": [
        { "subject_id": 2537289, "term": "Anthropology", "score": 1, "vocabulary": "SCImago", "lang": "en" }
      ]
    }
  ],
  "pagination": { "page": 1, "limit": 2, "total": 359932, "totalPages": 179966, "hasNext": true, "hasPrev": false },
  "meta": {
    "source": "venues",
    "sort": { "by": "score", "order": "DESC" },
    "filters": { "type": "JOURNAL" },
    "includes": { "identifiers": true, "indexing": true, "metrics": true, "ranking": true, "subjects": true },
    "request": { "method": "GET", "path": "/venues?limit=2" },
    "pagination_extras": { "offset": 0 }
  }
}
```

The `subjects[]` array is trimmed above; **list rows carry up to 5 subjects**. `meta.filters` is present only when a filter (e.g. `type`) was supplied.

### Fields (list item — this is the base venue shape reused by `/venues/search` and, extended, by `/venues/{id}`)

| field (dot-path) | type | notes |
|---|---|---|
| `id` | integer | venue id |
| `_links.self` | string | `/venues/{id}` |
| `name` | string\|null | official venue name |
| `abbreviated_name` | string\|null | short name; always paired with `name` |
| `summary` | string\|null | editorial presentation of the venue (`venues.summary`); on listings it is whitespace-collapsed and cut at **500 chars** on a word boundary with a trailing `…`. Null when the venue has none (~60% of venues carry one) |
| `summary_truncated` | boolean | `true` when `summary` is an excerpt — fetch `/venues/{id}` for the full text. Always `false` on the detail endpoint |
| `type` | string\|null | `JOURNAL`\|`CONFERENCE`\|`REPOSITORY`\|`BOOK_SERIES`\|`SOURCE_BOOK`\|`OTHER` |
| `aggregation_type` | string\|null | free label, e.g. `journal`, `bookseries` |
| `country_code` | string\|null | ISO-2 |
| `language` | string\|null | ISO 639-1 (from `venues.lang`) |
| `homepage_url` | string\|null | |
| `open_access` | boolean\|null | fully-OA policy flag |
| `coverage_start_year` | integer\|null | first covered year |
| `coverage_end_year` | integer\|null | last covered year; **can hold a future/garbage year** (e.g. 2028/2029) — validate on display |
| `first_publish_year` | integer\|null | the catalogue's first publish year (`venues.first_publish_year`, exposed since 2026-12-29); set on 369,711 `SOURCE_BOOK` venues, null on every other venue |
| `works_count` | integer | stored count; defaults 0 |
| `cited_by_count` | integer | stored count; defaults 0 |
| `publisher` | object\|null | publishing organization; null when none linked |
| `publisher.id` / `.name` / `.type` / `.country_code` | | core publisher fields |
| `publisher.url` | string\|null | publisher homepage |
| `publisher.identifiers` | object | `{ror_id, grid_id, wikidata_id, openalex_id}` from the `organizations` row |
| `publisher._links.self` | string\|null | `/institutions/{publisher_id}` — follow for the full organization |
| `identifiers.issn` | string\|null | |
| `identifiers.eissn` | string\|null | electronic ISSN |
| `identifiers.isbn13` | string\|null | **ISBN-13 of the book/monographic venue — populated on ~297k venues (92%), the primary identifier for `SOURCE_BOOK`** |
| `identifiers.scopus_id` | string\|null | |
| `identifiers.wikidata_id` | string\|null | |
| `identifiers.openalex_id` | string\|null | |
| `identifiers.scielo_id` | string\|null | column exists but is empty corpus-wide (always null today) |
| `identifiers.mag_id` | string\|null | legacy Microsoft Academic Graph id (~12.5k venues) |
| `identifiers.openlibrary_work` | string\|null | **OpenLibrary work key (`OL…W`) — populated on ~239k venues (74%)** |
| `identifiers.mohrsiebeck_category_id` | integer\|null | Mohr Siebeck catalogue category id — set on the 183 `BOOK_SERIES` venues ingested from the Mohr Siebeck catalogue, null elsewhere |
| `indexing.is_in_doaj` | boolean\|null | |
| `indexing.is_in_scielo` | boolean\|null | |
| `indexing.is_indexed_in_scopus` | boolean\|null | |
| `indexing.is_oa_diamond` | boolean\|null | diamond OA — free for authors and readers (1,804 venues) |
| `indexing.validation_status` | string\|null | audit status, e.g. `VALIDATED`, `PENDING`, `NOT_FOUND`, `FAILED` |
| `metrics.impact_factor` | number\|null | |
| `metrics.citescore` | number\|null | |
| `metrics.sjr` | number\|null | SCImago Journal Rank |
| `metrics.sjr_best_quartile` | string\|null | `Q1`..`Q4`, best SJR subject quartile (~11.5k venues) |
| `metrics.snip` | number\|null | Source Normalized Impact per Paper |
| `metrics.h_index` | integer\|null | |
| `metrics.i10_index` | integer\|null | |
| `metrics.two_yr_mean_citedness` | number\|null | 2-year mean citedness |
| `metrics.overton` | integer\|null | Overton policy-document citations (~11.5k venues) |
| `metrics.female_share` | number\|null | share of female authorship, 0..100 (~11.5k venues) |
| `ranking.score` | number\|null | = `venues.total_score` = subject+oa+impact+llm (the four components sum exactly to this) |
| `ranking.components.subject` | number\|null | subject-relevance component |
| `ranking.components.oa` | number\|null | open-access component |
| `ranking.components.impact` | number\|null | blended bibliometric impact component (= `venues.impact_score`) |
| `ranking.components.llm` | number\|null | LLM-relevance component |
| `ranking.llm.relevance` | integer\|null | LLM relevance 0–5 |
| `ranking.llm.justification` | string\|null | LLM free-text rationale |
| `subjects[]` | array | top subjects; **≤5 on list rows** |
| `subjects[].subject_id` | integer\|null | |
| `subjects[].term` | string\|null | subject term |
| `subjects[].score` | number\|null | subject weight; null for vocabularies without scores (e.g. OpenAlex/Scopus rows) |
| `subjects[].vocabulary` | string\|null | e.g. `SCImago`, `OpenAlex`, `Scopus` |
| `subjects[].lang` | string\|null | ISO 639-1 |

Identifiers live only under `identifiers{}` — they are not duplicated at the top level.

Only four `venues` columns are withheld: the generated `name_dedup_key` (internal dedup key) and the operator ranking inputs `affiliation_score` / `citation_score` / `authorship_score`, which feed `sp_calculate_venue_ranking` and are `0.000` for every row today. Everything else the table stores is on this payload.

### Notes / caveats

- `pagination.total` on the unfiltered list is the number of venues with works (465,320 on 2026-12-23, equal to `/venues/statistics.with_works`). It is an exact `COUNT(*)` of `venues` under a 2 s budget, cached for an hour and shared by every page and sort with the same filters (see `meta.pagination_total_exact` above).
- The browse anchor reads the operator-maintained `works_count`. Since the operator fix of 2026-12-18 no venue without publications keeps a stale count (2,228 did before), so every listed venue opens on a non-empty `/venues/{id}/works`.
- `metrics.impact_factor` is the operator's local 10-year ratio (`fn_calculate_10yr_impact_factor`: citations received last year by the venue's works of the previous ten years, divided by the number of those works). Since 2026-12-18 it is `null` unless the venue is a `JOURNAL`, `CONFERENCE`, `REPOSITORY` or `BOOK_SERIES` with at least 50 citable works in that window: 7,445 venues carry one (max 39.597) and no `SOURCE_BOOK` does. Render `null` as "not available", not as 0.
- `coverage_end_year` comes from the publication years, so a mis-dated publication distorts it (one venue reported 2098 until 2026-12-18; the maximum is 2026 now) — do not trust it as a hard "still active" signal.
- `summary` is presentation copy, not searchable: `search=` / `q=` never match against it (there is no index on the column). It is safe to render as plain text on cards; when `summary_truncated` is `true`, link to `/venues/{id}` for the whole text.

---

## `GET /venues/search`

Dedicated venue search. Same MariaDB `LIKE` surface as `/venues?search=` but **requires `q`** and returns a search-flavoured `meta` (`source` + echoed `query`, no `sort`). Rows are fixed-ordered by `total_score DESC, id ASC` — there is no sort parameter.

### Query parameters

| param | type | default | accepted values / bounds | effect |
|---|---|---|---|---|
| `q` | string | — (**required**) | 1..200 chars | search term, trimmed; matched as a substring (`LIKE '%q%'`, with `%` and `_` matched literally) over `name`, `abbreviated_name`, `issn`, `eissn`, and the name of the venue's publisher. Missing/empty/blank → 400 |
| `type` | string | — | six venue types (as above, case-insensitive) | optional type filter |
| `limit` | integer | 20 | 1..100 | page size; empty → 20 |
| `page` | integer | 1 | ≥1 | 1-based page |
| `offset` | integer | 0 | ≥0 | items to skip; wins over `page` |

### Example requests

```
GET /venues/search?q=mana&limit=20
GET /venues/search?q=Nature&type=JOURNAL&limit=10
GET /venues/search?q=anthropology&offset=20&limit=20
```

### Example response

```json
{
  "status": "success",
  "data": [
    {
      "id": 1012128,
      "_links": { "self": "/venues/1012128" },
      "name": "Mana",
      "abbreviated_name": "Mana",
      "summary": "Mana is a Brazilian journal dedicated to social anthropology, publishing ethnographic and theoretical research with a strong regional and international readership",
      "summary_truncated": false,
      "type": "JOURNAL",
      "aggregation_type": "journal",
      "country_code": "BR",
      "language": "en",
      "homepage_url": "https://api.elsevier.com/content/serial/title/issn/0104-9313",
      "open_access": true,
      "coverage_start_year": 1996,
      "coverage_end_year": 2026,
      "first_publish_year": null,
      "works_count": 893,
      "cited_by_count": 6302,
      "publisher": {
        "id": 2903095, "name": "Universidade Federal do Rio de Janeiro", "type": "PUBLISHER", "country_code": "BR",
        "url": null,
        "identifiers": { "ror_id": null, "grid_id": null, "wikidata_id": null, "openalex_id": null },
        "_links": { "self": "/institutions/2903095" }
      },
      "identifiers": { "issn": "0104-9313", "eissn": "1678-4944", "isbn13": null, "scopus_id": "5100154602", "wikidata_id": "Q15759471", "openalex_id": "S4210222159", "scielo_id": null, "mag_id": "4210222159", "openlibrary_work": null, "mohrsiebeck_category_id": null },
      "indexing": { "is_in_doaj": true, "is_in_scielo": true, "is_indexed_in_scopus": true, "is_oa_diamond": true, "validation_status": "VALIDATED" },
      "metrics": { "impact_factor": 0.348, "citescore": 0.8, "sjr": 0.142, "sjr_best_quartile": "Q3", "snip": 0.844, "h_index": 34, "i10_index": 136, "two_yr_mean_citedness": 0, "overton": 0, "female_share": 0 },
      "ranking": { "score": 21.332, "components": { "subject": 10, "oa": 0.05, "impact": 1.282, "llm": 10 }, "llm": { "relevance": 5, "justification": "Mana is a prominent Brazilian journal ..." } },
      "subjects": [
        { "subject_id": 2537289, "term": "Anthropology", "score": 0.5, "vocabulary": "SCImago", "lang": "en" }
      ]
    }
  ],
  "pagination": { "page": 1, "limit": 1, "total": 1730, "totalPages": 1730, "hasNext": true, "hasPrev": false },
  "meta": {
    "source": "venues",
    "query": "mana",
    "includes": { "identifiers": true, "indexing": true, "metrics": true, "ranking": true, "subjects": true },
    "request": { "method": "GET", "path": "/venues/search?q=mana&limit=1" },
    "pagination_extras": { "offset": 0 }
  }
}
```

### Fields

Data rows are **identical** to the `/venues` list item shape (see the field table above), including the ≤5-subject cap. The only difference is in `meta`:

| field (dot-path) | type | notes |
|---|---|---|
| `meta.source` | string | `"venues"` |
| `meta.query` | string | echo of `q` |
| `meta.includes` | object | which blocks were embedded |
| `meta.pagination_extras.offset` | integer | echoed offset |
| `meta.pagination_total_exact` | boolean | `false` when `pagination.total` is an estimate (see `GET /venues`) |
| `meta.page_degraded` / `meta.note` | boolean / string | present only when the page exceeded its budget and was served empty |

There is **no** `meta.sort` here (fixed ordering).

### Notes / caveats

- This is an implementation alias of `/venues?search=` with the same LIKE surface, the same activity anchor (`works_count > 0`) and `total_score DESC, id ASC` ordering, differing only in that `q` is required and the search `meta` is restored (it forwards `pagination_total_exact`, `page_degraded` and `note`).
- 400 example (missing `q`): `{"status":"error","message":"Validation failed","code":"VALIDATION_ERROR","errors":[{"path":"q",...}]}`.

---

## `GET /venues/statistics`

Aggregate venue counts and metric summaries. Returns a **single flat object** (no `by_type` nesting, no pagination). One full scan of `venues` (~0.65 s uncached), cached 24 h under `venues:statistics:v7`.

### Query parameters

None.

### Example request

```
GET /venues/statistics
```

### Example response

```json
{
  "status": "success",
  "data": {
    "total_venues": 322912,
    "journals": 24115,
    "conferences": 242,
    "repositories": 644,
    "book_series": 283,
    "source_books": 297506,
    "other": 122,
    "with_impact_factor": 134788,
    "with_summary": 192579,
    "avg_impact_factor": 1.184905,
    "max_impact_factor": 625,
    "min_impact_factor": 0,
    "indexed_in_doaj": 5317,
    "indexed_in_scielo": 1,
    "indexed_in_scopus": 12955,
    "open_access": 8816,
    "oa_diamond": 1804,
    "sjr_quartiles": { "Q1": 5102, "Q2": 2972, "Q3": 2011, "Q4": 1392 },
    "identifier_coverage": {
      "issn": 22361,
      "isbn13": 297564,
      "openlibrary_work": 239071,
      "openalex_id": 23161,
      "scopus_id": 12954,
      "wikidata_id": 14198
    },
    "with_publisher": 315858,
    "avg_global_ranking_score": 12.6156052
  },
  "meta": { "request": { "method": "GET", "path": "/venues/statistics" } }
}
```

### Fields

| field (dot-path) | type | notes |
|---|---|---|
| `total_venues` | integer | full corpus count |
| `with_works` | integer | venues whose stored `works_count` is above zero — the population `/venues` and `/venues/search` browse |
| `journals` | integer | count of `type = JOURNAL` |
| `conferences` | integer | `CONFERENCE` |
| `repositories` | integer | `REPOSITORY` |
| `book_series` | integer | `BOOK_SERIES` |
| `source_books` | integer | `SOURCE_BOOK` (dominant, ~87%) |
| `other` | integer | `OTHER` |
| `with_impact_factor` | integer | venues carrying a non-null impact factor |
| `with_summary` | integer | venues carrying a non-empty editorial `summary` |
| `open_access` | integer | venues flagged fully open access |
| `oa_diamond` | integer | diamond-OA venues (free for authors and readers) |
| `sjr_quartiles.Q1`..`Q4` | integer | venue count per best SJR quartile |
| `identifier_coverage.issn` | integer | venues with `issn` **or** `eissn` |
| `identifier_coverage.isbn13` | integer | venues with an ISBN-13 (dominant — `SOURCE_BOOK` is ~92% of the corpus) |
| `identifier_coverage.openlibrary_work` | integer | venues with an OpenLibrary work key |
| `identifier_coverage.openalex_id` / `.scopus_id` / `.wikidata_id` | integer | coverage of each external id |
| `with_publisher` | integer | venues linked to a publisher organization |
| `avg_impact_factor` | number | mean impact factor across venues that have one |
| `max_impact_factor` | number | maximum IF observed |
| `min_impact_factor` | number | minimum IF observed |
| `indexed_in_doaj` | integer | count with `is_in_doaj = true` |
| `indexed_in_scielo` | integer | count with `is_in_scielo = true` (currently 1) |
| `indexed_in_scopus` | integer | count with `is_indexed_in_scopus = true` |
| `avg_global_ranking_score` | number | mean of `venues.total_score` |

### Notes / caveats

- The six type counts sum to `total_venues`. Good for a corpus-overview dashboard tile.
- `indexed_in_scielo = 1` reflects the current base-table state, not a bug.

---

## `GET /venues/{id}`

Full venue detail. Returns the base venue shape **plus** timestamps, the always-present `publication_summary` and `top_publications`, and up to four heavier embedded blocks, each individually toggleable. Existence-guarded (404 for unknown ids). Every count it derives is **per work**, not per publication row: on 2026-12-17, 3,403 venues held at least one work through two or more publications (79,195 extra rows in all, e.g. Annual Review of Anthropology: 1,349 works, 1,505 publications).

### Path parameters

| param | type | notes |
|---|---|---|
| `id` | integer (≥1) | venue id; non-numeric or unknown → 404 `NOT_FOUND` |

### Query parameters

| param | type | default | accepted values | effect |
|---|---|---|---|---|
| `include_subjects` | boolean | true | true/false | embed the top subjects (≤10 on detail) |
| `include_yearly` | boolean | true | true/false | emit `yearly_stats[]`; `publication_summary` (including its `publication_trend`) is computed either way |
| `include_top_authors` | boolean | true | true/false | embed `top_authors[]` |
| `include_recent_works` | boolean | true | true/false | embed `recent_works[]` |

Booleans follow the shared normalization in [../00-conventions.md](../00-conventions.md). `top_publications[]` has **no** include flag — it is always present (possibly empty). `publication_summary` is always present and never depends on `include_yearly` (until 2026-12-17 it was derived from `yearly_stats`, so `include_yearly=false` — what the frontend sends — reported `total_works_count: 0`).

### Example requests

```
GET /venues/1012121
GET /venues/1012121?include_recent_works=false&include_yearly=false
GET /venues/1012128?include_top_authors=false
```

### Example response (trimmed — arrays cut to one element)

```json
{
  "status": "success",
  "data": {
    "id": 1012121,
    "_links": { "self": "/venues/1012121" },
    "name": "Annual Review of Anthropology",
    "abbreviated_name": "Annu. Rev. Anthropol.",
    "summary": "The Annual Review of Anthropology is a premier publication for the entire field of anthropology, including social and cultural anthropology. It publishes comprehensive review articles that are foundational to the discipline, making it a core venue for the field.",
    "summary_truncated": false,
    "type": "BOOK_SERIES",
    "aggregation_type": "bookseries",
    "country_code": "US",
    "language": "en",
    "homepage_url": "http://www.annualreviews.org/journal/anthro",
    "open_access": false,
    "coverage_start_year": 1972,
    "coverage_end_year": 2026,
    "first_publish_year": null,
    "works_count": 1230,
    "cited_by_count": 62126,
    "publisher": {
      "id": 2428364, "name": "Annual Reviews Inc.", "type": "PUBLISHER", "country_code": "US",
      "url": null,
      "identifiers": { "ror_id": null, "grid_id": null, "wikidata_id": null, "openalex_id": null },
      "_links": { "self": "/institutions/2428364" }
    },
    "identifiers": { "issn": "0084-6570", "eissn": "1545-4290", "isbn13": null, "scopus_id": "68623", "wikidata_id": "Q4769665", "openalex_id": "S195167216", "scielo_id": null, "mag_id": "195167216", "openlibrary_work": null, "mohrsiebeck_category_id": null },
    "indexing": { "is_in_doaj": false, "is_in_scielo": false, "is_indexed_in_scopus": true, "is_oa_diamond": false, "validation_status": "VALIDATED" },
    "metrics": { "impact_factor": 4.163, "citescore": 6.4, "sjr": 1.341, "sjr_best_quartile": "Q1", "snip": 4.007, "h_index": 114, "i10_index": 768, "two_yr_mean_citedness": 0.2903, "overton": 0, "female_share": 63.16 },
    "ranking": { "score": 25.006, "components": { "subject": 10, "oa": 0, "impact": 5.006, "llm": 10 }, "llm": { "relevance": 5, "justification": "The Annual Review of Anthropology is a premier publication ..." } },

    "created_at": "2025-08-15T01:08:49.000Z",
    "updated_at": "2026-07-23T06:18:34.000Z",
    "last_validated_at": "2026-07-23T05:19:35.000Z",
    "summary_updated_at": "2026-07-23T06:18:34.000Z",

    "publication_summary": {
      "first_publication_year": 1972,
      "latest_publication_year": 2026,
      "total_works_count": 1349,
      "total_publications_count": 1505,
      "open_access_works_count": 96,
      "open_access_percentage": 7.1,
      "publication_trend": [ { "year": 2026, "works_count": 31, "oa_works_count": 5 } ]
    },

    "subjects": [
      { "subject_id": 2537289, "term": "Anthropology", "score": 1, "vocabulary": "SCImago", "lang": "en" }
    ],

    "yearly_stats": [
      { "year": 2026, "works_count": 31, "publications_count": 31, "oa_works_count": 5, "cited_by_count": 0 }
    ],

    "top_authors": [
      { "person_id": 3617945, "name": "Don Brenneis", "works_count": 15, "best_position": 1, "is_corresponding": false }
    ],

    "top_publications": [
      { "publication_id": 821908, "work_id": 2296484, "title": "Migrant \"Illegality\" and Deportability in Everyday Life", "publication_year": 2002, "doi": "10.1146/annurev.anthro.31.040402.085432", "open_access": false, "citation_count": 1505, "venue_publications_count": 1 }
    ],

    "recent_works": [
      {
        "id": 20149810,
        "publication_id": 1125239489,
        "venue_publications_count": 1,
        "title": "Channels",
        "subtitle": null,
        "abstract": "Channels are often treated as basic conditions ...",
        "type": "ARTICLE",
        "language": "en",
        "publication_year": 2026,
        "volume": null,
        "issue": null,
        "pages": null,
        "doi": "10.1146/annurev-anthro-041524-022740",
        "open_access": false,
        "peer_reviewed": true,
        "publication_date": "2026-06-18T00:00:00.000Z",
        "author_count": 1,
        "authors": [ { "person_id": 3621918, "name": "Alaina Lemon", "role": "AUTHOR", "position": 1, "is_corresponding": true } ]
      }
    ]
  },
  "meta": {
    "includes": { "identifiers": true, "indexing": true, "metrics": true, "ranking": true, "subjects": true, "yearly_stats": true, "top_authors": true, "recent_works": true },
    "request": { "method": "GET", "path": "/venues/1012121" }
  }
}
```

In the live payload `subjects[]` holds up to 10 rows, `yearly_stats[]` and `publication_summary.publication_trend[]` hold one row per covered year (55 in this example), `top_authors[]` and `top_publications[]` hold up to 10 rows, and `recent_works[]` holds the most recent ~10 works.

### Fields — base block

Everything in the `/venues` list-item table above applies unchanged (same `identifiers`/`indexing`/`metrics`/`ranking`/`publisher`), except `subjects[]` is capped at **10** (vs 5 on list) and `summary` carries the **complete** stored text (no 500-char cut, so `summary_truncated` is always `false`). Summaries run ~880 chars on average and can exceed 30 kB on the longest book records — size the layout for a variable-length block.

### Fields — detail-only blocks

| field (dot-path) | type | notes |
|---|---|---|
| `created_at` | string(ISO)\|null | row creation |
| `updated_at` | string(ISO)\|null | last row update |
| `last_validated_at` | string(ISO)\|null | last validation audit |
| `summary_updated_at` | string(ISO)\|null | when the denormalized summary was refreshed |
| **`publication_summary`** | object | derived from the venue's publications on every request (always present, whatever the include flags); `null` counts mean it could not be computed (`meta.degraded_blocks` then names it) |
| `publication_summary.first_publication_year` | integer\|null | `MIN(publications.year)` in the venue; null when it has no dated publication (no fallback to the stored coverage years, which `coverage_start_year` already exposes) |
| `publication_summary.latest_publication_year` | integer\|null | `MAX(publications.year)` in the venue |
| `publication_summary.total_works_count` | integer\|null | distinct works with at least one publication in the venue; equals the stored `works_count` whenever the operator counters are current, and equals the unfiltered `/venues/{id}/works` total |
| `publication_summary.total_publications_count` | integer\|null | publication rows in the venue; above `total_works_count` when works carry several publications there |
| `publication_summary.open_access_works_count` | integer\|null | distinct works with at least one open-access publication in the venue |
| `publication_summary.open_access_percentage` | number\|null | 0–100, one decimal, over `total_works_count`; null when the venue has no works |
| `publication_summary.publication_trend[]` | array | `{year, works_count, oa_works_count}` per year (distinct works), newest-first |
| `publication_summary.publication_trend[].year` | integer\|null | |
| `publication_summary.publication_trend[].works_count` | integer | |
| `publication_summary.publication_trend[].oa_works_count` | integer | |
| **`yearly_stats[]`** | array | gated by `include_yearly`; one row per covered year, newest-first. A work with publications in two years counts in both, so the yearly works do not sum to `total_works_count` |
| `yearly_stats[].year` | integer\|null | |
| `yearly_stats[].works_count` | integer | distinct works with a publication in the venue that year |
| `yearly_stats[].publications_count` | integer | publication rows that year |
| `yearly_stats[].oa_works_count` | integer | distinct works with an open-access publication that year |
| `yearly_stats[].cited_by_count` | integer | sum of the citation counts of that year's distinct works (each work once) |
| **`top_authors[]`** | array | gated by `include_top_authors`; up to 10, ordered by `works_count` DESC, `best_position` ASC (nulls last), `person_id` ASC |
| `top_authors[].person_id` | integer | → [persons](./persons.md) |
| `top_authors[].name` | string | |
| `top_authors[].works_count` | integer | **distinct** works this person contributed to in the venue — a second role on the same work, or a second publication of the same work in the venue, is not counted twice |
| `top_authors[].best_position` | integer\|null | best (lowest) position held as an `AUTHOR` in the venue; null when the person only edited or translated there. Positions are numbered per role, so an editor's position 1 no longer counts (until 2026-12-29 it did) |
| `top_authors[].is_corresponding` | boolean\|null | ever corresponding author here |
| **`top_publications[]`** | array | **no include flag**; always present (possibly empty); the 10 most cited **works** of the venue, one row each, ordered by citations DESC, latest year DESC, work id DESC |
| `top_publications[].publication_id` | integer | the work's shown publication in the venue → [publications](./publications.md) |
| `top_publications[].work_id` | integer | → [works](./works.md) |
| `top_publications[].title` | string | |
| `top_publications[].publication_year` | integer\|null | keyed `publication_year` |
| `top_publications[].doi` | string\|null | |
| `top_publications[].open_access` | boolean\|null | |
| `top_publications[].citation_count` | integer | the work's incoming citations |
| `top_publications[].venue_publications_count` | integer | publications of this work in the venue |
| **`recent_works[]`** | array | gated by `include_recent_works`; one row per work, ordered by latest publication year DESC, then work id DESC — exactly page 1 of `/venues/{id}/works` |
| `recent_works[].id` | integer | work id |
| `recent_works[].publication_id` | integer | the work's shown publication in the venue |
| `recent_works[].venue_publications_count` | integer | publications of this work in the venue |
| `recent_works[].title` | string\|null | |
| `recent_works[].subtitle` | string\|null | |
| `recent_works[].abstract` | string\|null | |
| `recent_works[].type` | string | publication type (`ARTICLE`, `BOOK`, …) |
| `recent_works[].language` | string\|null | |
| `recent_works[].publication_year` | integer\|null | keyed `publication_year` here (contrast `/venues/{id}/works` which keys `year`) |
| `recent_works[].volume` / `.issue` / `.pages` | string\|null | |
| `recent_works[].doi` | string\|null | |
| `recent_works[].open_access` | boolean\|null | |
| `recent_works[].peer_reviewed` | boolean\|null | |
| `recent_works[].publication_date` | string(ISO)\|null | |
| `recent_works[].author_count` | integer | exact number of distinct people on the work |
| `recent_works[].authors[]` | array | up to 100 rows `{person_id, name, role, position:int, is_corresponding:bool\|null}`, role rank then position |
| `meta.includes` | object | reflects the effective include flags (`identifiers`/`indexing`/`metrics`/`ranking`/`subjects`/`yearly_stats`/`top_authors`/`recent_works`) |
| `meta.degraded_blocks` | string[] | present only when a block failed within the statement budget and degraded to its empty value (`subjects`, `yearly_stats`, `publication_summary`, `top_authors`, `recent_works`, `top_publications`); such a response is not cached |

### Notes / caveats

- Unknown/oversized id → **404** `{"code":"NOT_FOUND","message":"Venue with ID {id} not found","meta":{"id":...}}`.
- `publication_summary.total_works_count` and the stored `works_count` agree whenever the operator counters are current (both are distinct works); they differ for the venues whose counters went stale (see the `/venues` notes) — the summary is the live figure.
- The stored `cited_by_count` counts each work's citations once since the operator fix of 2026-12-18 (Annual Review of Anthropology: 52,447; it was inflated to 60,955 before).
- `open_access_percentage` is null when the venue has no works — guard the division in the UI.
- Turn off unused heavy blocks (`include_yearly=false`, `include_recent_works=false`) to shrink payloads.

---

## `GET /venues/{id}/works`

Works published in the venue, **one row per work**. A work holding several publications in the venue (3,403 venues had such works on 2026-12-17) is listed once, showing one of its publications there among those matching the filters: the one with a DOI first, then the latest year, then the highest id; `venue_publications_count` says how many it holds. Until 2026-12-17 this listing returned one row per publication, so those works repeated and the total counted publications. Honours the standard work sort/citation-filter contract; filters match any publication of the work in the venue (`meta.match_mode = "any_publication"`). Rows use a **distinct venue-work shape** (not the generic Work schema) and — note — key the year as `year`, not `publication_year`. Existence-guarded.

### Path parameters

| param | type | notes |
|---|---|---|
| `id` | integer (≥1) | venue id; unknown → 404 `NOT_FOUND` |

### Query parameters

| param | type | default | accepted values / bounds | effect |
|---|---|---|---|---|
| `limit` | integer | 20 | 1..100 | page size; empty → 20 |
| `page` | integer | 1 | ≥1 | 1-based page |
| `offset` | integer | 0 | ≥0 | items to skip, wins over `page`; echoed at `meta.pagination_extras.offset` |
| `year` | integer | — | ≥1900 | exact publication-year filter; echoed at `meta.filters.year` |
| `year_from` | integer | — | ≥1000 | inclusive lower year bound |
| `year_to` | integer | — | ≥1000 | inclusive upper year bound |
| `cited_by_min` / `citation_count_min` | integer | — | ≥0 | keep works with `cited_by_count ≥ value` |
| `cited_by_max` / `citation_count_max` | integer | — | ≥0 | keep works with `cited_by_count ≤ value` |
| `sort_by` / `sortBy` | string | — | `cited_by_count`,`references_count`,`publication_year` (+ aliases `citation_count`=`cited_by_count`, `reference_count`=`references_count`, `year`=`publication_year`) | primary sort key |
| `sort_order` / `sortOrder` | string | `DESC` | `ASC`,`DESC` | direction |

The camelCase and `citation_count_*` aliases are read when the first name is absent or empty (`sort_by=&sortBy=cited_by_count` sorts by citations).

These are the shared citation/sort params documented in [../00-conventions.md](../00-conventions.md); this endpoint's specific enum is above. Default order when `sort_by` is omitted is most recent first: the work's latest publication year in the venue DESC, then work id DESC. An ascending year sort puts works without a year last. Every sort ends with the work id, so pages are stable.

### Example requests

```
GET /venues/1012121/works?limit=20
GET /venues/1012121/works?sort_by=cited_by_count&sort_order=DESC&limit=20
GET /venues/1012121/works?year_from=2000&year_to=2010&cited_by_min=100
GET /venues/1012121/works?year=2024
```

### Example response

```json
{
  "status": "success",
  "data": [
    {
      "id": 2296484,
      "publication_id": 821908,
      "venue_publications_count": 1,
      "title": "Migrant \"Illegality\" and Deportability in Everyday Life",
      "subtitle": null,
      "abstract": "This article strives to meet two challenges ...",
      "type": "ARTICLE",
      "language": "en",
      "year": 2002,
      "volume": "31",
      "issue": "1",
      "pages": "419-447",
      "doi": "10.1146/annurev.anthro.31.040402.085432",
      "open_access": false,
      "peer_reviewed": true,
      "publication_date": "2002-10-01T00:00:00.000Z",
      "cited_by_count": 1505,
      "references_count": 81,
      "author_count": 2,
      "authors": [
        { "person_id": 13960, "name": "N De Genova", "role": "AUTHOR", "position": 1, "is_corresponding": true },
        { "person_id": 169444, "name": "Nicholas P De Genova", "role": "AUTHOR", "position": 1, "is_corresponding": false }
      ]
    }
  ],
  "pagination": { "page": 1, "limit": 2, "total": 1349, "totalPages": 675, "hasNext": true, "hasPrev": false },
  "meta": {
    "match_mode": "any_publication",
    "request": { "method": "GET", "path": "/venues/1012121/works?limit=2&sort_by=cited_by_count" },
    "pagination_extras": { "offset": 0 }
  }
}
```

### Fields

| field (dot-path) | type | notes |
|---|---|---|
| `id` | integer | work id → [works](./works.md) |
| `publication_id` | integer | the work's shown publication in the venue among those matching the filters → [publications](./publications.md) |
| `venue_publications_count` | integer | publications of this work in the venue matching the filters (above 1 when the same work was ingested more than once) |
| `title` | string\|null | |
| `subtitle` | string\|null | |
| `abstract` | string\|null | |
| `type` | string | publication type (`ARTICLE`, `BOOK`, `CHAPTER`, …) |
| `language` | string\|null | ISO 639-1 |
| `year` | integer\|null | **publication year, keyed `year`** here (contrast `recent_works[].publication_year` on detail) |
| `volume` | string\|null | |
| `issue` | string\|null | |
| `pages` | string\|null | |
| `doi` | string\|null | |
| `open_access` | boolean\|null | |
| `peer_reviewed` | boolean\|null | |
| `publication_date` | string(ISO)\|null | |
| `cited_by_count` | integer | from `works.citation_count`. The `cited_by_*` filters and the citation/reference sorts run on the publication-level mirror (`publications.citation_count` / `reference_count`), which holds the same value for every row |
| `references_count` | integer | outgoing references |
| `author_count` | integer | exact number of distinct people on the work |
| `authors[]` | array | up to 100 rows per work, `{person_id:int, name:string, role:string, position:int, is_corresponding:bool\|null}`, ordered by role rank, position, person id — positions are 1-based per role, and distinct person records (name variants) can share a position |

### Notes / caveats

- `meta` carries `match_mode` (`any_publication`), `request` and `pagination_extras` (plus `filters.year` when `year` is set). There is **no** `meta.sort` here.
- Unknown venue id → 404 `NOT_FOUND` (existence guard runs before listing).
- Row shape differs from the generic Work schema — do not reuse a shared Work component blindly; in particular the year field name (`year`) differs from most other work surfaces.
- `pagination.total` is the exact number of distinct works matching the filters (`COUNT(DISTINCT work_id)`); unfiltered it equals `publication_summary.total_works_count` on the detail.

---

## Performance and database access

**Browse order and indexes (2026-12-23).** Production answered the uncached root `/venues` with 503 `REQUEST_TIMEOUT`. Every listing scanned the whole `venues` table twice, once for the page and once for the count: 467,581 rows and 417 MB, because `summary` is stored in the row. The default order (`total_score DESC, name ASC, id ASC`) and the `works_count > 0` anchor had no index. The scan took 0.23 s on the dev server and about 1 s on production when warm. Production was serving crawlers at about 43 requests a second with a load average of about 7 on 4 cores, so a cold scan exceeded the budget. Ties are now broken by id, so `idx_venues_total_score (total_score DESC)`, which carries the id, serves the default order and stops at the page. The count is cached for an hour and has its own 2 s budget.

| request (dev server, SQL time) | before | after |
|---|---|---|
| default page 1 | 0.23 s | 0.0002 s |
| default, offset 24,975 (frontend page 1000) | 0.78 s | 0.027 s |
| `type=JOURNAL`, default order | — | 0.0003 s |
| `sort_by=cited_by_count`, `newest`, `oldest` | 0.14 s | 0.14 s (table scan until the operator adds the indexes requested in `database/required_objects.sql`) |

**Sort indexes in both directions (2026-12-29).** The operator added `idx_venues_cited_by (cited_by_count DESC, total_score DESC)`, `idx_venues_coverage_end (coverage_end_year DESC, total_score DESC)` and `idx_venues_coverage_start (coverage_start_year, total_score DESC)` on 2026-12-29. They serve `cited_by_count` / `newest` `DESC` and `oldest` `ASC` as written. The reverse directions (`cited_by_count` `ASC`, `newest` `ASC`, `oldest` `DESC`, and `score` `ASC` on `idx_venues_total_score`) still scanned and sorted the table, so they now end with `total_score ASC, id DESC`: the same index read backwards, no filesort (checked with `EXPLAIN` for all twelve sort and direction pairs, and 48 pages, including the boundary between dated and undated venues, compared with a `ROW_NUMBER()` reference).

| request (dev server, SQL time, client start-up of ~0.02 s included) | before | after |
|---|---|---|
| `cited_by_count` `ASC`, page 1 | 0.15 s | 0.02 s |
| `newest` `ASC`, page 1 | 0.65 s | 0.02 s |
| `cited_by_count` `ASC`, offset 24,975 | 0.19 s | 0.04 s |
| `newest` `ASC`, offset 24,975 | 0.70 s | 0.06 s |

Measured on the development server (MariaDB master) on 2026-10-14, uncached first request through the full HTTP stack, before → after the 2026-10-14 query rework. No new index was needed; every access path below was already indexed.

| request | before | after | access path |
|---|---|---|---|
| `GET /venues?limit=20` (default `score` sort) | 0.97 s | 0.20 s | id-only selection (filesort of `total_score`, `name`, `id` over `venues`), then hydrate the page by primary key |
| `GET /venues?sortBy=id` | 0.70 s | 0.04 s | primary-key order, no filesort |
| `GET /venues?search=anthropology` | 0.75 s | 0.36 s | substring scan of `venues`; the publisher-name arm is a semi-join over the ~17k organizations venues actually reference (index scan of `idx_venues_publisher`), not a join to all 1.08M organizations |
| `GET /venues/1074172` (55,552 publications) | 4.91 s | 0.30 s | see the detail blocks below |
| `GET /venues/1012326` (24,764 publications) | 4.51 s, `recent_works` empty | 0.07 s | the old `recent_works` plan read 588k rows of `idx_publications_year` and hit the statement budget, so the block silently degraded to `[]` |
| `GET /venues/1074172/works?sort_by=cited_by_count` | 0.54 s | 0.06 s | publication-level citation mirror, sorted before the `works` join |
| `GET /venues/statistics` | 0.66 s | 0.67 s | one full scan of `venues`, cached 24 h |

Per-work reads (2026-12-17, measured on the dev server through the full stack, uncached instance): `/venues/{id}/works` groups the venue's publications by `work_id` (`ORDER BY` on `MAX(year)` / `MAX(citation_count)` / `MAX(reference_count)`, then `work_id`), hydrates the page's representative publications, works and authors by id, and counts `COUNT(DISTINCT work_id)` — 0.06–0.08 s on the largest venue (1074172, 51,530 works) for every sort and for page 500 at `limit=100`. The detail's distinct-work summary and per-year series cost 0.02–0.09 s each; `/venues/1074172` answers in 0.26 s.

Detail blocks: `top_authors` aggregates `publications ⋈ authorships` per person and keeps the top 10 **before** joining `persons` (it used to resolve a name for every authorship row of the venue — 3.1 s on the largest venue); `recent_works` orders by publication year then work id, which the `(venue_id, year, open_access)` index serves directly; `top_publications`, `yearly_stats` and the `/venues/{id}/works` count read the publication-level `citation_count` mirror and never touch `works` for sorting or counting.

