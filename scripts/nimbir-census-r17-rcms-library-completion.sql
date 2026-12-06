-- Nimbir census r17 — the RCMS library completion census.
-- Script of record for the r17 result in the Nimbir repo (nimbir-web).
-- Host ainur (Beelink), 2026-12-06. Governed by nimbir-census-r17-precheck-2026-12-06.md.
--
-- One READ ONLY repeatable-read transaction per part, explicit ROLLBACK at the end of each.
-- Role aule_recall_ro on database relay (Beelink relay instance), entered with
--   SET LOCAL ROLE aule_recall_ro
-- inside a READ ONLY transaction, so the r16 permission boundary is reproduced exactly:
-- the session cannot write (transaction mode) and the role cannot write (its grants).
-- The role holds no SELECT on public.bench_charge_lines (the 42M corpus); that boundary is
-- re-verified in PART D and is NOT worked around.
-- Cluster default temp_tablespaces is nomoi_work; temp use is bounded by work_mem=64MB.
-- Aggregates only: no claim ID, member ID, MRN, file name, file path or document text leaves
-- the transaction. Cells under 30 are not reported.
--
-- Library population: refinery.rcms_landed (distinct sha256) — the RCMS library that landed
-- from the Aman drop. Mine state: refinery.mine_queue for the same SHA. A landed SHA is
-- MINED when it has a refinery.doc_text row or a refinery.xml_files row.
--
-- Run as:  docker exec -i recall-pg16-beelink psql -U relay -d relay -X -At -F'|' -f -

\set ON_ERROR_STOP on

-- ==========================================================================
-- PART D — boundary re-verification (first, cheap)
-- ==========================================================================
begin transaction isolation level repeatable read read only;
set local role aule_recall_ro;
select 'D0_boundary',
       'role'::text,
       current_user::text,
       has_table_privilege('aule_recall_ro','public.bench_charge_lines','SELECT')::text,
       (select count(*)::text from refinery.rcms_landed),
       (select count(*)::text from refinery.mine_queue);
rollback;

-- ==========================================================================
-- PART A — D1 library size, D2 disposition, D3 mined coverage, D4 residual, D5 priority band
-- ==========================================================================
begin transaction isolation level repeatable read read only;
set local role aule_recall_ro;
set local work_mem = '64MB';
set local max_parallel_workers_per_gather = 0;
set local statement_timeout = '45min';

create temporary table r17_landed on commit drop as
  select sha256, top_folder, drop_day, size_bytes from refinery.rcms_landed;
create index on r17_landed (sha256);
analyze r17_landed;

create temporary table r17_queue on commit drop as
  select file_sha256,
         bool_or(state in ('pending','claimed','running')) as claimable,
         bool_or(state = 'error')                   as errored,
         bool_or(state = 'done')                    as done,
         bool_or(state = 'skipped')                 as skipped,
         max(coalesce(priority,0))                  as priority,
         count(*)                                   as rows
  from refinery.mine_queue group by file_sha256;
create index on r17_queue (file_sha256);
analyze r17_queue;

create temporary table r17_linked on commit drop as
  select file_sha256 from refinery.doc_text
  union
  select file_sha256 from refinery.xml_files;
create index on r17_linked (file_sha256);
analyze r17_linked;

create temporary table r17_lib on commit drop as
  select l.sha256, l.top_folder, l.drop_day, coalesce(l.size_bytes,0) as size_bytes,
         (q.file_sha256 is not null)      as queued,
         coalesce(q.claimable,false)      as claimable,
         coalesce(q.errored,false)        as errored,
         coalesce(q.done,false)           as done,
         coalesce(q.skipped,false)        as skipped,
         coalesce(q.priority,0)           as priority,
         coalesce(q.rows,0)               as queue_rows,
         (k.file_sha256 is not null)      as mined
  from r17_landed l
  left join r17_queue  q on q.file_sha256 = l.sha256
  left join r17_linked k on k.file_sha256 = l.sha256;
create index on r17_lib (top_folder);
create index on r17_lib (drop_day);
analyze r17_lib;

-- D1 — library size
select 'D1_library' as metric,
       count(*)::text as distinct_sha,
       count(distinct top_folder)::text as folders,
       count(distinct drop_day)::text as drop_days,
       sum(size_bytes)::text as bytes
from r17_lib;

-- D1b — per top_folder (RCMS source folders), report the folders with >= 30 landed SHA
select 'D1b_folder' as metric,
       top_folder,
       count(*)::text as distinct_sha,
       sum(size_bytes)::text as bytes
from r17_lib group by top_folder having count(*) >= 30 order by count(*) desc;

-- D1c — per drop_day, days with >= 30 landed SHA
select 'D1c_dropday' as metric,
       drop_day,
       count(*)::text as distinct_sha,
       sum(size_bytes)::text as bytes
from r17_lib group by drop_day having count(*) >= 30 order by drop_day;

-- D2 — disposition of the landed library: mine state bucket x mined flag
select 'D2_state' as metric,
       case when not queued then 'not_enqueued'
            when claimable then 'queued_claimable'
            when errored   then 'queued_errored'
            when done      then 'queued_done'
            when skipped   then 'queued_skipped'
            else 'queued_other' end as k1,
       count(*)::text as distinct_sha,
       sum(queue_rows)::text as queue_rows,
       count(*) filter (where mined)::text as mined_sha,
       count(*) filter (where not mined)::text as unmined_sha
from r17_lib group by 2 order by 3 desc;

-- D3 — mined coverage
select 'D3_coverage' as metric,
       count(*)::text as landed_sha,
       count(*) filter (where mined)::text as mined_sha,
       count(*) filter (where not mined)::text as unmined_sha,
       round(100.0 * count(*) filter (where mined) / nullif(count(*),0), 2)::text as mined_pct,
       sum(size_bytes) filter (where mined)::text as mined_bytes,
       sum(size_bytes) filter (where not mined)::text as unmined_bytes
from r17_lib;

-- D4 — residual: the named unmined remainder
select 'D4_residual' as metric,
       case when not queued      then 'never_enqueued'
            when claimable       then 'queued_still_claimable'
            when errored         then 'queued_errored_not_done'
            else 'other_unmined' end as k1,
       count(*)::text as distinct_sha,
       sum(size_bytes)::text as bytes
from r17_lib where not mined group by 2 order by 3 desc;

-- D5 — priority band: the RCMS band is queued at priority 50..100, the rest below 50
select 'D5_band' as metric,
       case when priority >= 50 then 'rcms_band_50_100'
            when priority > 0    then 'band_1_49'
            else 'band_0_or_unset' end as k1,
       count(*)::text as distinct_sha,
       sum(queue_rows)::text as queue_rows,
       count(*) filter (where mined)::text as mined_sha,
       count(*) filter (where not mined)::text as unmined_sha,
       min(priority)::text as min_priority,
       max(priority)::text as max_priority
from r17_lib group by 2 order by 3 desc;

rollback;

-- ==========================================================================
-- PART B — D6 the mined spine: what Nimbir actually receives
-- ==========================================================================
begin transaction isolation level repeatable read read only;
set local role aule_recall_ro;
set local work_mem = '64MB';
set local max_parallel_workers_per_gather = 0;
set local statement_timeout = '45min';

select 'D6a_doc_text' as metric, 'rows'::text as k1, count(*)::text as n from refinery.doc_text;

select 'D6b_doc_extractor' as metric,
       coalesce(extractor,'(null)') as k1,
       count(*)::text as n,
       sum(size_bytes)::text as bytes
from refinery.doc_text group by 2 having count(*) >= 30 order by count(*) desc;

select 'D6c_doc_doctype' as metric,
       coalesce(doctype,'(null)') as k1,
       count(*)::text as n
from refinery.doc_text group by 2 having count(*) >= 30 order by count(*) desc;

select 'D6d_doc_ext' as metric,
       coalesce(lower(ext),'(null)') as k1,
       count(*)::text as n,
       sum(size_bytes)::text as bytes
from refinery.doc_text group by 2 having count(*) >= 30 order by count(*) desc;

select 'D6e_xml_files' as metric, 'rows'::text as k1, count(*)::text as n from refinery.xml_files;

select 'D6f_xml_root' as metric,
       coalesce(root,'(null)') as k1,
       count(*)::text as n,
       count(distinct file_sha256)::text as files,
       sum(coalesce(parsed_claims,0))::text as parsed_claims,
       count(*) filter (where parse_ok)::text as parse_ok_rows,
       count(*) filter (where not parse_ok)::text as parse_failed_rows
from refinery.xml_files group by 2 having count(*) >= 30 order by count(*) desc;

select 'D6g_xml_parse_ok' as metric,
       case when parse_ok then 'parse_ok' else 'parse_failed' end as k1,
       count(*)::text as n
from refinery.xml_files group by 2;

-- the spine tables, with the distinct source-file coverage each one rests on
select 'D6h_spine' as metric, 'cs_claims'::text as k1,
       count(*)::text as rows, count(distinct file_sha256)::text as files,
       min(enc_start)::text as span_min, max(enc_start)::text as span_max
from refinery.cs_claims
union all
select 'D6h_spine', 'cs_diagnoses', count(*)::text, count(distinct file_sha256)::text, '', ''
from refinery.cs_diagnoses
union all
select 'D6h_spine', 'cs_activities', count(*)::text, count(distinct file_sha256)::text, '', ''
from refinery.cs_activities
union all
select 'D6h_spine', 'ra_claims', count(*)::text, count(distinct file_sha256)::text, min(claim_date_settlement)::text, max(claim_date_settlement)::text
from refinery.ra_claims
union all
select 'D6h_spine', 'ra_activities', count(*)::text, count(distinct file_sha256)::text, '', ''
from refinery.ra_activities;

-- the claims-lifecycle coverage of the mined library, by year of the encounter start
select 'D6i_cs_claims_by_year' as metric,
       substr(enc_start,1,4) as k1,
       count(*)::text as rows,
       count(distinct file_sha256)::text as files
from refinery.cs_claims
where enc_start ~ '^[0-9]{4}'
group by 2 having count(*) >= 30 order by 2;

rollback;

-- ==========================================================================
-- PART C — D7 the RCM kind census (the taxonomy of .tools/lib/rcm_kind.py, in-transaction)
-- ==========================================================================
-- The taxonomy is applied to the mined document set INSIDE the transaction so that no file
-- name leaves it: only per-kind counts and byte volumes are returned. The rules and their
-- order are ported from lib/rcm_kind.py unchanged, with two recorded adaptations:
--   (a) Postgres POSIX ERE has no \b or \s; \b is ported as \m (start of word) and \s as
--       [[:space:]];
--   (b) lib/rcm_kind.py also matches on a "bucket"/"family" column that does not exist on
--       refinery.doc_text, so only the name rules fire here; the bucket rules are a subset
--       of the same kind list and cannot move a document to a different kind than its name
--       rules already chose, except where the name has no rule at all.
begin transaction isolation level repeatable read read only;
set local role aule_recall_ro;
set local work_mem = '64MB';
set local max_parallel_workers_per_gather = 0;
set local statement_timeout = '45min';

with mined as (
  select coalesce(name,'') as name, coalesce(lower(ext),'') as ext, coalesce(size_bytes,0) as size_bytes,
         coalesce(extractor,'') as extractor, coalesce(doctype,'') as doctype
  from refinery.doc_text
),
classified as (
  select m.size_bytes,
    case
      when m.name ~ 'synthetic_recall_ship'                                         then 'synthetic_test'
      when m.extractor ilike '%dicom%' or m.doctype ilike '%dicom%'                 then 'imaging_dicom'
      when m.name ~ 'technical.?rejection|haad.?validation|validation.?error'        then 'technical_rejection'
      when m.name ~ 'scrubber|tachyhealth'                                           then 'claim_scrubber'
      when m.name ~ 'claim.?status|stp_clm|claimstatus'                             then 'claim_status'
      when m.name ~ 'outst?a?n?ding|outstding|non.?rec|oplt'                        then 'outstanding'
      when m.name ~ 'unbill'                                                         then 'unbilled'
      when m.name ~ '\mhold|hold[_ -]|_hold|holds|edit.?report|hold-edit'           then 'hold_edit'
      when m.name ~ 'denial|denied|reject|rejection'                                 then 'denial_rejection'
      when m.name ~ '\matb\m|atb[-_ ]|aging|ageing|receivable|\mar[-_ ]'            then 'ar_aging_atb'
      when m.name ~ 'remit|\mra[-_ ]|payment|settle|\meob\m|reconcil'                then 'remittance_payment'
      when m.name ~ 'resub|re-sub|coding|cpt|icd|drg'                               then 'resubmission_coding'
      when m.name ~ 'shafafiya|transmi|submission|submitted'                         then 'shafafiya_submission'
      when m.name ~ 'late.?charge|late.?claim'                                       then 'late_charges'
      when m.name ~ '\mmva\m|mva[-_ ]|motor.?vehicle|police'                         then 'mva'
      when m.name ~ '\mpfs\m|pfs[-_ ]|rcms|revenue.?cycle|\mrcm\m|rcm[-_ ]'         then 'pfs_rcms'
      when m.name ~ 'prior.?auth|pre.?auth|approval|authori[sz]|eligib'              then 'prior_auth_elig'
      when m.name ~ 'price|tariff|\mcdm\m|item.?master|contract|fee.?sched|circular' then 'pricing_contract'
      when m.name ~ 'daman|thiqa|seha|adnic|\mnas\m|neuron|mednet|nextcare|abu.?dhabi.?nat' then 'payer_batch'
      when m.name ~ 'bill|invoice|charge|claim|encounter|census|audit|allocation|adjust|write.?off|credit|refund|summary|pivot|kpi|dashboard' then 'billing_misc'
      when m.ext = 'pdf'                                                              then 'unlabelled_pdf'
      when m.ext in ('xlsx','xls','xlsb','xlsm','csv','ods')                         then 'unlabelled_sheet'
      when m.ext in ('msg','eml')                                                     then 'unlabelled_email'
      when m.ext in ('dll','exe','mui','inf','reg','lnk','url','tmp','ptn','bin')     then 'system_junk'
      else 'other_nonrcm'
    end as rcm_kind
  from mined m
)
select 'D7_kind' as metric,
       rcm_kind,
       count(*)::text as documents,
       sum(size_bytes)::text as bytes
from classified group by 2 order by count(*) desc;

rollback;
