-- nimbir-spine-42m-deep-pass.sql — the exact read-only queries behind
-- nimbir-spine-42m-deep-pass-2026-12-02.md / .json
--
-- Ask 8d1c01340b58b7d7ee37 (2026-11-18): "I still feel there is more to nimbir and 42M records".
-- Run 2026-12-01/02 on aule against the serving claims spine (Beelink host) and a read-only copy of
-- the coverage index. Every statement is an aggregate: no patient rows are selected, written or exported.
--
-- Transport: .tools/recall-pg-psql -f scripts/nimbir-spine-42m-deep-pass.sql
-- Set work_mem/temp_file_limit on a shared host: the hash aggregates below are bounded, and the
-- statement timeouts keep a single slow pass from holding the serving database.

SET statement_timeout = '480s';
SET work_mem = '256MB';
SET temp_file_limit = '8GB';

-- ---------------------------------------------------------------------------
-- F1  patient continuity (the v31 open fact)
-- ---------------------------------------------------------------------------
SELECT count(DISTINCT mrn) AS patients_with_a_claim
FROM bench_charge_lines WHERE claim_id IS NOT NULL AND btrim(claim_id) <> '';

WITH pairs AS (SELECT DISTINCT mrn, claim_id
               FROM bench_charge_lines WHERE claim_id IS NOT NULL AND btrim(claim_id) <> ''),
     per_pat AS (SELECT mrn, count(*) AS claims_per_patient FROM pairs GROUP BY mrn)
SELECT claims_per_patient, count(*) AS patients FROM per_pat GROUP BY 1 ORDER BY 1;

SELECT count(*) AS patients,
       count(*) FILTER (WHERE (max_year - min_year) >= 1) AS pat_multi_year,
       count(*) FILTER (WHERE (max_year - min_year) >= 3) AS pat_3plus_year,
       min(mn)::date AS earliest, max(mx)::date AS latest
FROM (SELECT mrn, min(report_date) AS mn, max(report_date) AS mx,
             EXTRACT(year FROM min(report_date))::int AS min_year,
             EXTRACT(year FROM max(report_date))::int AS max_year
      FROM bench_charge_lines GROUP BY mrn) t;

-- ---------------------------------------------------------------------------
-- F2  claim-link coverage: what fraction of the spine can be joined to adjudication
-- ---------------------------------------------------------------------------
SELECT (claim_id IS NULL OR btrim(claim_id) = '') AS unlinked, count(*) AS lines,
       round(sum(cost), 0) AS cost, round(sum(price), 0) AS price,
       count(*) FILTER (WHERE btrim(coalesce(principal_diagnosis, '')) = '') AS no_dx_lines
FROM bench_charge_lines GROUP BY 1;

SELECT fin_class, count(*) AS lines, round(sum(cost), 0) AS cost, round(sum(price), 0) AS price
FROM bench_charge_lines WHERE claim_id IS NULL OR btrim(claim_id) = ''
GROUP BY 1 ORDER BY lines DESC LIMIT 12;

SELECT count(*) FROM claim_trajectory_summary t
WHERE EXISTS (SELECT 1 FROM (SELECT DISTINCT claim_id FROM bench_charge_lines
                             WHERE claim_id IS NOT NULL AND btrim(claim_id) <> '') d
              WHERE d.claim_id = t.claim_id);

-- ---------------------------------------------------------------------------
-- F3  documentation-gap audit, line level and claim level
-- ---------------------------------------------------------------------------
SELECT count(*) AS lines,
  count(*) FILTER (WHERE btrim(coalesce(principal_diagnosis, '')) = '') AS line_no_principal_dx,
  round(100.0 * count(*) FILTER (WHERE btrim(coalesce(principal_diagnosis, '')) = '') / count(*), 2) AS pct_no_principal_dx,
  count(*) FILTER (WHERE btrim(coalesce(principal_diagnosis, '')) = '' AND btrim(coalesce(drg_code, '')) <> '') AS line_drg_no_dx,
  count(*) FILTER (WHERE btrim(coalesce(principal_diagnosis, '')) = '' AND btrim(coalesce(cdmschedpharm_code, '')) <> '') AS line_pharm_no_dx,
  count(*) FILTER (WHERE btrim(coalesce(principal_diagnosis, '')) = '' AND btrim(coalesce(cpt_code, '')) <> '') AS line_cpt_no_dx,
  count(*) FILTER (WHERE btrim(coalesce(cpt_code, '')) = '' AND btrim(coalesce(drg_code, '')) <> '') AS line_drg_no_cpt,
  count(*) FILTER (WHERE btrim(coalesce(age, '')) = '') AS line_no_age,
  count(*) FILTER (WHERE admit_date IS NULL) AS line_no_admit_date,
  count(*) FILTER (WHERE discharge_date IS NULL) AS line_no_discharge_date,
  round(sum(cost) FILTER (WHERE btrim(coalesce(principal_diagnosis, '')) = ''), 0) AS cost_on_undx_lines,
  round(sum(cost), 0) AS total_cost, round(sum(price), 0) AS total_price
FROM bench_charge_lines;

WITH cl AS (
  SELECT claim_id, count(*) lines,
    bool_or(btrim(coalesce(principal_diagnosis, '')) <> '')     AS any_dx,
    bool_or(btrim(coalesce(cdmschedpharm_code, '')) <> '')      AS any_pharm,
    bool_or(btrim(coalesce(drg_code, '')) <> '')                AS any_drg,
    bool_or(btrim(coalesce(cpt_code, '')) <> '')                AS any_cpt,
    bool_or(admit_date IS NOT NULL)                             AS any_admit,
    bool_or(discharge_date IS NOT NULL)                         AS any_disch,
    sum(cost) cost, sum(price) price
  FROM bench_charge_lines WHERE claim_id IS NOT NULL AND btrim(claim_id) <> '' GROUP BY claim_id)
SELECT count(*) AS claims, round(avg(lines), 2) AS avg_lines_per_claim,
  count(*) FILTER (WHERE NOT any_dx) AS c_no_dx_anywhere, sum(cost) FILTER (WHERE NOT any_dx) AS cost_no_dx_claims,
  count(*) FILTER (WHERE any_pharm AND NOT any_dx) AS c_pharm_no_dx, sum(cost) FILTER (WHERE any_pharm AND NOT any_dx) AS cost_pharm_no_dx,
  count(*) FILTER (WHERE any_drg AND NOT any_dx) AS c_drg_no_dx,   sum(cost) FILTER (WHERE any_drg AND NOT any_dx) AS cost_drg_no_dx,
  count(*) FILTER (WHERE NOT any_cpt) AS c_no_cpt,                 sum(cost) FILTER (WHERE NOT any_cpt) AS cost_no_cpt,
  count(*) FILTER (WHERE any_drg AND NOT any_cpt) AS c_drg_no_cpt, sum(cost) FILTER (WHERE any_drg AND NOT any_cpt) AS cost_drg_no_cpt,
  count(*) FILTER (WHERE NOT any_admit) AS c_no_admit_date,
  count(*) FILTER (WHERE NOT any_disch) AS c_no_discharge_date
FROM cl;

-- ---------------------------------------------------------------------------
-- F5 / F6  denial economics and families
-- ---------------------------------------------------------------------------
SELECT count(*) AS claims, count(*) FILTER (WHERE denied > 0) AS denied_claims,
       round(sum(denied), 0) AS sum_denied, round(sum(paid), 0) AS sum_paid,
       count(DISTINCT status_label) AS distinct_status_labels
FROM bench_latest_claim_status;

SELECT family, count(*) AS claims,
       count(*) FILTER (WHERE family LIKE 'Denied%') AS hard_denied_claims,
       round(sum(denied), 0) AS denied_amt, round(sum(paid), 0) AS paid_amt
FROM (SELECT regexp_replace(status_label, ' · resubmitted x[0-9]+$', '', 'g') AS family, denied, paid
      FROM bench_latest_claim_status) t
GROUP BY 1 ORDER BY sum(denied) DESC LIMIT 20;

SELECT count(*) AS claims, count(*) FILTER (WHERE ever_denied) AS ever_denied,
       count(*) FILTER (WHERE ever_denied AND ever_paid) AS denied_then_paid,
       round(100.0 * count(*) FILTER (WHERE ever_denied AND ever_paid)
             / NULLIF(count(*) FILTER (WHERE ever_denied), 0), 2) AS pct_denied_also_paid,
       min(first_report_date) AS first_seen, max(last_report_date) AS last_seen,
       count(*) FILTER (WHERE span_days > 365) AS claims_span_gt_1y,
       round(avg(span_days), 1) AS avg_span_days
FROM claim_trajectory_summary;

-- ---------------------------------------------------------------------------
-- F8  the time axis
-- ---------------------------------------------------------------------------
SELECT min(report_date) AS mn, max(report_date) AS mx, count(report_date) AS n_nonnull,
       count(DISTINCT report_date) AS n_distinct FROM bench_charge_lines;
SELECT date_trunc('year', service_date) AS yr, count(*) FROM bench_charge_lines
WHERE service_date IS NOT NULL GROUP BY 1 ORDER BY 1;

-- ---------------------------------------------------------------------------
-- F7  coverage index (read-only SQLite snapshot of the canonical coverage.sqlite)
-- ---------------------------------------------------------------------------
--   python3 - <<'EOF'
--   import sqlite3
--   db = sqlite3.connect('file:/mnt/nomoi-work/recall/coverage.sqlite?mode=ro', uri=True)
--   print(db.execute("select count(*), sum(mined_by is not null) from files").fetchone())
--   EOF
--   ...and the same per classification, plus the mining-lane split:
--   select mined_by, count(*) from files where mined_by is not null group by 1;
--   select * from coverage_runs order by run_at desc limit 3;
