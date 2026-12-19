# API request: related works and citations by year

> **Done in this API on 2026-12-19; it reaches the app with the next deploy.** The contract now lives in [`domains/citations.md`](./domains/citations.md). Differences from the text below:
>
> - `/related` rows also carry `venue_abbreviated_name` and `authors_count`, as every citation row does.
> - The queries always rank 20 works and `limit` cuts the answer. With `LIMIT :limit` in the query, `limit=1` or `2` could never reach the minimum of 3 works.
> - A work that cites itself is not counted in either rule, so a `shared_count` can be lower by 1.
> - Over the statement budget the answer is 200 with `related_works: null`, `basis: null` and `meta.degraded_blocks: ["related_works"]`.
> - `citations_per_year` is `null` when the work has no publication year, and `citations_by_year` then has no lower bound.
> - `highly_cited` was removed. `citation_velocity` now answers `current` when the latest citation is dated next year.

Changes the work page needs from the Ethnos API. They are carried out in the API repository (`ethnos-api`), not here. This file is removed once the app uses them.

| # | Change | Kind | What it gives the work page |
|---|---|---|---|
| 1 | `GET /works/{id}/related` | New endpoint | A Related tab |
| 2 | `temporal_metrics.citations_by_year` in `GET /works/{id}/metrics` | New field | Citations by year for works with 100 or more citing works |
| 3 | `first_citation_year`, `citation_span_years`, `citations_per_year`, `highly_cited` in the same response | Correction | Nothing visible; they are wrong for every other consumer and in the work's JSON export |

The three are independent. Request 1 matters most. No schema change or new index is needed: the queries below use `idx_ref_cited_cover` and `uq_reference`.

## 1. `GET /works/{id}/related`

Works a reader of this one is likely to want, from the citation graph, under two rules tried in order:

1. **`co_citation`**: works cited together with this one, by at least 2 of the same citing works.
2. **`shared_references`**: works that cite at least 2 of the same works as this one. It serves recent and uncited works, which have no co-citations.

The first rule that returns 3 works or more is used alone; the two are never mixed. If neither does, the list is empty.

### Contract

Public. The path id is validated as on `/works/{id}/citations` (malformed id 400, unknown work 404). One optional parameter, `limit`, 1 to 20, default 10. There is no pagination: the list is a short ranking, not a listing.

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
        "doi": "10.1590/s0104-93131996000200002",
        "authors": "Tânia Stolze Lima",
        "open_access": true,
        "shared_count": 91
      }
    ]
  },
  "meta": { "source": "related_works" }
}
```

- `basis` is `co_citation`, `shared_references` or `null` (empty list). The app words the tab's introduction from it.
- `shared_count` is the number of works that cite both, or of references in common.
- The row has the fields of the embedded `citations.cited_by` rows of `/works/{id}`, with `authors` as a string of names, so that the app shows it with the list component it already has. The paged `/citations` rows carry only `authors_count`, which is not enough here.
- `related_works` keeps the order of the query. A related work without a publication is left out.

### Queries

Co-citation. The division by the square root of a work's own citations keeps the works everybody cites from heading every list.

```sql
SELECT c.work_id, c.shared
FROM (
  SELECT r.cited_work_id AS work_id, COUNT(DISTINCT r.citing_work_id) AS shared
  FROM (
    SELECT DISTINCT citing_work_id
    FROM work_references
    WHERE cited_work_id = :id
    ORDER BY citing_work_id DESC
    LIMIT 500
  ) citing
  JOIN work_references r ON r.citing_work_id = citing.citing_work_id
  WHERE r.cited_work_id IS NOT NULL AND r.cited_work_id <> :id
  GROUP BY r.cited_work_id
  HAVING shared >= 2
  ORDER BY shared DESC, work_id DESC
  LIMIT 100
) c
ORDER BY c.shared / SQRT((SELECT COUNT(*) FROM work_references t WHERE t.cited_work_id = c.work_id)) DESC,
         c.work_id DESC
LIMIT :limit
```

Shared references. References cited more than 500 times say little about a subject and are the expensive ones, so they are skipped.

```sql
SELECT r.citing_work_id AS work_id, COUNT(DISTINCT r.cited_work_id) AS shared
FROM (
  SELECT own.cited_work_id
  FROM (
    SELECT DISTINCT cited_work_id
    FROM work_references
    WHERE citing_work_id = :id AND cited_work_id IS NOT NULL
  ) own
  WHERE (SELECT COUNT(*) FROM work_references t WHERE t.cited_work_id = own.cited_work_id) <= 500
) refs
JOIN work_references r ON r.cited_work_id = refs.cited_work_id
WHERE r.citing_work_id <> :id
GROUP BY r.citing_work_id
HAVING shared >= 2
ORDER BY shared DESC, work_id DESC
LIMIT :limit
```

The limit of 500 citing works bounds the cost for the most cited works, whose list is therefore drawn from 500 of their citing works.

### Measured

Both queries ran against the `data` database, without hydration of the rows. Over 6,312 random works:

| | |
|---|---|
| Works with a list | 43% (26% by co-citation, 17% by shared references) |
| 99th percentile, both rules | 28 ms |
| Slowest | 108 ms |
| Co-citation on the 8 most cited works | 41 to 134 ms |

First results for three works:

| Work | Basis | First results |
|---|---|---|
| 2724973 *Os pronomes cosmológicos e o perspectivismo ameríndio* | `co_citation` | *O dois e seu múltiplo*, *A floresta de cristal*, *Chronically Unstable Bodies* |
| 2571931 *Egalitarian Societies* | `co_citation` | *Foragers' Pursuit of Individual Autonomy*, *Hunters and gatherers today and reconstruction of the past*, *Demand Sharing* |
| 24333048 *Cultural Heterogeneity Across 117 Societies* (uncited) | `shared_references` | *Four Decades of Challenges by Culture to Mainstream Psychology*, *Is It All About the Costs?…* |

### Accepted when

- The three works above return the basis and the first results shown, allowing for new citations.
- A work with no citations and no resolved references answers 200 with `basis: null` and an empty list; an unknown id answers 404.
- A query over its statement budget answers as degraded and is not cached; it never answers as an empty list.
- The work itself is never in its own list, and no work appears twice.

## 2. `temporal_metrics.citations_by_year`

The app counts citations by year from the rows embedded in `/works/{id}`. These stop at 100, so it shows no figure for works with 100 or more citing works, about 2.5% of the cited ones and those for which it says most.

```json
"temporal_metrics": {
  "citations_by_year": [ { "year": 1996, "count": 1 }, { "year": 1998, "count": 3 } ]
}
```

- Ascending by year, only years with citations; the app fills the gaps.
- Each citing work counts once, in the year of its earliest publication.
- Citing works with no year, or dated before the earliest publication of the cited work, are left out.
- `[]` without citations; `null` when the block is degraded, as the other temporal fields are.

```sql
SELECT citing.year, COUNT(*) AS count
FROM (
  SELECT r.citing_work_id, MIN(p.year) AS year
  FROM work_references r
  JOIN publications p ON p.work_id = r.citing_work_id AND p.year BETWEEN 1000 AND YEAR(CURDATE()) + 1
  WHERE r.cited_work_id = :id AND r.status = 'RESOLVED'
  GROUP BY r.citing_work_id
) citing
WHERE citing.year >= (SELECT MIN(year) FROM publications WHERE work_id = :id)
GROUP BY citing.year
ORDER BY citing.year
```

Measured at 60 ms for the most cited work (7539537, 44,373 citing works counted) and under 3 ms for 1,000 random works.

**Accepted when** work 2724973 starts in 1996, not in 1970, and work 7539537 returns a complete series starting in 2006.

## 3. Correct the derived metrics

`first_citation_year` is the minimum year of the citing works, so one misdated record sets it, and `citation_span_years` and `citations_per_year` follow. For 4.5% of cited works it is earlier than the work itself. Work 2724973, published in 1996, answers `first_citation_year: 1970`, `citation_span_years: 57` and `citations_per_year: 7.05`; counted from its publication the rate is about 13.

The rate also divides by the years since the first citation rather than since publication, so an old work cited once last year scores 1.0 a year. For 17% of cited works it is more than double the rate since publication.

- `first_citation_year`, `latest_citation_year` and `citation_span_years`: computed over the same citing works as `citations_by_year`.
- `citations_per_year`: citing works divided by `max(1, current year − publication_year)`.
- `impact_indicators.highly_cited`: remove it, or document it as deprecated. It is `total_citations_received > 100`, true for about 1 work in 100 whatever its age or field, and says "not highly cited" of all the others. The app no longer shows it.

## In the API repository

Each change also updates its OpenAPI operation, `documentation/domains/citations.md`, the unit and integration tests and, for a changed `/metrics` payload, the version in its cache key (`metrics:work:v2`).

## Then, in this repository

1. `loadWork` requests `/works/{id}/related` with the other two, and a failed request hides the tab rather than the page.
2. The work page gains a **Related** tab between References and Files, shown only when the list is not empty, with a line of text chosen by `basis`, in the three locales.
3. `WorkCitationYears` reads `citations_by_year`, and `countCitationsByYear` keeps only the filling of the gaps.
4. `CLAUDE.md` and the three about pages describe the new tab, and this file is removed.
