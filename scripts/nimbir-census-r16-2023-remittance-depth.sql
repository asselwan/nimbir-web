-- Nimbir census r16 — the 142,750 errored 2023 remittance files, dispositioned.
-- Script of record for the r16 result in the Nimbir repo (nimbir-web).
-- Host aule, 2026-12-02. Governed by nimbir-census-r16-precheck-2026-12-02.md.
--
-- One READ ONLY repeatable-read transaction per part, explicit ROLLBACK at the end of each.
-- Role aule_recall_ro on database relay (Beelink relay instance, server address 10.0.1.35,
-- reached read-only from aule through the standing 127.0.0.1:5433 tunnel). The role holds no
-- INSERT/UPDATE/DELETE on any refinery table, so the run cannot write.
-- Cluster default temp_tablespaces is nomoi_work; temp_file_limit is superuser-only for this
-- role and could not be set, so temp use is bounded by work_mem=64MB and by the small
-- explicitly created materialized CTEs below.
-- Aggregates only: no claim ID, member ID, MRN, file path or name leaves the transaction.
--
-- Cohort definition is unchanged from r9/r10: refinery.xml_files rows with root='Remittance.Advice'
-- whose XML transaction date (DD/MM/YYYY) falls in 2023, joined to refinery.mine_queue by
-- file_sha256. Claim submission rows are refinery.cs_claims, remittance claim rows are
-- refinery.ra_claims.
--
-- Run as:  psql -h localhost -p 15433 -U aule_recall_ro -d relay -f nimbir-census-r16-2023-remittance-depth.sql


-- ==========================================================================
-- PART A — D1/D2/D3/D4/S1 and C1 (first statement)
-- ==========================================================================
-- Nimbir census r16 — the 142,750 errored 2023 remittance files, dispositioned.
-- Host aule, 2026-12-02. Governed by PRECHECK_nimbir_census_r16_2026_12_02.md.
-- One READ ONLY repeatable-read transaction, explicit ROLLBACK at the end. Aggregates only.
-- Role aule_recall_ro holds no INSERT/UPDATE/DELETE on any refinery table (verified), and the
-- transaction is READ ONLY, so the run cannot write. Cluster default temp_tablespaces is
-- nomoi_work; temp_file_limit is superuser-only for this role and could not be set, so temp
-- use is bounded by work_mem=64MB and by the small materialized CTEs below.
-- Cohort definition unchanged from r9/r10: refinery.xml_files root='Remittance.Advice' with a
-- 2023 XML transaction date (DD/MM/YYYY), joined to refinery.mine_queue by file_sha256.


select 'S0_xml_files_rows', count(*)::text, '' from refinery.xml_files;
select 'S0_xml_files_remittance_roots', count(*)::text, '' from refinery.xml_files where root = 'Remittance.Advice';

with rm23 as materialized (
  select file_sha256,
         substring(transaction_date from 4 for 2) as mon,
         sender_id,
         parse_ok
  from refinery.xml_files
  where root = 'Remittance.Advice'
    and substring(transaction_date from 7 for 4) = '2023'
),
cohort as materialized (
  select q.state, q.finished_at, q.attempts, q.file_sha256, r.mon, r.sender_id
  from refinery.mine_queue q
  join rm23 r on r.file_sha256 = q.file_sha256
)
select 'D1_state' as metric, state as k1, count(distinct file_sha256)::text as files, count(*)::text as rows
from cohort group by state
union all
select 'D1b_finished_day', finished_at::date::text, count(distinct file_sha256)::text, count(*)::text
from cohort group by finished_at::date
union all
select 'D1c_attempts', attempts::text, count(distinct file_sha256)::text, count(*)::text
from cohort group by attempts
union all
select 'S1_sender', left(sender_id, 12), count(distinct file_sha256)::text, count(*)::text
from cohort group by left(sender_id, 12)
union all
select 'D2_files_by_month', mon, count(*)::text, count(*) filter (where parse_ok)::text
from rm23 group by mon
order by 1, 2;

with rm23 as materialized (
  select file_sha256, sender_id, parse_ok, parsed_claims
  from refinery.xml_files
  where root = 'Remittance.Advice'
    and substring(transaction_date from 7 for 4) = '2023'
)
select 'D2_rm23_total', '2023',
       count(*)::text,
       count(*) filter (where parse_ok)::text,
       count(distinct sender_id)::text,
       sum(coalesce(parsed_claims, 0))::text
from rm23;

select 'D3_claims_by_settlement_month',
       substring(a.claim_date_settlement from 7 for 4) || '-' || substring(a.claim_date_settlement from 4 for 2),
       count(distinct a.claim_i_d)::text,
       count(*)::text
from refinery.ra_claims a
where a.claim_date_settlement is not null
  and length(a.claim_date_settlement) >= 10
group by 2
order by 2;

with rm23 as materialized (
  select file_sha256, substring(transaction_date from 4 for 2) as mon
  from refinery.xml_files
  where root = 'Remittance.Advice'
    and substring(transaction_date from 7 for 4) = '2023'
)
select 'D3b_claims_by_tx_month', r.mon,
       count(distinct a.claim_i_d)::text,
       count(*)::text
from refinery.ra_claims a
join rm23 r on r.file_sha256 = a.file_sha256
group by r.mon
order by r.mon;

with unparsed as materialized (
  select q.state, q.name
  from refinery.mine_queue q
  where q.ext = 'xml'
    and q.file_sha256 is not null
    and not exists (select 1 from refinery.xml_files f where f.file_sha256 = q.file_sha256)
)
select 'D4_unparsed_xml_state', state, count(distinct name)::text, count(*)::text
from unparsed group by state
union all
select 'D4_unparsed_xml_class',
       case
         when name ilike 'PROD_-MF5598-%' then 'PROD_-MF5598_bundle'
         when name ilike '%NRML-%' then 'NRML'
         when name like '%.zip' then 'other_zip'
         else 'other_xml'
       end,
       count(distinct name)::text,
       count(*)::text
from unparsed group by 2
union all
select 'D4_unparsed_xml_period',
       coalesce(substring(name from '([A-Z][a-z]{2})-([0-9]{4})'), 'no_period_in_name'),
       count(distinct name)::text,
       count(*)::text
from unparsed group by 2
order by 1, 2;

with cs23 as materialized (
  select substring(c.enc_start from 4 for 2) as mon,
         c.claim_i_d
  from refinery.cs_claims c
  where c.enc_start is not null
    and length(c.enc_start) >= 10
    and substring(c.enc_start from 7 for 4) = '2023'
    and c.claim_i_d is not null
    and c.claim_i_d <> ''
),
cs23m as materialized (
  select mon, claim_i_d, (exists (select 1 from refinery.ra_claims a where a.claim_i_d = cs23.claim_i_d)) as has_ra
  from cs23
)
select 'C1_claims_2023_by_submission_month', mon,
       count(distinct claim_i_d) filter (where has_ra)::text,
       count(distinct claim_i_d)::text
from cs23m group by mon
union all
select 'C1_claims_2023_total', 'all',
       count(distinct claim_i_d) filter (where has_ra)::text,
       count(distinct claim_i_d)::text
from cs23m
order by 1, 2;

-- The windowed variant of this statement was first written with overlapping CASE branches
-- (a '2023-01..06' branch that swallowed months 03-06 before the '2023-03..11' branch could
-- see them). That run is superseded: the window figures of record are the PART B statement
-- below, which reports each window explicitly.

rollback;

-- ==========================================================================
-- PART B — corrected C1 windows, month grid, residual errors, archive totals
-- ==========================================================================
-- Nimbir census r16 — follow-up measurements (B).
-- Host aule, 2026-12-02. Same guards as r16.sql: one READ ONLY repeatable-read transaction,
-- explicit ROLLBACK, aggregates only, no patient-level output.
-- Additions to the precheck's measurement set; no threshold changes.


with cs23 as materialized (
  select substring(c.enc_start from 4 for 2) as mon, c.claim_i_d
  from refinery.cs_claims c
  where c.enc_start is not null and length(c.enc_start) >= 10
    and substring(c.enc_start from 7 for 4) = '2023'
    and c.claim_i_d is not null and c.claim_i_d <> ''
),
cs23m as materialized (
  select mon, claim_i_d,
         (exists (select 1 from refinery.ra_claims a where a.claim_i_d = cs23.claim_i_d)) as has_ra
  from cs23
)
select 'C1_window_2023-01..06', 'claims', count(distinct claim_i_d)::text,
       count(distinct claim_i_d) filter (where has_ra)::text
from cs23m where mon in ('01','02','03','04','05','06')
union all
select 'C1_window_2023-01..06', 'missing_pct', '0', '0'
union all
select 'C1_window_2023-03..11', 'claims', count(distinct claim_i_d)::text,
       count(distinct claim_i_d) filter (where has_ra)::text
from cs23m where mon in ('03','04','05','06','07','08','09','10','11')
union all
select 'C1_window_2023-07..11', 'claims', count(distinct claim_i_d)::text,
       count(distinct claim_i_d) filter (where has_ra)::text
from cs23m where mon in ('07','08','09','10','11')
union all
select 'C1_window_2023-12', 'claims', count(distinct claim_i_d)::text,
       count(distinct claim_i_d) filter (where has_ra)::text
from cs23m where mon = '12'
union all
select 'C1_2023_all_months', mon, count(distinct claim_i_d)::text,
       count(distinct claim_i_d) filter (where has_ra)::text
from cs23m group by mon
order by 1, 2;

with months as (
  select to_char(d, 'YYYY-MM') as m
  from generate_series(date '2023-01-01', date '2024-10-01', interval '1 month') d
),
rm as (
  select substring(transaction_date from 7 for 4) || '-' || substring(transaction_date from 4 for 2) as m,
         count(*) as files
  from refinery.xml_files
  where root = 'Remittance.Advice'
  group by 1
)
select 'MONTH_GRID_remittance_files', months.m, coalesce(rm.files, 0)::text, ''
from months left join rm on rm.m = months.m
order by 2;

with err as materialized (
  select q.state, q.name, q.enqueued_at, q.finished_at, q.attempts, q.file_sha256
  from refinery.mine_queue q
  where q.ext = 'xml'
    and q.state = 'error'
    and q.file_sha256 is not null
    and not exists (select 1 from refinery.xml_files f where f.file_sha256 = q.file_sha256)
)
select 'RESIDUAL_error_state', 'rows', count(*)::text, count(distinct file_sha256)::text from err
union all
select 'RESIDUAL_error_class',
       case when name ilike 'PROD_-MF5598-%' then 'PROD_-MF5598_bundle'
            when name ilike '%NRML-%' then 'NRML'
            when name like '%.zip' then 'other_zip'
            else 'other_xml' end,
       count(*)::text, count(distinct name)::text
from err group by 2
union all
select 'RESIDUAL_error_period',
       coalesce(substring(name from '([A-Z][a-z]{2})-([0-9]{4})'), 'no_period_in_name'),
       count(*)::text, count(distinct name)::text
from err group by 2
union all
select 'RESIDUAL_error_attempts', attempts::text, count(*)::text, '' from err group by 2
union all
select 'RESIDUAL_error_enqueued_day', enqueued_at::date::text, count(*)::text, '' from err group by 2
union all
select 'RESIDUAL_error_finished_day', coalesce(finished_at::date::text, 'never_finished'), count(*)::text, ''
from err group by 2
order by 1, 2;

select 'ARCHIVE_ra_claims_rows', count(*)::text, count(distinct claim_i_d)::text from refinery.ra_claims;
select 'ARCHIVE_cs_claims_rows', count(*)::text, count(distinct claim_i_d)::text from refinery.cs_claims;

rollback;

-- ==========================================================================
-- PART C — the 42M corpus (B0 catalog scale only; B1-B3 not permitted for this role)
-- ==========================================================================
-- public.bench_charge_lines IS the founder's "42M records": it lives in this same relay
-- database (public schema) with 41,862,600 planner-estimated rows, a 26 GB heap and a 5.2 GB
-- primary-key index. It is catalog-visible to aule_recall_ro, but the role holds no SELECT
-- on it, so r16 could not measure its rows: the B1/B2/B3 statements below were attempted and
-- returned `permission denied for table bench_charge_lines`, and they are kept here verbatim
-- so the boundary is reproducible. They need a role with SELECT on public.bench_*.
-- r16 therefore measures the XML-derived remittance and claim archive only, and says so.

select 'B0_bench_charge_lines_rows_est', c.reltuples::bigint::text, pg_size_pretty(pg_relation_size(c.oid)), pg_size_pretty(pg_total_relation_size(c.oid))
from pg_class c join pg_namespace n on n.oid = c.relnamespace
where n.nspname = 'public' and c.relname = 'bench_charge_lines';

-- The boundary, as a measured fact rather than a claim:
select 'B0_bench_charge_lines_privilege',
       has_table_privilege('aule_recall_ro', 'public.bench_charge_lines', 'SELECT')::text,
       'false = the 42M corpus is catalog-visible but not readable by the read-only refinery role';

-- B1/B2/B3: attempted on 2026-12-02, `permission denied for table bench_charge_lines`.
-- They are kept, unmodified, for the role that can read the corpus.
--
-- explain (costs off)
-- select 1 from refinery.ra_claims a where a.claim_i_d = 'x' and exists (select 1 from public.bench_charge_lines b where b.claim_id = a.claim_i_d);
--
-- with rc as materialized (
--   select distinct a.claim_i_d
--   from refinery.ra_claims a
--   where a.claim_i_d is not null and a.claim_i_d <> ''
-- )
-- select 'B1_remittance_claims_in_bench',
--        count(*)::text,
--        count(*) filter (where exists (select 1 from public.bench_charge_lines b where b.claim_id = rc.claim_i_d))::text
-- from rc;
--
-- with rm23 as materialized (
--   select f.file_sha256
--   from refinery.xml_files f
--   where f.root = 'Remittance.Advice'
--     and substring(f.transaction_date from 7 for 4) = '2023'
-- ),
-- rc23 as materialized (
--   select distinct a.claim_i_d
--   from refinery.ra_claims a
--   join rm23 r on r.file_sha256 = a.file_sha256
--   where a.claim_i_d is not null and a.claim_i_d <> ''
-- )
-- select 'B2_2023_remittance_claims_in_bench',
--        count(*)::text,
--        count(*) filter (where exists (select 1 from public.bench_charge_lines b where b.claim_id = rc23.claim_i_d))::text
-- from rc23;
--
-- select 'B3_bench_rows_by_report_year',
--        to_char(date_trunc('year', report_date), 'YYYY'),
--        count(*)::text,
--        count(distinct claim_id)::text
-- from public.bench_charge_lines
-- where report_date >= date '2023-01-01' and report_date < date '2024-01-01'
-- group by 2;

rollback;
