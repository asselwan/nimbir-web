# Nimbir deep pass over the 42M-record claims spine (2026-12-02)

**Founder ask** (`8d1c01340b58b7d7ee37`, 2026-11-18): *"I still feel there is more to nimbir and 42M records"*.

The 2026-11-06 council answer for this asset (`prm_11b21306` v31, `.ainur/review/prm_11b21306-v31/ANSWER.md`) counted
columns, named five products and left three things open: whether patients link across encounters, what a
documentation-gap audit actually finds, and what the denials cost. This document is the first pass that measures them.

Everything below is a **count or a sum over the corpus**. No patient identifiers, no patient-level rows, no provider
names. The SQL is in `scripts/nimbir-spine-42m-deep-pass.sql`; raw output is in
`nimbir-spine-42m-deep-pass-2026-12-02.raw.txt`; the machine-readable form is
`nimbir-spine-42m-deep-pass-2026-12-02.json`.

| source | rows read |
|---|---|
| claims spine (`bench_charge_lines`, serving Postgres on the Beelink host) | 41,859,490 |
| claim status spine (`bench_latest_claim_status`) | 6,120,331 |
| claim trajectory spine (`claim_trajectory_summary`) | 5,362,897 |
| coverage index (`coverage.sqlite`, read-only snapshot, 2026-12-01) | 1,449,088 files |
| Nimbir knowledge store (JSON docs) | 8,374 docs |

---

## F1 — Patients do link across encounters and across years

The v31 answer blocked every patient-level product on one open fact: *"whether hashed patients link across
encounters"*, a read-only count nobody had run. It is run now.

| measure | value |
|---|---|
| distinct patients with charge lines | 279,304 |
| patients with at least one `claim_id` | 211,750 |
| patients whose lines are all unlinked | 67,554 |
| patients with exactly 1 claim | 82,324 |
| patients with 2 / 3 / 5 claims | 41,537 / 20,940 / 9,128 |
| max claims seen for one patient | 337 |
| patients whose charge lines span **2+ report years** | 81,237 (29.1%) |
| patients spanning **3+ report years** | 23,677 (8.5%) |
| charge-line report window | 2022-03-10 → 2025-10-23 |

**Consequence.** Encounter-level and patient-level products on this corpus are unblocked. "Recorded-health and
documentation-gap audit" (product #1) and "readmission and return risk" (product #3) stop being hypotheses; the
readmission product in particular had a hard dependency on this fact and now has its first step answered.

## F2 — Two thirds of the spine is not claim-linked, and the unlinked mass is one payer book

| | lines | % of lines | cost | % of cost |
|---|---|---|---|---|
| linked (has `claim_id`) | 14,569,404 | 34.8% | $3,829,636,372 | 35.1% |
| unlinked | 27,290,086 | 65.2% | $7,077,589,345 | 64.9% |
| total | 41,859,490 | | $10,907,225,717 | |

Unlinked lines by payer class (top of 12 measured):

| payer class | lines | cost |
|---|---|---|
| Daman Thiqa | 17,166,044 | $4,637,972,931 |
| MANDATE 2 | 3,373,793 | $444,634,096 |
| Daman Basic | 2,591,282 | $484,886,034 |
| Daman Enhanced | 1,436,984 | $358,053,714 |
| MANDATE 1 | 388,936 | $577,082,359 |
| Self pay Packages | 492,921 | $84,161,657 |

Of the 1,043,147 distinct `claim_id`s in the spine, 938,943 (90.0%) reach the adjudication spine.

**Consequence.** Any per-claim denial model built on this table sees a third of the money. The Daman Thiqa book
(17.2M lines, $4.64B of cost, 63% of the unlinked mass) is the largest single thing still missing and it is a
**join** problem, not a collection problem — the rows are already in the table.

## F3 — The documentation-gap audit, executed for the first time

Line level, all 41,859,490 lines:

| gap | lines | % |
|---|---|---|
| no principal diagnosis | 20,326,114 | 48.6% |
| CPT present, no diagnosis | 11,875,601 | 28.4% |
| pharmacy code present, no diagnosis | 9,091,839 | 21.7% |
| DRG present, no CPT | 3,842,264 | 9.2% |
| DRG present, no diagnosis | 949,350 | 2.3% |
| no age | 5,652,944 | 13.5% |

Claim level, the 1,043,147 linked claims (13.97 lines/claim average) — this is the sellable denominator:

| gap | claims | % of claims | cost behind it |
|---|---|---|---|
| **no diagnosis on any line** | 379,699 | 36.4% | **$1,626,076,636** |
| of which: pharmacy items but no diagnosis | 293,155 | 28.1% | $1,136,517,901 |
| of which: DRG present but no diagnosis | 25,185 | 2.4% | $57,551,761 |
| **no CPT at all** | 240,976 | 23.1% | **$899,082,377** |
| DRG present but no CPT | 1,216 | 0.1% | $1,589,309 |

**Consequence.** 379,699 claims ($1.63B of cost) carry no coded diagnosis anywhere — a priced CDI worklist. The
25,185 DRG-without-diagnosis claims are the hard, individually-reviewable subset: a DRG is derived from diagnoses,
so those claims are internally inconsistent by construction.

## F4 — Length of stay is not reconstructable; product #2 should be closed

| | value |
|---|---|
| charge lines with `admit_date` | 1,447,842 (3.5%) |
| charge lines with `discharge_date` | 41,132,160 (98.3%) |
| claims with **no** admit date | 1,041,400 of 1,043,147 (99.8%) |
| claims with no discharge date | 33 |

v31 ranked "LOS and resource-intensity outliers" as product #2 with the stated kill criterion *"the dates cannot be
rebuilt"*. They cannot be rebuilt from this spine. **Kill product #2** rather than schedule it.

## F5 — Denial economics: the recovered half, the hard half, and the real denominator

| measure | value |
|---|---|
| adjudicated claims | 6,120,331 |
| claims with any denied amount | 1,262,816 (20.6%) |
| total denied | $1,054,004,613 |
| total paid | $11,236,716,363 |
| distinct status labels | 356 |
| **hard denials** (family starts "Denied", never paid) | **351,257 claims, $549,162,822** |
| recovered family ("Partially Paid/Denied") | 919,170 claims, $519,063,846 denied, $4,012,392,773 paid |

From the trajectory spine (5,362,897 claims, first 2020-02-29, last 2026-07-27):

| measure | value |
|---|---|
| ever denied | 1,233,972 (23.0%) |
| ever denied **and** ever paid | 982,788 (**79.6% of denials recover**) |
| claims with a submission history over 365 days | 3,358,538 (62.6%) |
| average claim history span | 873.1 days |

**Consequence.** Denial is a workflow, not a loss. The Nimbir denominator is the 351,257 claims that never recovered
($549M) — a sixth of the size of the naive "1.26M denials" number. And the object to model is the *adjudication
spine* (873-day average history), not the charge-line table.

## F6 — Twenty denial families, and $142.4M of the hard money is pure process failure

| family | claims | denied |
|---|---|---|
| Denied — service is not clinically indicated (good clinical practice) | 51,254 | $91,699,316 |
| Denied — submission not compliant with contractual agreement | 13,760 | $70,100,325 |
| Denied — Prior approval is required and was not obtained | 28,636 | $61,287,806 |
| Denied — Incorrect billing regime | 46,050 | $49,198,439 |
| Denied — Time limit for submission has expired | 14,232 | $36,424,530 |
| Denied — Appeal procedures not followed or time limits not met | 19,013 | $34,964,029 |
| Denied — Patient is not a covered member | 36,303 | $34,617,991 |
| Denied (no reason captured) | 34,932 | $33,702,137 |
| Denied — Diagnosis(es) is (are) not covered | 22,693 | $19,668,557 |
| Denied — services prior to the effective date of coverage | 4,844 | $15,804,960 |
| Denied — Activity/diagnosis inconsistent with clinician specialty | 6,702 | $10,524,318 |
| Denied — PriorAuthorizationNumber is invalid | 2,816 | $9,739,172 |
| Denied — services after the last date of coverage | 2,357 | $9,056,503 |
| Denied — Correction take-back | 1,626 | $7,142,941 |
| Denied — Calculation discrepancy | 2,044 | $6,370,784 |
| Denied — Encounter type inconsistent with service(s)/diagnosis | 1,778 | $5,974,035 |
| Denied — Post-audit take-back | 16,967 | $5,244,848 |
| Denied — Annual limit/sublimit amount exceeded | 2,511 | $4,130,682 |
| Denied — Claim information inconsistent with pre-certified/authorised scope | 2,324 | $3,270,823 |

**Four families are process, not clinical**: prior approval not obtained ($61.3M), submission time limit expired
($36.4M), appeal procedures not followed ($35.0M), invalid authorization number ($9.7M) — **$142.4M** where the fix is
a checklist or a clock rather than an appeal. The largest purely administrative family of all is "Incorrect billing
regime" ($49.2M over 46,050 claims).

## F7 — The corpus is half mined; the semantic layer has touched 0.58% of it

Coverage index snapshot, 2026-12-01 (canonical `coverage.sqlite`, copied read-only):

| class | files | mined | % mined | backlog files |
|---|---|---|---|---|
| shafafiya_xml | 1,081,853 | 485,671 | 44.9% | 596,182 |
| document_text | 233,038 | 169,639 | 72.8% | 63,399 |
| structured_rows | 104,744 | 87,465 | 83.5% | 17,279 |
| oll_local_triage | 23,747 | 11,287 | 47.5% | 12,460 |
| sibling_owned | 3,261 | 2,711 | 83.1% | 550 |
| facet_pending | 1,235 | 797 | 64.5% | 438 |
| image_ocr | 1,200 | 396 | 33.0% | 804 |
| media_extract | 10 | 0 | 0.0% | 10 |
| **total** | **1,449,088** | **757,966** | **52.3%** | **691,122** (915.8 GB) |

- The claim spine's own 1,578 source files are **96.6% mined** (1,541 mined, 37 unmined, 848 MB outstanding) — the
  *mechanical* layer of the spine is nearly done.
- The **semantic** layer has read 8,374 files (0.58% of the corpus) with `oll/qwen2.5:7b-instruct@aule`, between
  2026-10-13 and 2026-12-01. Census of that store: 3,065 docs (36.6%) yield at least one candidate —
  632 payer rules, 352 denial patterns, 6,308 CPT mappings in total.
- The `nimbir-coverage-mine` rail has logged **no run since 2026-11-04** (27 days at snapshot time). The LLM lane kept
  producing documents to 2026-12-01, but only over 8,374 files in total.
- Observed mining rate to 2026-11-04: ~33,800 files/day → the 691,122-file backlog is ~20.4 days of work at that rate.
- Facet mining is also partial: `rcm_billing_denials` is mined over 81,963 files (99,381 facts) of a 1.45M-file corpus.

**Consequence.** This is the literal answer to the founder's instinct. The mechanical pass is at 52.3%; the Nimbir
knowledge layer is at 0.58% and owns 691,122 files (915.8 GB) it has not read.

## F8 — The charge-line time axis is a trap

| axis | shape |
|---|---|
| `service_date` by year | 2020: 48 · 2021: 42 · 2022: 4,846,993 · 2023: 1,914,785 · **2024: 31,953,386** · 2025: 3,141,036 |
| % of all lines with a 2024 service date | **76.3%** |
| `report_date` | 2022-03-10 → 2025-10-23, only **447 distinct dates**, **0 rows in 2026** |
| adjudication spine | 2020-02-29 → 2026-07-27 |

**Consequence.** A readmission or trend model built on `bench_charge_lines.service_date` learns 76% of its signal
from one year; a model built on `report_date` is blind to the last nine months of adjudication. Both axes must come
from `claim_trajectories` / `claim_trajectory_summary`. This is the cheapest thing in this document to get right and
the most expensive to discover late.

---

## What this changes

1. **Documentation-gap audit (product #1) is now a priced worklist**, not a proposal: 379,699 claims, $1.63B of cost,
   of which 25,185 are internally inconsistent (DRG without diagnosis).
2. **Product #2 (LOS/outliers) should be closed** — 99.8% of claims have no admit date; the stated kill criterion fired.
3. **Patient continuity is a fact (F1)**, so product #3 (readmission) has its first step done.
4. **The Nimbir denominator is $549M across 351,257 hard denials** (F5), with $142.4M of it in four process families (F6)
   that a checklist and a clock can move.
5. **Two data tasks are worth more than new models**: claim-link the Daman Thiqa book (63% of the unlinked mass,
   $4.64B) and restart the semantic pass over the 691,122-file backlog (0.58% covered today).

## What this does not show

- No clinical validity claim. "Present" means non-blank text; a diagnosis code that is present can still be wrong.
- `cost` and `price` are the loaded charge-line columns, not payer-allowed amounts; they do not reconcile to the
  $1.05B denied / $11.24B paid adjudication figures without a charge-to-claim adjustment.
- Patient-level models are unblocked (F1) but not validated; nothing here is a clinical or care-guidance claim.
- The coverage percentages are a 2026-12-01 snapshot; the rails have moved since.
- The 42M figure is 41,859,490 charge lines. The 5.36M claims and 110M outcome events sit in the adjacent spine and
  are reported here separately, not folded in.

## Reproduce

```
# claims spine + adjudication spine (read-only aggregates)
.tools/recall-pg-psql -f scripts/nimbir-spine-42m-deep-pass.sql

# coverage index (read-only snapshot)
python3 - <<'EOF'
import sqlite3
db = sqlite3.connect('file:/mnt/nomoi-work/recall/coverage.sqlite?mode=ro', uri=True)
print(db.execute("select count(*), sum(mined_by is not null) from files").fetchone())
EOF
```

Machine-readable findings: `nimbir-spine-42m-deep-pass-2026-12-02.json`.
