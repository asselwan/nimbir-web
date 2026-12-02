# Precheck: Nimbir census r16 — the 142,750 errored 2023 remittance files, dispositioned

Written 2026-12-02 UTC on host aule, pool job `D-missed-becaf6f2ded125b14e99`
(prompt `prm_82deb90d-40a2-401d-b8d0-d12894a7a853` v189, ask_uid `becaf6f2ded125b14e99`),
before the r16 measurement script was executed. The script of record that this precheck governs
is `scripts/nimbir-census-r16-2023-remittance-depth.sql` in this repository.

## Founder ask (verbatim)

> "I still feel there is more to nimbir and 42M records, we are just scratching the surface"

(WhatsApp, 2026-11-18; hub continuation after r10, TwoThumbs v7, verified preregistered.)

## Where the chain stands (read from the canonical receipts, 2026-12-02)

The r9/r10 join census of the Nimbir remittance archive (the refinery tables of the
internal pipeline)
(`/home/ainur/Apps/.ainur/receipts/nimbir-join-census-prm_0bffa423-v1/RECEIPT.md`,
r9 and r10 sections, on host ainur) measured, on 2026-11-18:

- `refinery.mine_queue` held **142,750 remittance files with a 2023 XML transaction date in
  state `error`**, against 51,986 `done`.
- `refinery.xml_files` held **199,403 parsed 2023 remittance files**.
- The remittance claim archive ran 2019-11 to 2024-10 with a median of **2,475 claims a
  month**, and its months fell under 10% of that median (247 claims) in **2023-07 to
  2023-11** and **2024-04 to 2024-09**.
- **H1 REJECTED** (r10, preregistered v2): fewer than 30 of the 142,750 errored files fell
  in the July–November 2023 holes, and at least 142,721 (99.979%) had already parsed
  successfully under the same SHA-256. The errored files were same-hash duplicates of
  records already in the archive.
- **Deferred and still unmeasured at r10:** the 300-file "missing originals" sample (the
  admission pause held until 2026-11-18T14:00:00Z), the 176,034 undated remittance
  candidates, and the r10 next step ("reconcile upstream sender and drop manifests for both
  hole windows against landed hashes and archived claim IDs").

This ask (`becaf6f2ded125b14e99`) is the same founder line and took **two sweeps without
disposition**. The census chain itself stopped at r15. No r11-to-r16 result answers the
142,750 question.

## Hypothesis H2

**The 2023 remittance "errored" state was a retryable mining-queue artifact and not record
loss. By 2026-12-02 the 2023 remittance file record is complete except for measured, named
hole months, and the residual unmined remainder of the 2023 cohort is bounded below 0.1%.**

## Measurements r16 must report (aggregates only; every cell under 30 suppressed)

Cohort definition, unchanged from r9/r10: remittance files are `refinery.xml_files` rows
with `root = 'Remittance.Advice'` whose XML transaction date falls in 2023
(`transaction_date` is `DD/MM/YYYY`), joined to `refinery.mine_queue` by `file_sha256`.
For the archive side, remittance claim rows are `refinery.ra_claims`; claim submission
rows are `refinery.cs_claims`.

- **D1 — disposition.** The 2023 remittance cohort by queue state, in queue rows and in
  distinct files, with the `finished_at` day distribution.
- **D2 — archive population.** Parsed 2023 remittance files now, and per XML transaction
  month, against the r9 baseline of 199,403.
- **D3 — hole months.** Per month, distinct remittance claims and claim rows, and the list
  of months still below the r9 hole floor of 247 distinct claims.
- **D4 — residual.** 2023 remittance cohort files that are not in `refinery.xml_files` at
  all, by queue state: the mining loss that no retry fixed.
- **C1 — claim-level depth.** Distinct 2023 claim submissions (`cs_claims`, by encounter
  start year), how many have a remittance row in `ra_claims` by exact claim ID, and the
  same split by submission month, against r11's baselines (72.39% of claims first
  submitted 2023-01 to 2023-06 had no remittance row anywhere; 89.87% for 2023-03 to
  2023-11).
- **S1 — senders.** The 2023 remittance cohort by sender, in distinct files, so the
  reconciliation work is addressable.

## Verdict rules, fixed now

- **H2 SUPPORTED** if all of:
  - **D1 = 0** files of the 2023 remittance cohort are in queue state `error`;
  - **D2 ≥ 199,403** parsed 2023 remittance files (no regression against r9);
  - **D4 ≤ 0.1%** of the 2023 remittance cohort is still absent from `xml_files`.
- **H2 SUPPORTED WITH NAMED HOLES** if the above holds and **D3 names 1 or more months**
  still below the 247-claim floor. The named months are the deliverable, not a failure.
- **H2 REJECTED** if **D1 > 0** (the cohort is still erroring) or **D2 < 199,403**.
- **INCONCLUSIVE** otherwise, with the reason named.

C1 is reported as the depth measurement either way. It is a measurement, not a verdict
condition: r11 already established that outcome coverage, not file parsing, is the binding
constraint.

## Guards (r10 settings, unchanged)

- Read-only, repeatable-read, one transaction, ending in explicit `ROLLBACK`.
- Role `aule_recall_ro`, database `relay`, on the Beelink relay instance reached read-only
  from aule through the standing `127.0.0.1:5433` tunnel (server address 10.0.1.35).
- Settings: `temp_tablespaces = nomoi_work`, `temp_file_limit = 2GB`, `work_mem = 64MB`,
  `max_parallel_workers_per_gather = 0`, `statement_timeout = 45min`.
- `EXPLAIN` before every heavy statement.
- No roles created, no `pg_hba` edits, no writes, no patient-level output. Cells under 30
  are suppressed and no claim ID, member ID, MRN or file path leaves the transaction.
- The 42M `relay.public.bench_charge_lines` corpus is **not** in this database and is out
  of scope for r16; r16 measures the XML-derived remittance/claim archive only and says so.

---

# Amendment A1 (2026-12-02, after the first r16 run) — three corrections, no threshold changed

Amendment A1 corrects three things in the text above. **No verdict threshold was relaxed,
tightened or moved**; the rules in "Verdict rules, fixed now" are the rules the verdict was
read against.

**A1.1 — Prior disclosure (substrate exploration before this precheck was written).**
Earlier on 2026-12-02, while sizing the substrate, this run had already observed that the
2023 remittance cohort no longer holds rows in queue state `error` (199,107 done / 45 pending
/ 83 skipped) and that parsed 2023 remittance files stand at 203,729. The D1 and D2
thresholds in this precheck are therefore **not blind**: they are fixed thresholds for a
re-measurement by a named, reproducible script, and D3, D4, C1 and S1 were unmeasured when
this precheck was written. The verdict does not rest on the surprise of D1.

**A1.2 — D4 as written was circular, and its measured reading.** "Cohort files not in
`refinery.xml_files`" cannot be non-empty: the cohort is *defined* as rows of
`xml_files`. The measurable reading of the same rule is the share of the cohort that is not
in queue state `done`: **128 files (45 pending + 83 skipped) of 199,235 = 0.064%**, which
satisfies "≤ 0.1%". Because the written D4 cannot discriminate, r16 **adds** (without
changing any threshold) the residual that D4 was reaching for: queue rows whose
`file_sha256` never reached `xml_files` at all, which is the mining loss no retry fixed.

**A1.3 — The 42M corpus IS in this database.** The precheck line saying
`relay.public.bench_charge_lines` is "not in this database" is wrong and is corrected here:
the relation exists in the `public` schema of the same `relay` database, with
41,862,600 planner-estimated rows, a 26 GB heap and a 5.2 GB primary-key index. The
correction is that it is **catalog-visible but not readable**: the read-only refinery role
holds no `SELECT` on it (`has_table_privilege('aule_recall_ro','public.bench_charge_lines',
'SELECT') = false`), and the attempted overlap statements returned `permission denied for
table bench_charge_lines`. r16 therefore measures the XML-derived remittance and claim
archive only, and states the 42M corpus as catalog scale with its boundary named, rather
than silently dropping it or quietly reaching for a privileged role.
