# Nimbir census r16 — the 142,750 errored 2023 remittance files are gone; the archive's dark months are named

Ask `becaf6f2ded125b14e99` (founder, WhatsApp, 2026-11-18: *"I still feel there is more to
nimbir and 42M records, we are just scratching the surface"*). Preregistered in
`nimbir-census-r16-precheck-2026-12-02.md`, measured by
`scripts/nimbir-census-r16-2023-remittance-depth.sql` on 2026-12-02 (host aule, read-only
against the Beelink relay instance), results in
`data/nimbir-census-r16-2023-remittance-depth-2026-12-02.json`.

**Verdict: H2 SUPPORTED WITH NAMED HOLES.** The 142,750 errored 2023 remittance files were a
retryable queue artifact, not record loss. What is left is not a queue backlog but a set of
months that were never mined at all — and those months are now named and sized.

## 1. The answer to the 142,750

| queue state (2023 remittance cohort) | distinct files | queue rows |
|---|---:|---:|
| done | 199,107 | 696,437 |
| pending | 45 | 45 |
| skipped | 83 | 83 |
| **error** | **0** | **0** |

r10 (2026-11-18) measured 142,750 files in state `error` against 51,986 `done`. Today that
state holds **zero** files of the cohort: 197,693 distinct files finished on 2026-11-18
itself (654,251 queue rows on that day), with smaller batches on 2026-09-23 (40,221),
2026-10-02 (83), 2026-11-09 (62) and 2026-11-28 (1,202). Attempts on the cohort are almost
entirely 1 (690,898 rows), with 4,686 rows at 2 attempts, 924 at 3 and 57 at 5.

The archive moved with it: parsed 2023 remittance files went **199,403 → 203,729 (+4,326)**,
all of them `parse_ok`, across 12 senders, carrying 242,436 declared claim rows.

So the cohort is fully disposed: nothing is erroring, 128 files of 199,235 (0.064%) are not
`done`, and the archive did not regress against r9's baseline.

## 2. What the founder was actually pointing at: months that were never mined

| 2023 XML transaction month | parsed remittance files | distinct remittance claims |
|---|---:|---:|
| 2023-01 | 38,615 | 50,181 |
| 2023-02 | 32,213 | 31,367 |
| 2023-03 | 643 | 643 |
| 2023-04 | 45,807 | 58,079 |
| 2023-05 | 21,673 | 24,520 |
| 2023-06 | 64,704 | 73,480 |
| **2023-07** | **0** | **0** |
| **2023-08** | **0** | **0** |
| **2023-09** | **0** | **0** |
| **2023-10** | **0** | **0** |
| **2023-11** | **0** | **0** |
| 2023-12 | 74 | 1,974 |

The hole months are not thin — they are **empty**. The 2023 remittance record has six months
of substance (2023-01..06), a stub month (2023-03), a sliver (2023-12) and five months with
nothing in them at all. The same shape holds in 2024: 32 files in January, 47 in March, 1 in
May, 17 in October, and **zero** in February, April, June, July, August and September.

The claim archive's settlement timeline says the same thing from the other side: months
absent entirely are **2022-11, 2023-07, 2023-08, 2023-09, 2023-10, 2024-04, 2024-05,
2024-06, 2024-07, 2024-08 and 2024-09**; 2023-11 carries only 61 claims and 2024-11 only 1.
Against r9's floor of 247 distinct claims (10% of the 2,475 median), the archive's below-floor
months are 2019-11, 2019-12, 2020-01 (the archive's own ramp-up), **2023-07..11** and
**2024-04..09**.

Two large senders carry the mined record — `D001` (165,861 files) and `D002` (15,928), with
`A001` (15,959) and `A002` (563) next — so the missing months are missing for *every*
sender, which is what a mining gap looks like rather than a counterparty gap.

## 3. The binding constraint is outcomes, not parsing

r11 measured that most 2023 claims have no remittance row anywhere. r16 reproduces it, with
the same method and to within four points:

| window (claims first submitted) | distinct claims | with a remittance row | missing % (r16) | missing % (r11) |
|---|---:|---:|---:|---:|
| 2023-01..06 | 90,188 | 21,341 | 76.34% | 72.39% |
| 2023-03..11 | 70,640 | 7,488 | 89.40% | 89.87% |
| **2023-07..11** | **39,388** | **6** | **99.98%** | — |
| 2023-12 | 0 | 0 | — | — |

Across all of 2023: 129,576 distinct submitted claims, 21,347 of them with a remittance row
(16.47%). The cliff is sharp and it lands exactly on the hole: claims submitted in January
through April are 39%–66% covered, May drops to 0.2%, June to 0.1% and July to 0.015%. A
2023 claim submitted in July 2023 has almost no chance of having a remittance row, because
there is no July 2023 remittance file to carry it.

That is the founder's "scratching the surface", quantified: **the 2023 claim submissions are
already in the archive (389,450 claim rows, 374,338 distinct claim IDs) and 83.5% of them
have no remittance outcome attached** — not because parsing failed, but because the
remittance half of those months does not exist yet.

## 4. The residual: 330,000 files that were never mined

| `mine_queue` rows with ext='xml' whose SHA never reached `xml_files` | rows |
|---|---:|
| pending | 329,669 |
| error | 300 |
| skipped | 31 |
| **total** | **330,000** |

Of these, 2,943 are `PROD_-MF5598_*` bundles whose names carry a month and year (Sep 1,354;
May 502; Aug 482; Jul 209; Jun 187; Feb 90; Apr 78; Mar 40; Jan 1) and 404 are `NRML-*`;
327,057 names carry no period at all, which is why r9 called them "undated candidates".

The **300 hard errors** are the set r9/r10 deferred as the "300-file missing originals"
sample, and they are the whole remaining XML error state: enqueued 2026-10-02, 291 of them
last failed on 2026-11-09 and 9 on 2026-10-03, at 2 attempts (291) and 1 attempt (9).
There is no month left in the error state for the 2023 cohort.

## 5. The 42M corpus: present, and out of this role's reach

The founder's 42M is `public.bench_charge_lines`, in the `public` schema of this same
`relay` database: **41,862,600 planner-estimated rows, 26 GB heap, 34 GB with indexes**
(neighbouring `bench_feedback_history` ≈ 634M rows / 450 GB and `bench_claim_status`
≈ 711M rows / 203 GB are larger still). It is catalog-visible to this run, but the read-only
refinery role holds no `SELECT` on it — `has_table_privilege('aule_recall_ro',
'public.bench_charge_lines','SELECT') = false` — and the overlap statements attempted here
returned `permission denied for table bench_charge_lines`. They are kept, commented, in the
script of record so the role that *can* read the corpus can run them unchanged.

So r16 sizes the XML-derived archive honestly: **767,351 remittance claim rows (719,743
distinct claim IDs), 389,450 claim-submission rows (374,338 distinct claim IDs), 727,338
parsed XML files** — and the 42M charge-line corpus is the larger corpus that a
privileged-read join would still have to reconcile against this one. The r16 result says
which half of that join is worth running: the archive's dark months and its unmined
backlog, not the parts that are already parsed.

## 6. Next step (one, exact)

**Re-admit mining for the 330,000 unparsed XML candidates — 329,669 pending and the 300 hard
errors enqueued 2026-10-02 — then re-run
`scripts/nimbir-census-r16-2023-remittance-depth.sql` and compare `D2_files_by_tx_month_2023`
for 2023-07..11 and `D4_residual_mining_backlog`.**

A governor admission pause was live on aule during this run
(`/home/ainur/Apps/.ainur/recall-mine-admission-pause.json`, created 2026-12-01T21:45:07Z,
expires 2026-12-02T02:45:07Z, reason `RuntimeError`), so the miner was gated while the
archive sat still. The hole months are mining-months: nothing was ever mined for 2023-07..11
or 2024-04..09, so no retry of what was queued can fill them. When mining is re-admitted, the
300 hard errors are the first, smallest, named population to re-drive, and each filled month
should turn the coverage cliff (99.98% missing in 2023-07) back into the 39%–66% range the
mined months show.

## 7. Method, guards and limits

- Read-only, repeatable-read, one transaction per part, explicit `ROLLBACK`; role
  `aule_recall_ro` on `relay` via the standing aule→Beelink tunnel; `work_mem` 64MB,
  `max_parallel_workers_per_gather = 0`, `statement_timeout` 45min; cluster default
  `temp_tablespaces = nomoi_work`; `EXPLAIN` before the heavy statements; aggregates only,
  no patient-level output, no claim ID, MRN or file name left the transaction.
- The role holds no INSERT/UPDATE/DELETE on `mine_queue`, `xml_files`, `ra_claims` or
  `cs_claims`, and the transactions are READ ONLY, so the run could not write.
- `temp_file_limit` is superuser-only for this role and could not be set; temp use was
  bounded by `work_mem = 64MB` and by the small materialized CTEs in the script.
- Deviations and disclosures are in `nimbir-census-r16-precheck-2026-12-02.md` (Amendment A1:
  the prior-exploration disclosure, the circular-D4 fix and the 42M-correction).
- The first C1 statement of this round carried an overlapping `CASE` that mislabelled the
  2023-03..11 window; the window figures above are the corrected statement (PART B of the
  script of record), which is the one that reproduces r11.
