SELECT 'resolved_without_cited_work' AS check_name, COUNT(*) AS row_count
FROM work_references
WHERE status = 'RESOLVED'
  AND cited_work_id IS NULL
UNION ALL
SELECT 'works_rows', COUNT(*)
FROM works
UNION ALL
SELECT 'publications_rows', COUNT(*)
FROM publications
UNION ALL
SELECT 'files_rows', COUNT(*)
FROM files
UNION ALL
SELECT 'work_references_rows', COUNT(*)
FROM work_references
UNION ALL
SELECT 'authorships_rows', COUNT(*)
FROM authorships
UNION ALL
SELECT 'work_subjects_rows', COUNT(*)
FROM work_subjects
UNION ALL
SELECT 'venues_rows', COUNT(*)
FROM venues
UNION ALL
SELECT 'persons_rows', COUNT(*)
FROM persons
UNION ALL
SELECT 'organizations_rows', COUNT(*)
FROM organizations
UNION ALL
SELECT 'signatures_rows', COUNT(*)
FROM signatures
UNION ALL
SELECT 'subjects_rows', COUNT(*)
FROM subjects
UNION ALL
SELECT 'works_fulltext_gone',
       CASE WHEN COUNT(*) = 0 THEN 1 ELSE 0 END
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'works'
  AND INDEX_TYPE = 'FULLTEXT'
UNION ALL
SELECT 'ft_organizations_name_exists', COUNT(DISTINCT INDEX_NAME)
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'organizations'
  AND INDEX_NAME = 'ft_organizations_name'
UNION ALL
SELECT 'metrics_annual_summary_rows', COUNT(*)
FROM metrics_annual_summary
UNION ALL
SELECT 'ft_venues_search_exists', COUNT(DISTINCT INDEX_NAME)
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'venues'
  AND INDEX_NAME = 'ft_venues_search'
UNION ALL
SELECT 'persons_profile_hidden_exists', COUNT(*)
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'persons'
  AND COLUMN_NAME = 'profile_hidden'
UNION ALL
SELECT 'idx_persons_profile_hidden_exists', COUNT(DISTINCT INDEX_NAME)
FROM information_schema.STATISTICS
WHERE TABLE_SCHEMA = DATABASE()
  AND TABLE_NAME = 'persons'
  AND INDEX_NAME = 'idx_persons_profile_hidden';
