process.env.NODE_ENV = process.env.NODE_ENV === 'test' ? 'production' : (process.env.NODE_ENV || 'production');
process.env.PORT = process.env.PORT || '1210';

const { describe, test, after, before } = require('node:test');
const assert = require('node:assert/strict');

const BASE_URL = process.env.INTEGRATION_BASE_URL || `http://localhost:${process.env.PORT || '1210'}`;
const ACCESS_KEY = (
  process.env.INTEGRATION_ACCESS_KEY
  || process.env.API_KEY
  || process.env.INTERNAL_ACCESS_KEY
  || process.env.SECURITY_ACCESS_KEY
  || process.env.API_ACCESS_KEY
  || process.env.ETHNOS_API_KEY
  || process.env.ETHNOS_API_ACCESS_KEY
  || process.env.API_SECRET_KEY
  || process.env.ETHNOS_API_KEY_2
  || ''
);

const fetchJson = async (path, { headers = {} } = {}) => {
  const url = `${BASE_URL}${path}`;
  const started = Date.now();
  const res = await fetch(url, {
    headers: {
      accept: 'application/json',
      ...(ACCESS_KEY ? { 'x-access-key': ACCESS_KEY } : {}),
      ...headers
    }
  });
  const duration = Date.now() - started;
  let body = null;
  try {
    body = await res.json();
  } catch (_) {
    body = null;
  }
  return { status: res.status, body, duration, url };
};

const assertSuccess = (result, label) => {
  assert.equal(
    result.status,
    200,
    `${label} expected 200 but got ${result.status} (${result.duration}ms) body=${JSON.stringify(result.body).slice(0, 200)}`
  );
  assert.equal(result.body?.status, 'success', `${label} envelope must be success`);
  return result.body;
};

const fetchRaw = async (path, { headers = {} } = {}) => {
  const url = `${BASE_URL}${path}`;
  const res = await fetch(url, { headers: { accept: 'application/json', ...headers } });
  let body = null;
  try { body = await res.json(); } catch (_) { body = null; }
  return { status: res.status, body, url };
};

describe('Integration smoke (real DB)', () => {
  before(async () => {
    const health = await fetchJson('/health/liveness');
    if (health.status !== 200) {
      throw new Error(
        `Integration smoke requires a running API at ${BASE_URL}. Set INTEGRATION_BASE_URL to override. Received status ${health.status}.`
      );
    }
    if (!ACCESS_KEY) {
      throw new Error(
        'Integration smoke requires an access key. Set INTEGRATION_ACCESS_KEY (or any of API_KEY / INTERNAL_ACCESS_KEY / ETHNOS_API_KEY / ETHNOS_API_KEY_2).'
      );
    }
  });

  describe('Open access and optional key', () => {
    test('GET /works without key returns 200 (public access)', async () => {
      const result = await fetchRaw('/works?limit=1');
      assert.equal(result.status, 200, `expected 200, got ${result.status}`);
      assert.equal(result.body?.status, 'success');
    });

    test('GET /metrics/annual without key returns 200 (public access)', async () => {
      const result = await fetchRaw('/metrics/annual?limit=1');
      assert.equal(result.status, 200, `expected 200, got ${result.status}`);
      assert.equal(result.body?.status, 'success');
    });

    test('GET /dashboard/overview without key stays gated (401)', async () => {
      const result = await fetchRaw('/dashboard/overview');
      assert.equal(result.status, 401, `expected 401, got ${result.status}`);
      assert.equal(result.body?.code, 'UNAUTHORIZED');
    });

    test('GET /health/liveness stays public', async () => {
      const result = await fetchRaw('/health/liveness');
      assert.equal(result.status, 200);
      assert.equal(result.body?.status, 'success');
    });

    test('GET /docs.json stays public', async () => {
      const result = await fetchRaw('/docs.json');
      assert.equal(result.status, 200);
    });

    test('GET /metrics/annual with key returns 200', async () => {
      const body = assertSuccess(await fetchJson('/metrics/annual?limit=1'), 'metrics/annual with key');
      assert.ok(Array.isArray(body.data));
    });
  });

  describe('Core listings', () => {
    test('GET /works returns match_mode any_publication and exposes publication_id', async () => {
      const body = assertSuccess(await fetchJson('/works?limit=3'), 'GET /works');
      assert.ok(Array.isArray(body.data), 'data must be array');
      assert.equal(body.meta?.match_mode, 'any_publication');
      if (body.data.length > 0) {
        const work = body.data[0];
        assert.ok('publication_id' in work, 'work must expose publication_id');
        assert.ok('publications_count' in work, 'work must expose publications_count');
      }
    });

    test('GET /works fills the requested page with publication-bearing works', async () => {
      const limit = 50;
      const body = assertSuccess(await fetchJson(`/works?limit=${limit}`), 'GET /works?limit=50');
      assert.equal(body.data.length, limit, 'first page must fill to the requested limit');
      assert.ok(body.data.every((w) => w.publication_id), 'every listed work must carry a publication_id');
      assert.ok('pagination_total_exact' in (body.meta || {}), 'meta must surface pagination_total_exact');
    });

    test('GET /works enforces the 1..100 limit bound', async () => {
      const ok = assertSuccess(await fetchJson('/works?limit=100'), 'GET /works?limit=100');
      assert.equal(ok.data.length, 100, 'limit=100 must be accepted and fill');
      const tooBig = await fetchJson('/works?limit=101');
      assert.equal(tooBig.status, 400, 'limit=101 must be rejected');
      assert.equal(tooBig.body?.code, 'VALIDATION_ERROR');
    });

    test('GET /works/showcase fills to the requested limit', async () => {
      const limit = 50;
      const body = assertSuccess(await fetchJson(`/works/showcase?limit=${limit}`), 'GET /works/showcase?limit=50');
      assert.equal(body.data.length, limit, 'showcase first page must fill to the requested limit');
      assert.ok(body.data.every((w) => w.publication_id), 'every showcase work must carry a publication_id');
    });

    test('GET /search/works free-text q returns ranked matches', async () => {
      const body = assertSuccess(await fetchJson('/search/works?q=social&limit=5'), 'GET /search/works?q');
      assert.ok(Array.isArray(body.data), 'data must be array');
      assert.ok(body.pagination.total > 0, 'free-text q must return matches');
      assert.equal(body.meta?.search_type, 'fulltext');
      assert.equal(body.meta?.performance?.match_mode, 'any_publication');
      if (body.data.length > 0) {
        assert.ok('cited_by_count' in body.data[0], 'search result must expose cited_by_count');
      }
    });

    test('GET /search/works ranks an exact-title known item first', async () => {
      const title = 'Cultural Nationalism in Contemporary Japan';
      const body = assertSuccess(
        await fetchJson(`/search/works?q=${encodeURIComponent(title)}&limit=3`),
        'GET /search/works known item'
      );
      assert.equal(
        (body.data[0]?.title || '').toLowerCase(),
        title.toLowerCase(),
        `exact-title match must rank first, got ${JSON.stringify(body.data.map((w) => w.title))}`
      );
    });

    test('GET /search/works treats upper-case Manticore operator words as plain terms', async () => {
      for (const q of ['MAYBE', 'ritual PARAGRAPH myth', 'ZONE:h1 ritual']) {
        assertSuccess(await fetchJson(`/search/works?q=${encodeURIComponent(q)}&limit=1`), `GET /search/works?q=${q}`);
      }
    });

    test('GET /search/autocomplete completes the last term as a prefix', async () => {
      const body = assertSuccess(await fetchJson('/search/autocomplete?q=malinow&type=authors&limit=5'), 'GET /search/autocomplete');
      const names = (body.data?.suggestions || []).map((s) => s.text);
      assert.ok(names.length > 0, 'a partial surname must yield author suggestions');
      assert.ok(names.every((n) => n.toLowerCase().includes('malinow')), `every author suggestion must contain the prefix: ${JSON.stringify(names)}`);
      assert.ok(names.some((n) => n.toLowerCase().includes('malinowski')), `the prefix must complete to longer names: ${JSON.stringify(names)}`);
    });

    test('GET /works/:id and /publications/:id expose review relations in both directions', async () => {
      const list = assertSuccess(await fetchJson('/works?type=REVIEW&limit=20'), 'GET /works?type=REVIEW');
      let checked = false;
      for (const item of list.data || []) {
        const review = assertSuccess(await fetchJson(`/works/${item.id}`), `GET /works/${item.id}`);
        const relations = review.data?.review_relations;
        assert.ok(relations && Array.isArray(relations.reviews_of) && Array.isArray(relations.reviewed_by), 'review_relations must be present');
        const target = relations.reviews_of[0];
        if (!target) continue;
        const viaId = target.via_publication_ids[0];
        assert.ok(
          review.data.publications.some((pub) => pub.id === viaId && pub.reviewed_work_id === target.work_id),
          'the reviewing publication must carry reviewed_work_id'
        );
        const reviewed = assertSuccess(await fetchJson(`/works/${target.work_id}`), `GET /works/${target.work_id}`);
        assert.equal(reviewed.data.review_relations.is_reviewed, true, 'the reviewed work must report is_reviewed');
        assert.ok(
          reviewed.data.review_relations.reviewed_by.some((r) => r.publication_id === viaId && r.work_id === item.id),
          'the reviewed work must list the review back'
        );
        const reviewPub = assertSuccess(await fetchJson(`/publications/${viaId}`), `GET /publications/${viaId}`);
        assert.equal(reviewPub.data.reviewed_work_id, target.work_id, 'the review publication must carry reviewed_work_id');
        assert.ok(
          reviewPub.data.review_relations.reviews_of.some((r) => r.work_id === target.work_id),
          'the review publication must list the reviewed work'
        );
        const bookPubId = reviewed.data.primary_publication_id;
        if (bookPubId) {
          const bookPub = assertSuccess(await fetchJson(`/publications/${bookPubId}`), `GET /publications/${bookPubId}`);
          assert.ok(
            bookPub.data.review_relations.reviewed_by.some((r) => r.publication_id === viaId),
            "a publication of the reviewed work must list the review among its work's reviews"
          );
        }
        checked = true;
        break;
      }
      assert.ok(checked, 'at least one REVIEW work in the first page must link to a reviewed work');
    });

    test('GET /works/:id embeds publications[]', async () => {
      const list = assertSuccess(await fetchJson('/works?limit=1'), 'GET /works for /works/:id probe');
      const workId = list.data?.[0]?.id;
      if (!workId) return;
      const body = assertSuccess(await fetchJson(`/works/${workId}`), `GET /works/${workId}`);
      assert.equal(body.data.id, workId);
      assert.ok(Array.isArray(body.data.publications), 'publications must be array');
      assert.ok(!('publication' in body.data), 'legacy publication block must be gone');
      assert.ok('primary_publication_id' in body.data, 'primary_publication_id must be present');
      assert.ok('primary_publication' in body.data, 'primary_publication must be present');
      assert.ok('files' in body.data && Array.isArray(body.data.files), 'work-level files[] must be present');
      assert.ok(body.data.file_summary && typeof body.data.file_summary === 'object', 'file_summary block must be present');
      assert.ok('year_range' in body.data, 'year_range must be present');
      assert.ok('venues' in body.data && Array.isArray(body.data.venues), 'venues aggregation must be present');
      if (body.data.publications.length > 0) {
        const head = body.data.publications[0];
        assert.ok(head._links && head._links.self, 'each publication entry must expose _links.self');
        assert.ok('is_primary' in head, 'each publication entry must expose is_primary');
      }
    });

    test('GET /works/:id groups contributors by role and counts people once', async () => {
      const list = assertSuccess(await fetchJson('/works?limit=1'), 'GET /works for contributor probe');
      const workId = list.data?.[0]?.id;
      if (!workId) return;
      const body = assertSuccess(await fetchJson(`/works/${workId}`), `GET /works/${workId} contributors`);
      const authors = body.data.authors;
      assert.ok(Array.isArray(authors), 'authors[] must be an array');
      assert.ok(Array.isArray(body.data.contributors), 'contributors[] must be an array');
      assert.equal(typeof body.data.authors_count, 'number', 'authors_count must be numeric');
      assert.ok(body.data.contributor_roles && typeof body.data.contributor_roles === 'object', 'contributor_roles must be present');

      const roleOrder = ['AUTHOR', 'EDITOR', 'TRANSLATOR', 'REVIEWER'];
      const rank = role => {
        const index = roleOrder.indexOf(role);
        return index === -1 ? roleOrder.length : index;
      };
      for (let i = 1; i < authors.length; i += 1) {
        const prev = authors[i - 1];
        const curr = authors[i];
        const prevRank = rank(prev.role);
        const currRank = rank(curr.role);
        assert.ok(prevRank <= currRank, 'authors[] must be grouped by role, not interleaved by position');
        if (prevRank === currRank && prev.position !== null && curr.position !== null) {
          assert.ok(prev.position <= curr.position, 'within a role, position must ascend');
        }
      }

      const distinctPeople = new Set(authors.map(a => a.person_id)).size;
      assert.equal(body.data.authors_count, distinctPeople, 'authors_count must count distinct people');
      assert.equal(body.data.contributors.length, distinctPeople, 'contributors[] must be deduped by person');
      for (const contributor of body.data.contributors) {
        assert.ok(Array.isArray(contributor.roles) && contributor.roles.length > 0, 'each contributor must declare roles[]');
      }
    });

    test('GET /works list exposes contributor roles and a real first author', async () => {
      const body = assertSuccess(await fetchJson('/works?limit=10'), 'GET /works contributor preview');
      for (const row of body.data) {
        assert.ok(Array.isArray(row.contributors_preview), 'contributors_preview must be an array');
        for (const contributor of row.contributors_preview) {
          assert.ok(typeof contributor.role === 'string' && contributor.role, 'preview contributors must carry a role');
        }
        const names = row.authors_preview || [];
        assert.equal(new Set(names.map(n => n.toLowerCase())).size, names.length, 'authors_preview must not repeat a name');
        const authorEntry = row.contributors_preview.find(c => c.role === 'AUTHOR');
        if (authorEntry && row.first_author) {
          assert.equal(row.first_author.name, authorEntry.name, 'first_author must be an AUTHOR, not another role');
        }
      }
    });

    test('GET /persons/:id/works returns one row per work', async () => {
      const persons = assertSuccess(await fetchJson('/persons?limit=1'), 'GET /persons for works probe');
      const personId = persons.data?.[0]?.id;
      if (!personId) return;
      const body = assertSuccess(await fetchJson(`/persons/${personId}/works?limit=50`), `GET /persons/${personId}/works`);
      const ids = body.data.map(row => row.id);
      assert.equal(new Set(ids).size, ids.length, 'a work must not repeat because the person holds two roles');
      for (const row of body.data) {
        assert.ok(Array.isArray(row.authorship?.roles), 'authorship.roles[] must be present');
        const authorString = row.authors?.author_string;
        if (authorString) {
          const names = authorString.split('; ');
          assert.equal(new Set(names).size, names.length, 'author_string must not repeat a name');
        }
      }
    });

    test('GET /publications exposes identifiers+files', async () => {
      const list = assertSuccess(await fetchJson('/publications?limit=1'), 'GET /publications for /publications/:id probe');
      const publicationId = list.data?.[0]?.id;
      if (!publicationId) return;
      const body = assertSuccess(await fetchJson(`/publications/${publicationId}`), `GET /publications/${publicationId}`);
      assert.equal(body.data.id, publicationId);
      assert.ok(body.data.identifiers, 'identifiers block');
      assert.equal(typeof body.data.has_scimag_file, 'boolean');
      assert.equal(typeof body.data.has_libgen_file, 'boolean');
    });

    test('GET /publications with filter-only path', async () => {
      const body = assertSuccess(await fetchJson('/publications?venue=culture&limit=2'), 'GET /publications?venue');
      assert.ok(Array.isArray(body.data));
    });

    test('GET /publications list hydrates venue + source + license', async () => {
      const body = assertSuccess(await fetchJson('/publications?limit=3'), 'GET /publications');
      assert.ok(Array.isArray(body.data));
      const withVenue = (body.data || []).find((p) => p.venue && p.venue.id);
      if (withVenue) {
        assert.ok(withVenue.venue.name, 'venue.name populated');
        assert.ok('type' in withVenue.venue, 'venue.type key present');
        assert.ok('issn' in withVenue.venue, 'venue.issn key present');
        assert.ok('openalex_id' in withVenue.venue, 'venue.openalex_id key present');
        assert.ok('source' in withVenue, 'publication exposes source');
        assert.ok('license_url' in withVenue, 'publication exposes license_url');
        assert.ok('publisher' in withVenue, 'publication exposes publisher field');
      }
    });

    test('GET /institutions exposes organizations base-table surface', async () => {
      const body = assertSuccess(await fetchJson('/institutions?limit=5'), 'GET /institutions');
      assert.ok(Array.isArray(body.data));
      assert.equal(body.meta?.source, 'organizations');
      assert.equal(body.meta?.sort?.by, 'works_count', 'default sort field is works_count');
      assert.equal(body.meta?.sort?.order, 'DESC', 'default sort order is DESC');
      if (body.data.length >= 2) {
        const works = body.data.map((o) => o.metrics?.works_count ?? 0);
        for (let i = 1; i < works.length; i += 1) {
          assert.ok(works[i - 1] >= works[i], `institutions must order by works_count DESC (got ${works.join(', ')})`);
        }
        const first = body.data[0];
        assert.ok('identifiers' in first, 'list item exposes grouped identifiers block');
        assert.ok('metrics' in first, 'list item exposes metrics block');
        assert.ok('location' in first, 'list item exposes location block');
        assert.ok(!('ror_id' in first), 'identifiers are not duplicated at top level');
      }
    });

    test('GET /institutions filters by type', async () => {
      const body = assertSuccess(await fetchJson('/institutions?type=FUNDER&limit=3'), 'GET /institutions?type=FUNDER');
      assert.ok(Array.isArray(body.data));
      for (const org of body.data) {
        assert.equal(org.type, 'FUNDER', 'type filter restricts to FUNDER');
      }
    });

    test('GET /institutions/:id exposes grouped detail blocks', async () => {
      const list = assertSuccess(await fetchJson('/institutions?limit=1'), 'institutions list for detail');
      if (!list.data.length) return;
      const id = list.data[0].id;
      const body = assertSuccess(await fetchJson(`/institutions/${id}`), `GET /institutions/${id}`);
      const org = body.data;
      assert.equal(org.id, id);
      for (const block of ['identifiers', 'names', 'metrics', 'funding_role', 'production_summary', 'relationships', '_links']) {
        assert.ok(block in org, `detail exposes ${block} block`);
      }
      assert.ok(Array.isArray(org.names.acronyms), 'names.acronyms is an array');
      assert.ok(Array.isArray(org.names.alternative_names), 'names.alternative_names is an array');
      assert.equal(typeof org.names.aliases_count, 'number', 'names.aliases_count is numeric');
      assert.equal(org.names.aliases_count, org.names.acronyms.length + org.names.alternative_names.length, 'aliases_count derives from name arrays');
      assert.equal(org._links.works, `/institutions/${id}/works`);
    });

    test('GET /institutions?q=USP resolves via acronym', async () => {
      const body = assertSuccess(await fetchJson('/institutions?q=USP&limit=5'), 'GET /institutions?q=USP');
      assert.ok(Array.isArray(body.data));
      assert.ok(body.data.length > 0, 'acronym search returns matches');
      const hasUsp = body.data.some((o) => Array.isArray(o.acronyms) && o.acronyms.includes('USP'));
      assert.ok(hasUsp, 'an org with the USP acronym surfaces for q=USP');
    });

    test('GET /institutions/:id/works honours the work sort contract', async () => {
      const list = assertSuccess(await fetchJson('/institutions?limit=1&sort_by=works_count'), 'institutions list for works');
      if (!list.data.length) return;
      const id = list.data[0].id;
      const body = assertSuccess(
        await fetchJson(`/institutions/${id}/works?sort_by=cited_by_count&limit=5`),
        `GET /institutions/${id}/works`
      );
      assert.ok(Array.isArray(body.data));
      assert.equal(body.meta?.match_mode, 'affiliation');
      assert.equal(body.meta?.sort?.by, 'cited_by_count');
      const cites = body.data.map((w) => w.cited_by_count ?? 0);
      for (let i = 1; i < cites.length; i += 1) {
        assert.ok(cites[i - 1] >= cites[i], `works ordered by cited_by_count DESC (got ${cites.join(', ')})`);
      }
    });

    test('GET /institutions/:id/funded-works returns funder corpus', async () => {
      const funders = assertSuccess(await fetchJson('/institutions?type=FUNDER&limit=1'), 'funder list for funded-works');
      if (!funders.data.length) return;
      const id = funders.data[0].id;
      const body = assertSuccess(await fetchJson(`/institutions/${id}/funded-works?limit=3`), 'GET funded-works');
      assert.ok(Array.isArray(body.data));
      assert.equal(body.meta?.match_mode, 'funder');
    });

    test('GET /venues exposes venues base-table surface', async () => {
      const body = assertSuccess(await fetchJson('/venues?limit=5'), 'GET /venues');
      assert.ok(Array.isArray(body.data));
      assert.equal(body.meta?.source, 'venues');
      assert.equal(body.meta?.sort?.by, 'score', 'default sort field is score (total_score)');
      assert.equal(body.meta?.sort?.order, 'DESC', 'default sort order is DESC');
      if (body.data.length >= 2) {
        const scores = body.data.map((v) => v.ranking?.score ?? 0);
        for (let i = 1; i < scores.length; i += 1) {
          assert.ok(scores[i - 1] >= scores[i], `venues must be ordered by total_score DESC (got ${scores.join(', ')})`);
        }
      }
      if (body.data.length > 0) {
        const venue = body.data[0];
        assert.ok(venue.identifiers && typeof venue.identifiers === 'object', 'identifiers block');
        assert.ok('issn' in venue.identifiers && 'openalex_id' in venue.identifiers, 'identifiers keys');
        assert.ok(venue.indexing && typeof venue.indexing === 'object', 'indexing block');
        assert.equal(typeof venue.indexing.is_in_doaj, 'boolean');
        assert.equal(typeof venue.indexing.is_in_scielo, 'boolean');
        assert.equal(typeof venue.indexing.is_indexed_in_scopus, 'boolean');
        assert.ok(venue.metrics && typeof venue.metrics === 'object', 'metrics block');
        assert.ok('impact_factor' in venue.metrics && 'h_index' in venue.metrics, 'metrics keys');
        assert.ok(venue.ranking && typeof venue.ranking === 'object', 'ranking block');
        assert.ok('score' in venue.ranking, 'ranking.score');
        assert.ok(venue.ranking.components && typeof venue.ranking.components === 'object', 'ranking.components');
        const comps = venue.ranking.components;
        for (const k of ['subject', 'oa', 'impact', 'llm']) {
          assert.ok(k in comps, `ranking.components.${k}`);
        }
        assert.ok(!('authorship' in comps) && !('affiliation' in comps) && !('citation' in comps) && !('snip' in comps), 'legacy ranking components removed');
        if (typeof venue.ranking.score === 'number') {
          const sum = ['subject', 'oa', 'impact', 'llm'].reduce((s, k) => s + (Number(comps[k]) || 0), 0);
          assert.ok(Math.abs(sum - venue.ranking.score) < 0.01, 'ranking components sum to score');
        }
        assert.ok('language' in venue, 'venue language field present');
        assert.ok(Array.isArray(venue.subjects), 'subjects array');
        assert.ok(!('terms' in venue), 'terms removed');
        assert.ok(!('keywords' in venue), 'keywords removed');
        assert.ok(!('legacy_metrics' in venue), 'legacy_metrics removed');
        assert.ok(!('issn' in venue), 'top-level issn removed');
        assert.ok(!('open_access_percentage' in venue), 'top-level open_access_percentage removed');
        assert.ok(!('global_ranking_score' in venue), 'top-level global_ranking_score removed');
        assert.ok('summary' in venue, 'venue summary field present');
        assert.equal(typeof venue.summary_truncated, 'boolean', 'summary_truncated flag');
        for (const row of body.data) {
          assert.ok(row.summary === null || typeof row.summary === 'string', 'summary is string or null');
          assert.ok((row.summary || '').length <= 501, 'listing summary is capped at the excerpt length');
          if (row.summary_truncated) {
            assert.ok(row.summary.endsWith('…'), 'truncated summary carries an ellipsis');
          }
        }
      }
    });

    test('GET /venues/:id embeds yearly_stats and top_authors', async () => {
      const list = assertSuccess(await fetchJson('/venues?sortBy=works_count&sortOrder=DESC&limit=1'), 'list for detail probe');
      const venueId = list.data?.[0]?.id;
      if (!venueId) return;
      const body = assertSuccess(await fetchJson(`/venues/${venueId}`), `GET /venues/${venueId}`);
      assert.equal(body.data.id, venueId);
      assert.ok(Array.isArray(body.data.subjects), 'detail.subjects array');
      assert.ok(Array.isArray(body.data.yearly_stats), 'detail.yearly_stats array');
      assert.ok(Array.isArray(body.data.top_authors), 'detail.top_authors array');
      assert.ok(body.data.publication_summary, 'publication_summary block');
      assert.ok(Array.isArray(body.data.publication_summary.publication_trend), 'publication_trend array');
      assert.equal(typeof body.data.publication_summary.total_works_count, 'number', 'publication_summary.total_works_count');
      assert.equal(typeof body.data.publication_summary.open_access_works_count, 'number', 'publication_summary.open_access_works_count');
      const oaPct = body.data.publication_summary.open_access_percentage;
      assert.ok(oaPct === null || (typeof oaPct === 'number' && oaPct >= 0 && oaPct <= 100), 'open_access_percentage in [0,100] or null');
      assert.ok('summary' in body.data, 'detail summary field present');
      assert.equal(body.data.summary_truncated, false, 'detail summary is never truncated');
      const authorCounts = body.data.top_authors.map((a) => a.works_count);
      for (let i = 1; i < authorCounts.length; i += 1) {
        assert.ok(authorCounts[i - 1] >= authorCounts[i], `top_authors ordered by works_count DESC (got ${authorCounts.join(', ')})`);
      }
      assert.ok(Array.isArray(body.data.recent_works) && body.data.recent_works.length > 0, 'recent_works populated on the largest venue (must not degrade to [])');
      const years = body.data.recent_works.map((w) => w.publication_year).filter((y) => y !== null);
      for (let i = 1; i < years.length; i += 1) {
        assert.ok(years[i - 1] >= years[i], `recent_works ordered by publication_year DESC (got ${years.join(', ')})`);
      }
      const firstPage = assertSuccess(await fetchJson(`/venues/${venueId}/works?limit=${body.data.recent_works.length}`), 'venue works page 1');
      assert.deepEqual(
        body.data.recent_works.map((w) => w.id),
        firstPage.data.map((w) => w.id),
        'recent_works matches page 1 of /venues/{id}/works'
      );
    });

    test('GET /venues?search matches the publisher name', async () => {
      const seed = assertSuccess(await fetchJson('/venues?type=JOURNAL&limit=20'), 'journal list for publisher search');
      const withPublisher = seed.data.find((v) => v.publisher && v.publisher.id && /^[\p{L}\p{N} .,-]{3,120}$/u.test(v.publisher.name || ''));
      if (!withPublisher) return;
      const { id: publisherId, name: publisherName } = withPublisher.publisher;
      const all = assertSuccess(await fetchJson(`/venues?publisher_id=${publisherId}&limit=1`), 'venues by publisher_id');
      const matched = assertSuccess(
        await fetchJson(`/venues?publisher_id=${publisherId}&search=${encodeURIComponent(publisherName)}&limit=1`),
        'venues by publisher name'
      );
      assert.equal(matched.pagination.total, all.pagination.total, 'every venue of the publisher matches its publisher name');
    });

    test('GET /venues pages are disjoint across score ties', async () => {
      const first = assertSuccess(await fetchJson('/venues?limit=50&page=200'), 'venues page 200');
      const second = assertSuccess(await fetchJson('/venues?limit=50&page=201'), 'venues page 201');
      const seen = new Set(first.data.map((v) => v.id));
      for (const v of second.data) {
        assert.ok(!seen.has(v.id), `venue ${v.id} repeated across adjacent pages`);
      }
    });

    test('GET /venues/statistics reports coverage, quartiles and identifiers', async () => {
      const body = assertSuccess(await fetchJson('/venues/statistics'), 'GET /venues/statistics');
      assert.equal(typeof body.data.with_summary, 'number', 'with_summary count');
      assert.ok(body.data.with_summary >= 0 && body.data.with_summary <= body.data.total_venues, 'with_summary bounded by total_venues');
      assert.equal(typeof body.data.open_access, 'number', 'open_access count');
      assert.equal(typeof body.data.oa_diamond, 'number', 'oa_diamond count');
      for (const q of ['Q1', 'Q2', 'Q3', 'Q4']) {
        assert.equal(typeof body.data.sjr_quartiles[q], 'number', `sjr_quartiles.${q}`);
      }
      for (const key of ['issn', 'isbn13', 'openlibrary_work', 'openalex_id', 'scopus_id', 'wikidata_id']) {
        assert.equal(typeof body.data.identifier_coverage[key], 'number', `identifier_coverage.${key}`);
      }
      assert.ok(body.data.identifier_coverage.isbn13 > 0, 'isbn13 coverage is non-zero — source books carry it');
    });

    test('GET /venues exposes the full venues column surface', async () => {
      const body = assertSuccess(await fetchJson('/venues?type=SOURCE_BOOK&has_isbn13=true&limit=3'), 'GET /venues?has_isbn13');
      assert.ok(body.data.length > 0, 'source books with isbn13 exist');
      const venue = body.data[0];
      for (const key of ['issn', 'eissn', 'isbn13', 'scopus_id', 'wikidata_id', 'openalex_id', 'scielo_id', 'mag_id', 'openlibrary_work', 'mohrsiebeck_category_id']) {
        assert.ok(key in venue.identifiers, `identifiers.${key} present`);
      }
      assert.ok(venue.identifiers.isbn13, 'has_isbn13 filter guarantees an isbn13');
      assert.ok('is_oa_diamond' in venue.indexing, 'indexing.is_oa_diamond present');
      for (const key of ['sjr_best_quartile', 'overton', 'female_share']) {
        assert.ok(key in venue.metrics, `metrics.${key} present`);
      }
      if (venue.publisher) {
        assert.ok(venue.publisher.identifiers && 'ror_id' in venue.publisher.identifiers, 'publisher.identifiers block');
        assert.match(venue.publisher._links.self, /^\/institutions\/\d+$/, 'publisher links to /institutions/{id}');
      }
      assert.equal(body.meta.filters.has_isbn13, true, 'meta.filters echoes has_isbn13');
    });

    test('GET /venues honours the metric filters and sorts', async () => {
      const body = assertSuccess(await fetchJson('/venues?sjr_best_quartile=Q1&sortBy=citescore&sort_order=DESC&limit=5'), 'GET /venues?quartile+citescore');
      assert.equal(body.meta.sort.by, 'citescore');
      assert.equal(body.meta.sort.order, 'DESC');
      assert.equal(body.meta.filters.sjr_best_quartile, 'Q1');
      const scores = body.data.map((v) => v.metrics.citescore).filter((v) => v !== null);
      for (let i = 1; i < scores.length; i += 1) {
        assert.ok(scores[i - 1] >= scores[i], `citescore must be ordered DESC (got ${scores.join(', ')})`);
      }
      for (const v of body.data) {
        assert.equal(v.metrics.sjr_best_quartile, 'Q1', 'quartile filter applied');
      }
      const rejected = await fetchJson('/venues?sjr_best_quartile=Q9');
      assert.equal(rejected.status, 400, 'invalid quartile rejected');
    });

    test('GET /persons', async () => {
      const body = assertSuccess(await fetchJson('/persons?limit=2'), 'GET /persons');
      assert.ok(Array.isArray(body.data));
    });
  });

  describe('Signatures and collaborations', () => {
    test('GET /signatures/1/works does not hit v_works_by_signature', async () => {
      const result = await fetchJson('/signatures/1/works?limit=2');
      assert.ok(result.status === 200 || result.status === 404, `unexpected status ${result.status}`);
      if (result.status === 200) {
        assert.equal(result.body?.status, 'success');
      }
    });

    test('GET /persons/:id/collaborators', async () => {
      const body = assertSuccess(await fetchJson('/persons/1/collaborators?limit=2'), 'GET collaborators');
      assert.ok(body.data);
    });
  });

  describe('Metrics', () => {
    test('GET /metrics/annual', async () => {
      const body = assertSuccess(await fetchJson('/metrics/annual?limit=3'), 'metrics/annual');
      assert.ok(Array.isArray(body.data));
    });

    test('GET /metrics/venues', async () => {
      const body = assertSuccess(await fetchJson('/metrics/venues?limit=3'), 'metrics/venues');
      assert.ok(Array.isArray(body.data));
    });

    test('GET /metrics/institutions', async () => {
      const body = assertSuccess(await fetchJson('/metrics/institutions?limit=3'), 'metrics/institutions');
      assert.ok(Array.isArray(body.data));
    });

    test('GET /metrics/persons', async () => {
      const body = assertSuccess(await fetchJson('/metrics/persons?limit=3'), 'metrics/persons');
      assert.ok(Array.isArray(body.data));
    });

    test('GET /metrics/collaborations', async () => {
      const body = assertSuccess(await fetchJson('/metrics/collaborations?limit=3'), 'metrics/collaborations');
      assert.ok(Array.isArray(body.data));
    });
  });

  describe('DOI resolver', () => {
    test('GET /{doi}', async () => {
      const result = await fetchJson('/10.36920/esa-v29n1-6');
      if (result.status === 200) {
        assert.equal(result.body?.status, 'success');
        assert.ok(result.body.data?.id);
        assert.ok(result.body.data?.work, 'DOI resolver must embed work block');
      } else {
        assert.equal(result.status, 404, `unexpected status ${result.status}`);
      }
    });
  });

  describe('Review regressions (2026-10-14)', () => {
    test('search accepts SQL words as plain text and bounds the match window', async () => {
      const union = assertSuccess(await fetchJson('/search/works?q=european%20union&limit=2'), 'q=european union');
      assert.ok(union.pagination.total > 0, 'european union finds works');
      const beyond = await fetchJson('/search/works?q=social&sort_by=id&offset=100000&limit=5');
      assert.equal(beyond.status, 400, 'pages past the Manticore window are a 400, not a 500');
    });

    test('publication filters combined with a sort answer within the budget', async () => {
      const body = assertSuccess(await fetchJson('/works?type=ARTICLE&sort_by=cited_by_count&limit=5'), 'type+sort');
      const cites = body.data.map((w) => w.cited_by_count);
      for (let i = 1; i < cites.length; i += 1) {
        assert.ok(cites[i - 1] >= cites[i], `cited_by_count DESC (got ${cites.join(', ')})`);
      }
      assert.ok(body.data.every((w) => w.type === 'ARTICLE'), 'cards show the matching publication');
      assertSuccess(await fetchJson('/works?sort_by=references_count&sort_order=asc&limit=3'), 'references asc');
    });

    test('venue_id filters /works and has_files combines with other filters', async () => {
      const venues = assertSuccess(await fetchJson('/venues?type=JOURNAL&sortBy=works_count&limit=1'), 'venue seed');
      const venueId = venues.data[0].id;
      const works = assertSuccess(await fetchJson(`/works?venue_id=${venueId}&limit=5`), 'works by venue_id');
      assert.ok(works.data.length > 0 && works.data.every((w) => w.venue && w.venue.id === venueId), 'every row is in the venue');
      const files = assertSuccess(await fetchJson(`/publications?has_files=true&venue_id=${venueId}&limit=5`), 'has_files+venue');
      if (files.pagination.total > 0) {
        assert.ok(files.data.length > 0, 'a non-zero has_files total comes with rows');
        assert.ok(files.data.every((p) => p.has_files === true), 'rows carry files');
      }
    });

    test('collaboration rankings return real pairs with offset-aware ranks', async () => {
      const first = assertSuccess(await fetchJson('/collaborations/top?limit=3'), 'collaborations page 1');
      assert.ok(first.data.length > 0 && first.pagination.total > 0, 'top collaborations are not silently empty');
      const second = assertSuccess(await fetchJson('/collaborations/top?limit=3&page=2'), 'collaborations page 2');
      assert.deepEqual(second.data.map((p) => p.ranking), [4, 5, 6]);
      const metrics = assertSuccess(await fetchJson('/metrics/venues?limit=3&page=2'), 'metrics venues page 2');
      assert.deepEqual(metrics.data.map((v) => v.ranking), [4, 5, 6]);
    });

    test('an explicit offset is served unsnapped', async () => {
      const window = assertSuccess(await fetchJson('/venues?limit=5'), 'venues window');
      const shifted = assertSuccess(await fetchJson('/venues?offset=3&limit=2'), 'venues offset 3');
      assert.deepEqual(shifted.data.map((v) => v.id), window.data.slice(3, 5).map((v) => v.id));
      assert.equal(shifted.meta?.pagination_extras?.offset, 3);
    });

    test('rare publication filters page through /works without degrading', async () => {
      const first = assertSuccess(await fetchJson('/works?type=PREPRINT&limit=20'), 'preprints page 1');
      assert.equal(first.meta?.pagination_total_exact, true, 'a rare filter counts exactly');
      const deep = assertSuccess(await fetchJson('/works?type=PREPRINT&limit=20&page=3'), 'preprints page 3');
      assert.ok(!deep.meta?.page_degraded, 'a rare filter does not degrade past page 1');
      assert.ok(deep.data.length > 0 && deep.data.every((w) => w.type === 'PREPRINT'), 'every row is a preprint');
      const ids = new Set(first.data.map((w) => w.id));
      assert.ok(deep.data.every((w) => !ids.has(w.id)), 'page 3 does not repeat page 1');
      const sorted = assertSuccess(await fetchJson('/works?type=PREPRINT&sort_by=cited_by_count&limit=20&page=2'), 'preprints by citations');
      const cites = sorted.data.map((w) => w.cited_by_count);
      for (let i = 1; i < cites.length; i += 1) assert.ok(cites[i - 1] >= cites[i], 'cited_by_count DESC');
    });

    test('invalid filters are 400 and unknown parents are 404', async () => {
      assert.equal((await fetchJson('/publications?type=foo')).status, 400, 'publication type is an enum');
      assert.equal((await fetchJson('/publications?q=a')).status, 400, 'q needs 2 characters');
      assert.equal((await fetchJson('/works/999999999/bibliographies')).status, 404, 'unknown work');
      assert.equal((await fetchJson('/works/1/bibliographies?reading_type=OPTIONAL')).status, 400, 'reading_type is an enum');
      assert.equal((await fetchJson('/courses/1/instructors?limit=500')).status, 400, 'nested course limit is validated');
      assert.equal((await fetchJson('/signatures/search?q=silva&page=0')).status, 400, 'signature page is validated');
    });

    test('a collaboration page past the end keeps the exact total', async () => {
      const first = assertSuccess(await fetchJson('/collaborations/top?limit=5'), 'collaborations page 1');
      const beyond = assertSuccess(await fetchJson('/collaborations/top?limit=5&page=100000'), 'collaborations past the end');
      assert.equal(beyond.data.length, 0);
      assert.equal(beyond.pagination.total, first.pagination.total, 'total is the real pair count, not the offset');
    });

    test('query values reach the API unescaped', async () => {
      const doi = '10.1002/(sici)1096-8644(1996)23+<1::aid-ajpa1>3.0.co;2-9';
      const byDoi = assertSuccess(await fetchJson(`/publications?doi=${encodeURIComponent(doi)}`), 'SICI DOI filter');
      assert.equal(byDoi.data.length, 1, 'a DOI containing angle brackets matches');
      const search = assertSuccess(await fetchJson('/search/works?q=p%3C0.05&limit=1'), 'q with <');
      assert.equal(search.meta.query, 'p<0.05', 'the query is echoed verbatim');
    });

    test('client errors are 4xx and the OpenAPI document is raw', async () => {
      const cors = await fetch(`${BASE_URL}/health/liveness`, { headers: { Origin: 'https://not-allowed.example' } });
      assert.equal(cors.status, 200, 'a disallowed origin gets no CORS headers, not a 500');
      const malformed = await fetch(`${BASE_URL}/health/liveness`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{bad'
      });
      assert.equal(malformed.status, 400);
      const spec = await fetchRaw('/docs.json');
      assert.ok(spec.body && spec.body.openapi && !spec.body.status, 'docs.json is the bare OpenAPI document');
    });
  });

  describe('Query revision (2026-10-18)', () => {
    const TYPO = encodeURIComponent('lkuiz fernando dias duarte');

    test('a misspelled term is corrected on every full-text surface', async () => {
      const works = assertSuccess(await fetchJson(`/works?q=${TYPO}&limit=5`), 'works with a typo');
      assert.ok(works.pagination.total > 0, 'the corrected query has results');
      assert.equal(works.meta.query_revision.status, 'corrected');
      assert.equal(works.meta.query_revision.applied, true);
      assert.deepEqual(works.meta.query_revision.revised, { q: 'luiz fernando dias duarte' });
      assert.deepEqual(works.meta.query_revision.corrections, [{ parameter: 'q', term: 'lkuiz', replacement: 'luiz', edit_distance: 1 }]);
      assert.equal(works.meta.query_revision.original_total, 0);

      const global = assertSuccess(await fetchJson(`/search/global?q=${TYPO}&limit=3`), 'global search with a typo');
      assert.ok(global.data.works.total > 0 && global.data.persons.total > 0);
      assert.equal(global.data.works.query_revision.applied, true);
      assert.equal(global.data.persons.query_revision.applied, true);

      const publications = assertSuccess(await fetchJson(`/publications?q=${TYPO}&limit=3`), 'publications with a typo');
      assert.ok(publications.pagination.total > 0);
      assert.equal(publications.meta.query_revision.status, 'corrected');
    });

    test('autocorrect=false serves the literal query with a suggestion', async () => {
      const literal = assertSuccess(await fetchJson(`/works?q=${TYPO}&limit=5&autocorrect=false`), 'works literal');
      assert.equal(literal.pagination.total, 0);
      assert.equal(literal.meta.query_revision.status, 'suggested');
      assert.equal(literal.meta.query_revision.applied, false);
      assert.ok(literal.meta.query_revision.revised_total > 0);
      assert.equal((await fetchJson('/works?q=ritual&autocorrect=maybe')).status, 400, 'autocorrect is boolean-like');
    });

    test('a correctly spelled query is never revised', async () => {
      const body = assertSuccess(await fetchJson(`/works?q=${encodeURIComponent('luiz fernando dias duarte')}&limit=5`), 'works spelled correctly');
      assert.ok(body.pagination.total > 0);
      assert.equal(body.meta.query_revision, undefined);
    });

    test('a word that matches nothing together with the others is dropped and reported', async () => {
      const body = assertSuccess(await fetchJson(`/works?q=${encodeURIComponent('durkheim suicide nervosa')}&limit=5`), 'works relaxed');
      assert.ok(body.pagination.total > 0);
      assert.equal(body.meta.query_revision.status, 'relaxed');
      assert.ok(body.meta.query_revision.dropped_terms.length === 1);
    });

    test('autocomplete falls back to the corrected words', async () => {
      const body = assertSuccess(await fetchJson(`/search/autocomplete?q=${encodeURIComponent('lkuiz fernando d')}&limit=8`), 'autocomplete with a typo');
      assert.ok(body.data.count > 0);
      assert.deepEqual(body.data.query_revision.revised, { q: 'luiz fernando d' });
    });
  });

  describe('Bounded institution and citation reads (2026-12-18)', () => {
    const institutionId = 4550655;

    test('large institutions page through every sort without repeating works', async () => {
      for (const query of ['', 'sort_by=publication_year&sort_order=asc', 'sort_by=cited_by_count&sort_order=desc&cited_by_min=1', 'sort_by=references_count']) {
        const seen = new Set();
        for (const page of [1, 2]) {
          const body = assertSuccess(await fetchJson(`/institutions/${institutionId}/works?limit=50&page=${page}&${query}`), `institution works ${query} page ${page}`);
          assert.equal(body.meta.page_degraded, undefined, `page ${page} of "${query}" is complete`);
          assert.equal(body.data.length, 50);
          for (const row of body.data) {
            assert.ok(!seen.has(row.id), `work ${row.id} repeated under "${query}"`);
            seen.add(row.id);
          }
        }
      }
    });

    test('citation order is descending and honours cited_by_min', async () => {
      const body = assertSuccess(await fetchJson(`/institutions/${institutionId}/works?limit=100&sort_by=cited_by_count&cited_by_min=50`), 'institution works by citations');
      const counts = body.data.map((row) => row.cited_by_count);
      assert.ok(counts.every((value, index) => value >= 50 && (index === 0 || counts[index - 1] >= value)), 'cited_by_count descends and respects the bound');
    });

    test('the most cited work serves its citations, metrics and detail', async () => {
      const top = assertSuccess(await fetchJson('/works?sort_by=cited_by_count&limit=1'), 'most cited work').data[0];
      const citations = assertSuccess(await fetchJson(`/works/${top.id}/citations?limit=100`), 'citations');
      assert.equal(new Set(citations.data.citing_works.map((row) => row.citing_work_id)).size, 100, '100 distinct citing works');
      assert.equal(typeof citations.meta.pagination_total_exact, 'boolean');
      const metrics = assertSuccess(await fetchJson(`/works/${top.id}/metrics`), 'metrics');
      assert.ok(metrics.data.citation_metrics.total_citations_received >= citations.data.citing_works.length);
      const detail = assertSuccess(await fetchJson(`/works/${top.id}`), 'detail');
      assert.deepEqual(
        detail.data.citations.cited_by.map((row) => row.work_id),
        citations.data.citing_works.map((row) => row.citing_work_id),
        'detail and /citations list the same newest citing works'
      );
    });
  });

  describe('Related works and citations by year (2026-12-19)', () => {
    const related = async (id, query = '') => assertSuccess(await fetchJson(`/works/${id}/related${query}`), `related works of ${id}`);

    test('each rule serves the works it is meant for', async () => {
      const expected = { 2724973: ['co_citation', 2724970], 2571931: ['co_citation', 2191321], 24333048: ['shared_references', 18961810] };
      for (const [id, [basis, first]] of Object.entries(expected)) {
        const { data, meta } = await related(id, '?limit=20');
        assert.equal(meta.degraded_blocks, undefined, `related works of ${id} are complete`);
        assert.equal(data.basis, basis);
        const ids = data.related_works.map((row) => row.work_id);
        assert.ok(ids.slice(0, 5).includes(first), `${first} leads the list of ${id}`);
        assert.equal(new Set(ids).size, ids.length, 'no work appears twice');
        assert.ok(!ids.includes(Number(id)), 'the work is not in its own list');
        assert.ok(data.related_works.every((row) => row.shared_count >= 2 && 'venue_abbreviated_name' in row));
      }
    });

    test('limit shortens the list without changing its basis', async () => {
      const full = await related(2724973);
      const one = await related(2724973, '?limit=1');
      assert.equal(full.data.related_works.length, 10);
      assert.deepEqual(one.data, { ...full.data, related_works: full.data.related_works.slice(0, 1) });
      assert.equal((await fetchJson('/works/2724973/related?limit=21')).status, 400);
      assert.equal((await fetchJson('/works/2147483000/related')).status, 404);
    });

    test('citations by year start at the publication of the work', async () => {
      for (const [id, firstYear] of [[2724973, 1996], [7539537, 2006]]) {
        const { data } = assertSuccess(await fetchJson(`/works/${id}/metrics`), `metrics of ${id}`);
        const series = data.temporal_metrics.citations_by_year;
        assert.equal(series[0].year, firstYear);
        assert.equal(data.temporal_metrics.first_citation_year, firstYear);
        assert.ok(series.every((row, index) => row.count > 0 && (index === 0 || series[index - 1].year < row.year)), 'ascending years with citations');
        const counted = series.reduce((total, row) => total + row.count, 0);
        assert.ok(counted <= data.citation_metrics.unique_citing_works && counted > data.citation_metrics.unique_citing_works * 0.9);
      }
    });
  });

  describe('Publication shown for a work (2026-12-20)', () => {
    const severalPublications = async (query) => {
      const { data } = assertSuccess(await fetchJson(`/works?limit=100&${query}`), `/works?${query}`);
      return data.filter((row) => row.publications_count > 1);
    };

    test('without filters a card and the page of its work show the same publication', async () => {
      const cards = await severalPublications('sort_by=cited_by_count');
      assert.ok(cards.length > 0, 'the most cited works include some with several publications');
      for (const card of cards) {
        const { data: work } = assertSuccess(await fetchJson(`/works/${card.id}?include_citations=false&include_references=false`), `work ${card.id}`);
        assert.equal(card.publication_id, work.primary_publication_id, `publication of work ${card.id}`);
        assert.equal(card.doi, work.doi, `DOI of work ${card.id}`);
        assert.equal(Boolean(work.doi), work.publications.some((entry) => entry.identifiers.doi), `work ${card.id} shows a DOI when it has one`);
      }
    });

    test('a filtered card shows a publication that matches the filter', async () => {
      const cards = await severalPublications('type=ARTICLE&year_to=1995&sort_by=cited_by_count');
      assert.ok(cards.length > 0, 'the filter keeps works with several publications');
      for (const card of cards) {
        assert.equal(card.type, 'ARTICLE');
        assert.ok(card.publication_year <= 1995, `work ${card.id} shows ${card.publication_year}`);
      }
    });

    test('a year bound on the works of a person keeps every work with a publication in the range', async () => {
      const ranking = assertSuccess(await fetchJson('/metrics/persons?limit=20'), 'metrics/persons').data;
      const person = ranking.find((row) => row.timespan.first_publication_year <= 2000 && row.timespan.latest_publication_year >= 2010);
      assert.ok(person, 'a ranked person published from 2000 to 2010');
      const bounded = assertSuccess(await fetchJson(`/persons/${person.person_id}/works?year_from=2000&year_to=2010&limit=100`), 'bounded person works');
      assert.ok(bounded.data.length > 0);
      assert.ok(bounded.data.every((row) => row.publication_year >= 2000 && row.publication_year <= 2010));
    });
  });

  describe('Venue and root regressions (2026-12-17)', () => {
    test('GET / reports every corpus total once the background count has run', async () => {
      let stats = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        stats = assertSuccess(await fetchJson('/'), 'GET /').data.data_statistics;
        if (stats.total_works && stats.total_venues) break;
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      for (const key of ['total_works', 'total_publications', 'total_researchers', 'total_organizations', 'total_venues', 'total_courses']) {
        assert.match(String(stats[key]), /^\d{1,3}(,\d{3})*$/, `${key} is a grouped count (got ${stats[key]})`);
      }
      assert.ok(stats.collected_at, 'collected_at is set');
    });

    test('/venues/{id}/works lists each work once and totals distinct works', async () => {
      const venueId = 1012121;
      const detail = assertSuccess(await fetchJson(`/venues/${venueId}?include_top_authors=false&include_recent_works=false`), 'venue detail');
      const summary = detail.data.publication_summary;
      assert.ok(summary.total_publications_count >= summary.total_works_count, 'publications >= works');
      const seen = new Set();
      let total = null;
      for (let page = 1; page <= 3; page += 1) {
        const body = assertSuccess(await fetchJson(`/venues/${venueId}/works?limit=100&page=${page}`), `venue works page ${page}`);
        total = body.pagination.total;
        assert.equal(body.meta.match_mode, 'any_publication');
        for (const row of body.data) {
          assert.ok(!seen.has(row.id), `work ${row.id} repeated in /venues/${venueId}/works`);
          seen.add(row.id);
          assert.ok(Number.isInteger(row.publication_id), 'row carries its representative publication_id');
          assert.ok(row.venue_publications_count >= 1, 'venue_publications_count >= 1');
        }
      }
      assert.equal(total, summary.total_works_count, 'works total equals publication_summary.total_works_count');
    });

    test('publication_summary does not depend on include_yearly', async () => {
      const withYearly = assertSuccess(await fetchJson('/venues/1012122'), 'venue detail with yearly');
      const withoutYearly = assertSuccess(
        await fetchJson('/venues/1012122?include_yearly=false&include_top_authors=false&include_recent_works=false'),
        'venue detail without yearly'
      );
      const strip = ({ publication_trend, ...rest }) => rest;
      assert.deepEqual(strip(withoutYearly.data.publication_summary), strip(withYearly.data.publication_summary));
      assert.ok(withoutYearly.data.publication_summary.total_works_count > 0, 'a populated venue never reports zero works');
      assert.ok(Array.isArray(withoutYearly.data.top_publications), 'top_publications always present');
      const workIds = withYearly.data.top_publications.map((row) => row.work_id);
      assert.equal(new Set(workIds).size, workIds.length, 'top_publications lists each work once');
    });

    test('/venues accepts q as an alias of search and a lower-case type', async () => {
      const bySearch = assertSuccess(await fetchJson('/venues?search=anthropology&type=JOURNAL&limit=1'), 'venues search=');
      const byQ = assertSuccess(await fetchJson('/venues?q=anthropology&type=journal&limit=1'), 'venues q=');
      assert.equal(byQ.pagination.total, bySearch.pagination.total);
      assert.ok(byQ.pagination.total < 416000, 'q filters the listing');
    });
  });

  describe('Venue browse order (2026-12-23)', () => {
    const venueScore = (venue) => Number(venue.ranking?.score ?? 0);

    test('GET /venues orders by score with ties broken by id, at the top and deep in a tie', async () => {
      for (const path of ['/venues?limit=25', '/venues?limit=25&page=1000']) {
        const body = assertSuccess(await fetchJson(path), `GET ${path}`);
        assert.deepEqual(body.meta.sort, { by: 'score', order: 'DESC' });
        assert.equal(typeof body.meta.pagination_total_exact, 'boolean');
        assert.equal(body.data.length, 25, `${path} fills the page`);
        for (let i = 1; i < body.data.length; i += 1) {
          const [prev, cur] = [body.data[i - 1], body.data[i]];
          assert.ok(venueScore(prev) >= venueScore(cur), `${path}: score DESC at ${i}`);
          if (venueScore(prev) === venueScore(cur)) assert.ok(prev.id < cur.id, `${path}: equal scores by id ASC at ${i}`);
        }
      }
    });

    test('GET /venues?sort_by=oldest keeps venues without a start year after every dated one', async () => {
      const first = assertSuccess(await fetchJson('/venues?sort_by=oldest&limit=1'), 'oldest first page');
      const total = first.pagination.total;
      if (!first.meta.pagination_total_exact || total < 30) return;
      const last = assertSuccess(await fetchJson(`/venues?sort_by=oldest&limit=1&offset=${total - 1}`), 'oldest last page');
      assert.equal(last.data.length, 1, 'the last offset holds a venue');
      assert.equal(last.data[0].coverage_start_year, null, 'the last venue has no start year');
      assert.notEqual(first.data[0].coverage_start_year, null, 'the first venue has a start year');
    });
  });

  describe('Hidden persons (2026-12-29)', () => {
    let db = null;
    let hidden = [];
    let credits = [];
    let skipReason = null;

    const personIdsIn = (value, found = new Set()) => {
      if (Array.isArray(value)) {
        for (const item of value) personIdsIn(item, found);
        return found;
      }
      if (typeof value === 'string') {
        const link = value.match(/^\/persons\/(\d+)/);
        if (link) found.add(Number(link[1]));
        return found;
      }
      if (!value || typeof value !== 'object') return found;
      for (const key of ['person_id', 'first_author_id', 'collaborator_id', 'central_person_id', 'source', 'target']) {
        if (Number.isSafeInteger(value[key])) found.add(value[key]);
      }
      const personShaped = 'preferred_name' in value || 'level' in value;
      if (personShaped && Number.isSafeInteger(value.id)) found.add(value.id);
      for (const key of ['person_1', 'person_2']) {
        if (value[key] && Number.isSafeInteger(value[key].id)) found.add(value[key].id);
      }
      for (const nested of Object.values(value)) personIdsIn(nested, found);
      return found;
    };

    const assertNoHiddenPerson = async (path) => {
      const result = await fetchJson(path);
      assert.ok([200, 404].includes(result.status), `${path} answered ${result.status}`);
      const ids = personIdsIn(result.body?.data);
      for (const person of hidden) assert.ok(!ids.has(person.id), `${path} returns hidden person ${person.id}`);
      return result.body?.data;
    };

    const unlessSkipped = (fn) => async (t) => {
      if (skipReason) return t.skip(skipReason);
      return fn(t);
    };

    before(async () => {
      if (!process.env.DB_USER) {
        skipReason = 'no database credentials in the environment';
        return;
      }
      const mysql = require('mysql2/promise');
      db = await mysql.createConnection({
        host: process.env.DB_HOST || 'localhost',
        port: Number(process.env.DB_PORT || 3306),
        user: process.env.DB_USER,
        password: process.env.DB_PASSWORD,
        database: process.env.DB_NAME || 'data'
      });
      let ids = (process.env.INTEGRATION_HIDDEN_PERSON_IDS || '')
        .split(',').map(Number).filter((id) => Number.isSafeInteger(id) && id > 0);
      if (ids.length === 0) {
        try {
          const [rows] = await db.query('SELECT id FROM persons WHERE profile_hidden = 1 ORDER BY id LIMIT 20');
          ids = rows.map((row) => row.id);
        } catch (error) {
          if (error.code !== 'ER_BAD_FIELD_ERROR') throw error;
          skipReason = 'persons.profile_hidden does not exist yet';
          return;
        }
      }
      if (ids.length === 0) {
        skipReason = 'no hidden person in the database';
        return;
      }
      [hidden] = await db.query('SELECT id, preferred_name, signature_id FROM persons WHERE id IN (?)', [ids]);
      [credits] = await db.query(
        'SELECT work_id, person_id, role, affiliation_id FROM authorships WHERE person_id IN (?) ORDER BY work_id DESC LIMIT 5',
        [ids]
      );
    });

    after(async () => {
      if (db) await db.end();
    });

    test('a hidden person is answered as an unknown id', unlessSkipped(async () => {
      for (const { id } of hidden.slice(0, 5)) {
        for (const path of [`/persons/${id}`, `/persons/${id}/works`, `/persons/${id}/signatures`,
          `/persons/${id}/collaborators`, `/persons/${id}/network`, `/instructors/${id}`]) {
          const result = await fetchJson(path);
          assert.equal(result.status, 404, `${path} must be 404, got ${result.status}`);
        }
      }
    }));

    test('a work names its hidden contributor without a link or an identifier, affiliation kept', unlessSkipped(async () => {
      for (const credit of credits) {
        const person = hidden.find((entry) => entry.id === credit.person_id);
        const body = await assertNoHiddenPerson(`/works/${credit.work_id}`);
        const entries = body.authors.filter((author) => author.preferred_name === person.preferred_name);
        assert.ok(entries.length > 0, `work ${credit.work_id} still names ${person.id}`);
        for (const entry of entries) {
          assert.equal(entry.person_id, null);
          assert.deepEqual(entry.identifiers, { orcid: null, scopus_id: null, lattes_id: null });
        }
        const credited = entries.find((entry) => entry.role === credit.role);
        assert.equal(credited?.affiliation?.id ?? null, credit.affiliation_id, `work ${credit.work_id} keeps the printed affiliation`);
        const contributor = body.contributors.find((entry) => entry.preferred_name === person.preferred_name);
        assert.equal(contributor.person_id, null);
        await assertNoHiddenPerson(`/publications?work_id=${credit.work_id}`);
      }
    }));

    test('no listing returns a hidden person', unlessSkipped(async () => {
      const paths = ['/persons?limit=100', '/metrics/persons?limit=100', '/collaborations/top?limit=100', '/instructors?limit=100'];
      const workIds = credits.map((credit) => credit.work_id);
      if (workIds.length > 0) {
        const hiddenIds = hidden.map((person) => person.id);
        const [venues] = await db.query('SELECT DISTINCT venue_id FROM publications WHERE work_id IN (?) AND venue_id IS NOT NULL LIMIT 3', [workIds]);
        const [coauthors] = await db.query(
          'SELECT DISTINCT person_id FROM authorships WHERE work_id IN (?) AND person_id NOT IN (?) LIMIT 3', [workIds, hiddenIds]
        );
        for (const { venue_id: venueId } of venues) paths.push(`/venues/${venueId}`, `/venues/${venueId}/works?limit=100`);
        for (const { person_id: personId } of coauthors) {
          paths.push(`/persons/${personId}`, `/persons/${personId}/collaborators?min_collaborations=1&limit=100`,
            `/persons/${personId}/network?depth=2`);
        }
        for (const { affiliation_id: organizationId } of credits) {
          if (organizationId) paths.push(`/institutions/${organizationId}`);
        }
      }
      for (const person of hidden.slice(0, 5)) {
        const name = encodeURIComponent(person.preferred_name);
        paths.push(`/search/persons?q=${name}`, `/persons?q=${name}`, `/search/global?q=${name}`);
        if (person.signature_id) paths.push(`/signatures/${person.signature_id}/persons`, `/signatures/${person.signature_id}/works`);
        const suggestions = assertSuccess(await fetchJson(`/search/autocomplete?q=${name}&type=authors`), 'autocomplete').data.suggestions;
        assert.ok(!suggestions.some((entry) => entry.text === person.preferred_name), `autocomplete suggests hidden person ${person.id}`);
      }
      for (const path of paths) await assertNoHiddenPerson(path);
    }));
  });


  describe('Code review fixes (2026-12-29)', () => {
    const rawStatus = (target) => new Promise((resolve, reject) => {
      const http = require('node:http');
      const { hostname, port } = new URL(BASE_URL);
      const req = http.request({ hostname, port, path: target, method: 'GET' }, (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('error', reject);
      req.end();
    });

    test('work listings stay full although some works have no publication', async () => {
      const ru = assertSuccess(await fetchJson('/works?language=ru&limit=100'), 'works language=ru');
      assert.equal(ru.data.length, Math.min(100, ru.pagination.total), 'a page holds limit rows or the whole set');
      const byId = assertSuccess(await fetchJson('/works?sort_by=id&limit=100'), 'works sort_by=id');
      assert.equal(byId.data.length, 100);
    });

    test('untyped citations count as NEUTRAL, so the types add up to the total', async () => {
      assertSuccess(await fetchJson('/works/7539537/citations?type=ALL&limit=1'), 'citations type=ALL');
      const metrics = assertSuccess(await fetchJson('/works/7539537/metrics'), 'work metrics').data.citation_metrics;
      const sum = Object.values(metrics.citation_types).reduce((acc, value) => acc + Number(value || 0), 0);
      assert.equal(sum, metrics.total_citations_received);
    });

    test('institution relationships report full counts beside capped lists', async () => {
      const relationships = assertSuccess(await fetchJson('/institutions/2801108'), 'CNRS').data.relationships;
      for (const bucket of ['parents', 'children', 'related']) {
        assert.ok(relationships[bucket].length <= 200, `${bucket} list is capped at 200`);
        assert.ok(relationships[`${bucket}_count`] >= relationships[bucket].length, `${bucket}_count is a full total`);
      }
      assert.ok(relationships.children_count > 200, 'CNRS has more than 200 children');
      assert.ok(relationships.parents_count > 0, 'CNRS has parents');
    });

    test('venue search is literal, aliases survive an empty primary, and first_publish_year is exposed', async () => {
      const browse = assertSuccess(await fetchJson('/venues?limit=1'), 'venues browse');
      const percent = assertSuccess(await fetchJson('/venues?q=%25&limit=1'), 'venues q=%');
      assert.ok(percent.pagination.total < browse.pagination.total / 100, 'q=% matches only names with a literal %');
      const alias = assertSuccess(await fetchJson('/venues?search=&q=anthropology&limit=1'), 'venues search=&q=');
      assert.ok(alias.pagination.total < browse.pagination.total / 10, 'q applies when search is empty');
      assert.ok(Object.prototype.hasOwnProperty.call(browse.data[0], 'first_publish_year'));
    });

    test('publication filters: venue words, an empty DOI, and full-text filters before the cap', async () => {
      const venue = assertSuccess(await fetchJson('/publications?venue=Revista%20de%20Antropologia&limit=1'), 'venue filter');
      assert.ok(venue.pagination.total > 0, 'stopwords no longer empty the venue filter');
      const doi = assertSuccess(await fetchJson('/publications?doi=doi:&limit=1'), 'empty DOI');
      assert.equal(doi.pagination.total, 0);
      const preprints = assertSuccess(await fetchJson('/publications?q=history&type=PREPRINT&limit=1'), 'q with type');
      assert.ok(preprints.pagination.total > 0, 'type applies before the full-text cap');
      const detail = assertSuccess(await fetchJson('/publications/1390324'), 'publication detail');
      assert.equal(detail.data._links.self, '/publications/1390324');
    });

    test('person profiles: undated works never match a year bound, list rows keep their signature, the network fits the budget', async () => {
      const top = assertSuccess(await fetchJson('/metrics/persons?limit=1'), 'metrics/persons').data[0];
      const bounded = assertSuccess(await fetchJson(`/persons/${top.person_id}/works?year_to=1000&limit=100`), 'year_to=1000');
      assert.ok(bounded.data.every((row) => row.publication_year !== null && row.publication_year <= 1000));
      const search = assertSuccess(await fetchJson('/persons?q=marcel%20mauss&limit=5'), 'persons search');
      assert.ok(search.data.every((row) => Object.prototype.hasOwnProperty.call(row, 'name_signature')));
      const network = await fetchJson(`/persons/${top.person_id}/network?depth=3`);
      assertSuccess(network, 'network depth=3');
      assert.ok(network.duration < 5000, `network answered in ${network.duration} ms`);
    });

    test('a text parameter without a searchable word is a 400, and a malformed target a 404', async () => {
      const bang = await fetchJson('/search/works?q=!!');
      assert.equal(bang.status, 400);
      assert.equal(bang.body.code, 'VALIDATION_ERROR');
      assert.equal(await rawStatus('//[?x=1'), 404);
    });

    test('pagination flags follow the served offset', async () => {
      const first = assertSuccess(await fetchJson('/venues/1012121/works?limit=10'), 'venue works');
      const total = first.pagination.total;
      const last = assertSuccess(await fetchJson(`/venues/1012121/works?limit=10&offset=${total - 10}`), 'last window');
      assert.equal(last.pagination.hasNext, false);
      assert.equal(last.pagination.hasPrev, true);
    });
  });
  after(() => {});
});
