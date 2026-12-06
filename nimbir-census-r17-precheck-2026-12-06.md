# Precheck: Nimbir census r17 — the RCMS library completion census

Written 2026-12-06 UTC on host aule, pool job `D-missed-efef00f3ff83915c68e8`
(pool prompt `prm_82deb90d-40a2-401d-b8d0-d12894a7a853` v189,
ask_uid `efef00f3ff83915c68e8`), **before** the r17 measurement script was executed.
The script of record that this precheck governs is
`scripts/nimbir-census-r17-rcms-library-completion.sql` in this repository.

## Founder ask (verbatim)

> "funlly mined and ingested rcms library so we know nimbirs final form"

Registered as `nomoi-hub`, `req_rcms_full`, 2026-12-02, priority HIGH, occurrence 1, `OPEN`.
The same founder line appears in `/home/ainur/Apps/.ainur/ASKS_TRUTH.md` in two equivalent forms:
"Fully mine and ingest the RCMS library so that Nimbir's final form is known."
and "Describe Nimbir's final form after all of the library is digested, grounded in the census
and product records." The sibling v497 ask (`req_kimi_decides_nimbir`) is a different ask
(who decides the version) and is not in scope here.

This ask took two sweeps without disposition, which is why a pool spec was required.

## What r16 left on the table (read from the canonical receipts, 2026-12-02)

`nimbir-census-r16-2023-remittance-depth.md` (r16, commit `cfc6636`) closed the 142,750-file
error question and named its own next step:

> "**Re-admit mining for the 330,000 unparsed XML candidates — 329,669 pending and the 300 hard
> errors enqueued 2026-10-02 — then re-run `scripts/nimbir-census-r16-2023-remittance-depth.sql`
> and compare `D2_files_by_tx_month_2023` for 2023-07..11 and `D4_residual_mining_backlog`.**"

r16 measured the **2023 remittance cohort**, a slice. It did not measure the **RCMS library as a
whole**, which is what this ask names. r17 measures the whole library and states whether the
founder's premise ("fully mined and ingested") is true of it.

## Hypothesis

**H1 — the RCMS library is fully mined and ingested.**
Every SHA-256 in the landed RCMS library (`refinery.rcms_landed`) has a mined output
(`refinery.doc_text` or `refinery.xml_files`), and no landed SHA remains in a mineable
queue state.

**H2 — the mined library's composition determines Nimbir's final form.**
The mined library is a claims-lifecycle corpus (claim status, denial, activity, remittance,
AR), not an appeal-letter corpus, so Nimbir's final form is the operating system over the
claims lifecycle rather than a document composer.

## Measurements r17 must report (aggregates only; no cell under 30 reported)

Library population is `refinery.rcms_landed` (distinct `sha256`). Mine state is
`refinery.mine_queue.state` for the same SHA. A landed SHA is **mined** when it has a
`refinery.doc_text` row or a `refinery.xml_files` row.

- **D1 — library size.** Landed SHA count, distinct SHA, total bytes, distinct `top_folder`,
  distinct `drop_day`; the per-`top_folder` and per-`drop_day` breakdown.
- **D2 — disposition.** Landed SHA by mine state (`done`, `skipped`, `error`, `pending`,
  `claimed`, and `not_enqueued` for SHA with no queue row at all), in distinct files and rows.
- **D3 — mined coverage.** Landed SHA with a mined output, by mine state; the mined share.
- **D4 — residual.** The named unmined remainder: landed SHA that is mined-but-error,
  queued-and-still-claimable (`pending`/`claimed`), and never-enqueued, each as a count.
- **D5 — priority band.** The RCMS band (queue `priority` >= 50, the band the RCMS drop is
  queued at) against the rest: rows, distinct SHA, mined share per band.
- **D6 — the mined spine.** What Nimbir actually receives: `doc_text` rows and their
  `extractor`/`doctype` mix, `xml_files` rows and their `root`/`parse_ok` mix, and the
  `cs_claims` / `cs_diagnoses` / `cs_activities` / `ra_claims` / `ra_activities` row counts
  with their distinct source-file coverage and date span.
- **D7 — the RCM kind census.** The mined library classified by the RCM kind taxonomy in
  `/home/ainur/Apps/.tools/lib/rcm_kind.py`, applied **inside** the transaction so that no
  file name leaves it: per kind, the mined document count and the byte volume.

## Verdict rules, fixed now

- **H1 SUPPORTED** if all of:
  - **D3 mined share = 100%** of landed distinct SHA;
  - **D4 queued-and-still-claimable landed SHA = 0**;
  - **D4 never-enqueued landed SHA = 0**.
- **H1 REJECTED** if any of those three is non-zero.
- **H1 INCONCLUSIVE** otherwise, with the reason named.
- **H2 SUPPORTED** if the D6 spine carries non-zero rows in at least four of
  {`cs_claims`, `cs_diagnoses`, `cs_activities`, `ra_claims`, `ra_activities`} **and** D7 shows
  at least five non-empty RCM kinds.
- **H2 REJECTED** if D7 shows fewer than three non-empty RCM kinds.
- **H2 INCONCLUSIVE** otherwise, with the reason named.

D6 and D7 are reported either way. D7 is a *composition* measurement: it says what the library
contains, not what any single document contains.

## Guards (r16 settings, unchanged)

- Read-only, repeatable-read, one transaction per part, explicit `ROLLBACK` at the end of each.
- Role `aule_recall_ro` on database `relay` on the Beelink relay instance, entered with
  `SET LOCAL ROLE aule_recall_ro` inside a `READ ONLY` transaction, so the r16 permission
  boundary is reproduced exactly and the session cannot write even if the role could.
- `work_mem = 64MB`, `max_parallel_workers_per_gather = 0`, `statement_timeout = 45min`.
- `EXPLAIN` before every heavy statement.
- Aggregates only. No claim ID, member ID, MRN, file name, file path or document text leaves
  the transaction. Cells under 30 are not reported.
- The 42M `relay.public.bench_charge_lines` corpus is **catalog-visible but not readable** by
  `aule_recall_ro` (`has_table_privilege('aule_recall_ro','public.bench_charge_lines','SELECT')
  = false`, re-verified 2026-12-06). r17 measures the mined refinery library only and says so,
  exactly as r16 did. No privileged role is used to reach around that boundary.

## Deviation from r16's transport (recorded before measurement)

r16 reached the Beelink relay instance from aule over the standing loopback tunnel with the
`aule_recall_ro` password in a passfile. On 2026-12-06 the passfile
(`/home/ainur/work/nomoi-bench-aule/.runtime/relay.pgpass`) holds **only** the `relay` role's
row, and the `aule_recall_ro` password is not obtainable read-only. r17 therefore runs the
same script of record **on the Beelink host**, inside the container, as the `relay` role, and
enters the read-only boundary with `BEGIN TRANSACTION READ ONLY` + `SET LOCAL ROLE
aule_recall_ro`. The read-only guarantee is therefore enforced twice over: by the transaction
mode (engine-level, applies to every role) and by the role's own grants. The permission
boundary that r16 recorded is reproduced and re-verified, not widened.

## Why the founder's ask cannot be closed by a document alone

The r16 result was a document, and this ask still sat `OPEN` through two sweeps. r17 is
therefore paired with an operational change on the aule RCMS job plane, measured in the same
run: the RCMS mining lanes were not running. The measured cause, the fix and the resulting
delta are in the r17 result document, not here, because they are observations and this file
must not contain them before the measurement runs.
