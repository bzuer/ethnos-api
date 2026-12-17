-- =============================================================================
-- Ethnos_API — required database objects (operator-side DDL contract)
-- =============================================================================
-- The API is strict consumer-only: it NEVER executes this file. This is the
-- single, canonical record of the schema changes the API needs from the
-- operator pipeline. It replaces the former per-request `calls/` log.
--
-- Workflow:
--   1. Operator reviews and applies the statements below against `data`.
--   2. Operator regenerates the schema snapshot:
--        mysqldump -d --routines --events --order-by-primary --single-transaction \
--          --compact --skip-comments --skip-tz-utc --default-character-set=utf8mb4 \
--          data > backups/data.schema.$(date +%Y-%m-%d).sql   (or run
--          scripts/maintenance/publications/regenerate_schema_dump.sh; give it an
--          explicit path such as data.schema.2026-10-14_00-40.sql to keep an
--          earlier same-day dump)
--   3. The API is updated to consult the new snapshot.
--
-- Statements are idempotent. Empty a section once the operator confirms it is
-- applied.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- PENDING (2026-07-22, P3): optional denormalization for expensive metric fields.
-- OPTIONAL — the API serves 0 for these without them. Apply only if wanted.
-- -----------------------------------------------------------------------------

-- (metrics) /metrics/venues.unique_authors and open_access_works are served as 0
--     (per-venue distinct-author / OA-publication counts are unbounded at request
--     time). These need operator-maintained denormalized venue-level columns
--     (unique_authors_count / open_access_works_count) refreshed on the stats
--     cadence. Left as 0 until provided; not blocking.

-- -----------------------------------------------------------------------------
-- PENDING (2026-12-17, /venues audit): venue counters that are never reset and
-- citations counted once per publication.
-- REQUIRED for /venues browse to be correct. Measured 2026-12-17 on the master:
--   * 2,228 venues have no publication left but keep their old works_count,
--     cited_by_count and coverage years (e.g. 1017006 "Revista Brasileira de
--     Saúde Materno Infantil": works_count 506, 0 publications; 1049633 peDOCS
--     682). 2,045 of them have total_score > 0, so they rank in /venues and open
--     on an empty works list.
--   * cited_by_count sums works.citation_count over works JOIN publications, so
--     a work with two publications in the venue is counted twice (3,403 venues
--     hold such works; 1012121 stores 60,955 against 52,447 per work).
-- Cause: sp_update_all_venue_stats and the venue block of
-- sp_update_core_statistics UPDATE venues through an INNER JOIN with the
-- per-venue aggregate (venues absent from it are skipped) and aggregate per
-- publication row. sp_update_venue_stats(p_venue_id) already does both right,
-- one venue at a time. The API browses venues with works_count > 0, so once the
-- counters are reset the orphaned venues leave /venues with no API change.
-- Apply the procedure below, make the same two changes to the venue block of
-- sp_update_core_statistics (aggregate per (venue_id, work_id) first; UPDATE
-- venues LEFT JOIN the aggregate with COALESCE(..., 0)), then
-- CALL sp_update_all_venue_stats(); and regenerate the snapshot.
-- -----------------------------------------------------------------------------

DELIMITER ;;
CREATE OR REPLACE DEFINER=`dev`@`%` PROCEDURE `sp_update_all_venue_stats`()
BEGIN
    DROP TEMPORARY TABLE IF EXISTS tmp_all_venue_stats;
    CREATE TEMPORARY TABLE tmp_all_venue_stats (
        venue_id INT PRIMARY KEY,
        works_count INT NOT NULL DEFAULT 0,
        cited_by_count INT NOT NULL DEFAULT 0,
        start_year SMALLINT DEFAULT NULL,
        end_year SMALLINT DEFAULT NULL
    ) ENGINE=InnoDB;

    INSERT INTO tmp_all_venue_stats (venue_id, works_count, cited_by_count, start_year, end_year)
    SELECT
        per_work.venue_id,
        COUNT(*),
        SUM(per_work.citation_count),
        MIN(per_work.min_year),
        MAX(per_work.max_year)
    FROM (
        SELECT
            p.venue_id,
            p.work_id,
            MAX(w.citation_count) AS citation_count,
            MIN(p.year) AS min_year,
            MAX(p.year) AS max_year
        FROM publications p
        JOIN works w ON w.id = p.work_id
        WHERE p.venue_id IS NOT NULL
        GROUP BY p.venue_id, p.work_id
    ) per_work
    GROUP BY per_work.venue_id;

    UPDATE venues v
    LEFT JOIN tmp_all_venue_stats t ON t.venue_id = v.id
    SET
        v.works_count = COALESCE(t.works_count, 0),
        v.cited_by_count = COALESCE(t.cited_by_count, 0),
        v.coverage_start_year = t.start_year,
        v.coverage_end_year = t.end_year;

    DROP TEMPORARY TABLE IF EXISTS tmp_all_venue_stats;
END ;;
DELIMITER ;

-- Data observations from the same audit (pipeline data, no DDL involved):
--   * a publication of venue 1633540 ("Stamped from the Beginning") is dated
--     2098, so the venue's coverage is 2098-2098 and it tops sortBy=newest;
--   * venue 1377281 (JOURNAL, openalex S4363604464) has a NULL name;
--   * venues.impact_factor is the local 10-year ratio of
--     fn_calculate_10yr_impact_factor; on a one-book SOURCE_BOOK it equals that
--     year's citations (up to 696), which dominates any cross-type IF ranking.

-- -----------------------------------------------------------------------------
-- PENDING (2026-12-17): redundant indexes added since the 2026-10-14 snapshot.
-- RECOMMENDED. Each duplicates an existing key exactly, so it only costs writes
-- and buffer pool; the planner already uses the original (verified with
-- EXPLAIN on /subjects/{id}/works, subject 341907).
--   * work_subjects.idx_ws_subject (subject_id, work_id) = idx_work_subjects_subject_work
--   * work_subjects.idx_ws_work (work_id) = prefix of the PRIMARY KEY (work_id, subject_id)
--   * subjects.idx_subjects_term (term) = idx_term
-- -----------------------------------------------------------------------------

ALTER TABLE work_subjects DROP INDEX IF EXISTS idx_ws_subject;
ALTER TABLE work_subjects DROP INDEX IF EXISTS idx_ws_work;
ALTER TABLE subjects DROP INDEX IF EXISTS idx_subjects_term;

-- -----------------------------------------------------------------------------
-- PENDING (2026-10-14, full API review): read-only database account.
-- RECOMMENDED. The API connects as `dev`, which holds GRANT ALL PRIVILEGES ON
-- *.* WITH GRANT OPTION on the replication master; the consumer-only contract is
-- enforced by convention alone. The operator should create a SELECT-only account
-- for the API (and the Manticore indexer source), set its password in
-- /etc/node-backend.env (DB_USER / DB_PASSWORD) and render the Manticore config
-- again. The statements need a secret, so they are described rather than listed:
--   CREATE USER 'ethnos_api_ro'@'localhost' IDENTIFIED BY '<secret>';
--   GRANT SELECT ON data.* TO 'ethnos_api_ro'@'localhost';

-- Audit result recorded for the next reader: no API endpoint needs a new index.
-- Every slow path found in the 2026-10-14 review (venue detail 4.9 s, works and
-- publications filter+sort 503s, collaboration rankings, signature search,
-- subject works) was a query-shape defect fixed API-side. A (total_score DESC,
-- name) index on venues would make the default /venues sort index-ordered, but
-- the narrow id-selection already answers in ~0.2 s uncached on a cached
-- listing, so it is not requested.

-- Previously applied (recorded in backups/data.schema.<date>.sql):
--   * Redundant-index cleanup, applied 2026-10-14: dropped venues.idx_eissn
--     (duplicated UNIQUE eissn), persons.idx_persons_preferred_name (duplicated
--     UNIQUE uq_preferred_name), persons.idx_family_name (prefix of
--     idx_persons_family_given), signatures.idx_signatures_signature and
--     signatures.idx_signature_search (duplicated UNIQUE uq_signature), and
--     work_subjects.idx_subject (prefix of idx_work_subjects_subject_work; its
--     index_merge intersection cost 3.7 s on subject 341907). Measured after:
--     /signatures/search for a term matching nothing 3.2 s -> 0.52 s (the count
--     now scans uq_signature index-only); every other affected endpoint unchanged
--     or faster.
--   * metrics_annual_summary (PK year; total_publications, unique_works,
--     open_access_count, articles, books, avg_citations, unique_organizations,
--     refreshed_at), refreshed on the stats cadence over publications. Applied
--     2026-07-23: 273 year rows populated with real unique_organizations and
--     avg_citations. /metrics/annual now reads it directly (single indexed read,
--     sub-second) with a transparent fallback to the live publications aggregation
--     when absent, and applies its own 1000..YEAR(CURDATE())+1 year clamp on read.
--     Note: works.download_count is universally unpopulated, so total_downloads is
--     NOT computed anywhere and was removed from the /metrics/annual response
--     (rather than served as a misleading 0).
--   * works.latest_publication_year + idx_works_latest_pub_year, maintained by
--     sp_refresh_works_publication_years.
--   * subjects.total_works (INT, denormalized COUNT(DISTINCT ws.work_id) per
--     subject) + idx_subjects_total_works, maintained by
--     sp_refresh_subjects_total_works_simple. Applied 2026-07-21: 168,815 of
--     169,159 subjects populated. Backs /subjects/statistics work-linkage stats
--     and the works_count on /subjects/{id}, /subjects/{id}/children,
--     /subjects/{id}/hierarchy without the 15.8M-row work_subjects join.
--   * idx_works_reference_count (works.reference_count), backing the indexed
--     ORDER BY on /works?sort_by=references_count. Applied 2026-07-21.
--   * publications.citation_count + publications.reference_count (INT, mirror of
--     the parent work's works.citation_count / reference_count) + idx_citation /
--     idx_reference, populated by sp_populate_references_counts. Applied 2026-07-22
--     (1.85M rows). Backs the index-friendly ORDER BY p.citation_count /
--     p.reference_count and the p.citation_count cited_by_min/max filter on
--     /publications, so those sorts/filters no longer join works or degrade.
