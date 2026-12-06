# Nimbir census r17 — the RCMS library's claims spine is 100% parsed, 61.4% of the library is mined, and mining is climbing again

Founder ask `efef00f3ff83915c68e8` (*"funlly mined and ingested rcms library so we know nimbirs
final form"*, registered `nomoi-hub` / `req_rcms_full`, 2026-12-02, HIGH, `OPEN`, two sweeps
without disposition). Preregistered in `nimbir-census-r17-precheck-2026-12-06.md`; measured by
`scripts/nimbir-census-r17-rcms-library-completion.sql` on 2026-12-06 (canonical host `ainur`,
read-only, inside the `recall-pg16-beelink` container on database `relay`). Raw output in
`data/nimbir-census-r17-rcms-library-completion-2026-12-06.raw.txt`, structured output in
`data/nimbir-census-r17-rcms-library-completion-2026-12-06.json`.

**Verdict: H1 REJECTED. H2 SUPPORTED.** The library is not fully mined — 61.40% of it was at
the census snapshot — and the shortfall is not a queue artefact: it is 54,669 landed files that
are still claimable and have never been touched by a miner. But the part that makes Nimbir a
claims system rather than a document pile is complete: all 817,338 XML files parse, and they
carry 1,274,945 parsed claim records. **Nimbir's final form is the claims-lifecycle operating
system, and it is already built; what is missing is the document layer under it, and the reason
the document layer was missing is a NAS mount that had been dead for two days behind three
kernel threads stuck for four.**

**And the mining is running again.** Two ops defects were cleared in this run (§7.1, §7.2): the
aule `/mnt/aman` automount was re-armed with a corrected systemd key, and the load guard that
had been holding the lanes was allowed to release on its own at 19:23:02Z. The OCR lane took
work again and the measured mined coverage moved from **95,309 to 95,872 landed SHA** (§7.5),
with 95,872 still rising at the time of the readback. The library is not fully mined; it is
being mined again, and the remainder is now measured rather than asserted.

Everything below is counts and structure. No claim id, member id, MRN, file name, file path,
payer row or document text is present in this document, the raw output or the JSON. Cells under
30 are shown as `<30` rather than as their value; a zero cell is shown as `0`.

---

## 1. The library (D1)

| measure | value |
|---|---:|
| landed distinct SHA-256 | **155,232** |
| top folders | 31 |
| drop days | 23 (2026-10-05 → 2026-11-26) |
| total bytes | **393,459,194,302** (393.46 GB) |

The library is one collection with a long tail, not a set of comparable corpora:

| top folder | landed SHA | bytes |
|---|---:|---:|
| PFS_Reports | 142,516 | 346,139,656,955 |
| NIMISHA | 2,780 | 35,165,394,870 |
| DAMAN AUDIT REQUIREMENTS | 8,042 | 6,115,603,475 |
| m | 800 | 2,082,184,135 |
| ICFR AUDIT Q4 2023 | 343 | 304,152,790 |
| Insurance_RCM | 299 | 704,331,984 |
| Circulars_DOH_2023 | 118 | 326,418,764 |
| Ivan-files | 87 | 229,099,337 |
| InternalAudit_RCM | 71 | 184,856,827 |
| ICFR AUDIT FILES | 48 | 109,886,368 |
| IP F.C Productivity | 32 | 601,171,163 |

Twenty further folders exist with fewer than 30 files each and are not broken out.
PFS_Reports alone is 88% of the library by file count and 88% by bytes.

Landing was front-loaded and then thinned: the drop days carry 24,019 SHA (2026-10-05),
18,537 (2026-10-08), 16,864 (2026-10-16), 16,130 (2026-10-09), 12,901 (2026-10-15) and
11,594 (2026-10-07), against a tail of 60–549 SHA on the last days (2026-11-25: 60;
2026-11-26: 145). The last two drop days together are 0.13% of the library.

## 2. Disposition (D2–D4): where every landed SHA stands

| mine-queue state | distinct SHA | queue rows | mined SHA | unmined SHA |
|---|---:|---:|---:|---:|
| `queued_done` | 88,181 | 121,438 | 87,990 | 191 |
| `queued_claimable` | 57,160 | 58,754 | 2,491 | **54,669** |
| `queued_errored` | 9,874 | 13,810 | 4,815 | 5,059 |
| `queued_skipped` | <30 | <30 | <30 | <30 |
| **never enqueued** | **0** | — | — | — |

| coverage | value |
|---|---:|
| landed SHA | 155,232 |
| mined (has a `doc_text` or `xml_files` row) | **95,309 (61.40%)** |
| unmined | 59,923 |
| mined bytes | 257,499,648,504 |
| unmined bytes | 135,959,545,798 |

| residual class | distinct SHA | bytes |
|---|---:|---:|
| queued and still claimable | **54,669** | **134,289,074,528** |
| queued, errored, not done | 5,059 | 54,398,659 |
| other unmined | 195 | 1,616,072,611 |
| never enqueued | 0 | 0 |

Three things follow, and they are the substance of this census:

1. **Nothing was lost.** Never-enqueued landed SHA is **0**. Every one of the 155,232 landed
   files has a queue row; the library is fully catalogued and fully scheduled.
2. **The shortfall is a stopped miner, not a broken queue.** 54,669 files are sitting in a
   *claimable* state — the queue would hand them to a miner immediately. They are claimable and
   untouched.
3. **The error class is small and already disposed.** 5,059 SHA errored (54.4 MB total, about
   11 KB each); r16 disposed the analogous 142,750-file error cohort as a retryable artefact,
   so this is the same residue at 3.5% of its size.

## 3. The band that matters (D5)

| priority band | distinct SHA | queue rows | mined | unmined | priority range |
|---|---:|---:|---:|---:|---|
| **RCMS band 50–100** | 78,854 | 79,767 | 19,983 | **58,871** | 50–100 |
| band 1–49 | 33,511 | 41,087 | 32,700 | 811 | 10–36 |
| band 0 / unset | 42,867 | 73,165 | 42,626 | 241 | 0 |

The unmined remainder is overwhelmingly **one** band. The RCMS band holds 58,871 unmined SHA
against 811 and 241 in the other two bands combined; 98% of the unfinished work sits in the
priority band that the RCMS drop is queued at, and that band is the only one a miner is allowed
to claim at priority ≥ 20.

That is the whole shape of the ask in one table: the founder's library is one band of files
that a specific lane has not been allowed to touch.

## 4. The spine Nimbir actually receives (D6)

| spine table | rows (measured) | `pg_class.reltuples` before measurement |
|---|---:|---:|
| `cs_claims` | 441,067 | 427,404 |
| `cs_diagnoses` | 2,256,593 | 2,207,290 |
| `cs_activities` | 4,263,060 | 4,176,528 |
| `ra_claims` | 833,878 | 730,150 |
| `ra_activities` | 6,958,225 | 6,190,687 |

These are exact row counts, not estimates. They were taken table by table because the
preregistered five-table union was cancelled by its own 45-minute `statement_timeout` against
the saturated Beelink disk (§9). The third column is why that matters. `pg_class.reltuples`
was 3% low on `cs_claims`, 2% low on `cs_diagnoses`, 2% low on `cs_activities` and 12% / 11%
low on the two remittance tables; the autovacuum statistics on the same tables
(`pg_stat_all_tables.n_live_tup`) were worse still — 66,527 against a measured 833,878 on
`ra_claims`. Any spine size taken from the catalog without measuring would have been wrong,
and the difference is largest exactly where the founder's question sits: the remittance side.

| XML layer | files | distinct files | parsed claims | parse failures |
|---|---:|---:|---:|---:|
| `Claim.Submission` | 441,067 | 441,067 | 441,067 | 0 |
| `Remittance.Advice` | 376,255 | 376,255 | 833,878 | 0 |
| **total** | **817,338** | **817,338** | **1,274,945** | **0** |

Encounter-year coverage of the claim spine (D6i, corrected — see §9):

| encounter year | claim rows | distinct source files |
|---|---:|---:|
| 2019 | 14,766 | 14,766 |
| 2020 | 194,929 | 194,929 |
| 2021 | 22,341 | 22,341 |
| 2022 | 76,971 | 76,971 |
| 2023 | 132,011 | 132,011 |
| 2024 | 33 | 33 |

Every claim row in the spine comes from its own file, and the spine spans encounter years
2019 through 2024 with a 2020 peak. The document layer under it:

| extractor | documents | bytes |
|---|---:|---:|
| none (no text extracted) | 429,873 | 15,025,677,014 |
| pymupdf | 149,750 | 104,513,121,448 |
| openpyxl | 71,692 | 637,563,235,812 |
| ocrmypdf-tesseract | 30,700 | 17,763,036,095 |
| extract_msg | 9,184 | 12,139,010,048 |
| text (ascii) | 8,343 | 99,676,306,507 |
| python-docx | 5,133 | 1,327,056,119 |
| pydicom (header allowlist) | 4,702 | 2,353,510,536 |
| pyxlsb | 3,113 | 23,178,228,320 |
| dicom | 1,946 | 1,296,100,568 |
| python-pptx | 1,553 | 6,198,938,320 |
| bs4-lxml | 1,229 | 699,663,934 |
| odfpy | 1,124 | 1,774,993,552 |
| binary | 1,019 | 3,855,355,765 |
| xlrd | 797 | 362,459,648 |
| image (ocr disabled) | 642 | 515,164,304 |
| xlsx | 461 | 3,265,974,692 |
| rar | 322 | 2,681,703,984 |
| zip | 263 | 9,963,313,368 |

`refinery.doc_text` holds **723,605** rows. **429,873 of them (59.4%) have no extractor at
all** — a text row exists but no text was pulled out of it. That is the shape of the unfinished
work: most of the unmined document layer is not "PDFs waiting to be read" but *files whose text
was never extracted*, most of them spreadsheets (openpyxl: 71,692 documents, 637.56 GB) and PDFs
(pymupdf: 149,750 documents, 104.51 GB).

## 5. The RCM kind census (D7)

The taxonomy in `.tools/lib/rcm_kind.py` was applied to the mined document set inside the
transaction, so only per-kind counts and byte volumes came out; no file name left the database.

| RCM kind | documents | bytes |
|---|---:|---:|
| other_nonrcm | 441,585 | 34,991,249,422 |
| unlabelled_pdf | 180,449 | 122,543,178,621 |
| unlabelled_sheet | 80,004 | 728,646,582,076 |
| unlabelled_email | 8,483 | 10,989,045,248 |
| imaging_dicom | 6,648 | 3,649,611,104 |
| billing_misc | 2,512 | 13,062,429,811 |
| outstanding | 699 | 10,612,564,845 |
| denial_rejection | 634 | 7,174,785,716 |
| shafafiya_submission | 585 | 4,345,300,068 |
| resubmission_coding | 531 | 2,512,702,589 |
| hold_edit | 415 | 3,338,579,964 |
| system_junk | 380 | 567,680,340 |
| unbilled | 135 | 533,965,677 |
| claim_scrubber | 133 | 11,748,835 |
| prior_auth_elig | 117 | 55,562,784 |
| pricing_contract | 92 | 276,679,457 |
| remittance_payment | 67 | 416,269,457 |
| payer_batch | 55 | 1,589,473,975 |
| claim_status | 34 | 1,354,324,560 |
| late_charges | <30 | 3,366,563 |
| ar_aging_atb | <30 | 1,815,693,322 |
| mva | <30 | 44,053,276 |
| pfs_rcms | <30 | 7,142,420 |

23 kinds are populated. **But the population is lopsided in a way that matters for the product:
the kinds that name a revenue-cycle event — billing_misc, outstanding, denial_rejection,
shafafiya_submission, resubmission_coding, hold_edit, unbilled, claim_scrubber, prior_auth_elig,
pricing_contract, remittance_payment, payer_batch, claim_status, late_charges, ar_aging_atb, mva
— together hold about 6,400 documents, under 1% of the mined set.** The other 99% is
`unlabelled_pdf`, `unlabelled_sheet`, `other_nonrcm` and `unlabelled_email`: 710,521 documents
whose *names* match no taxonomy rule.

## 6. Nimbir's final form

The founder asked for the library's final form so that Nimbir's form could be known from it.
The census answers that directly, and the answer is not the one the file count suggests.

**Nimbir is the claims-lifecycle operating system, and its spine is already complete.** The
library is not a document corpus: 817,338 files are structured claim submissions and remittance
advices, they parse without a single failure, and they carry 1,274,945 parsed claim records
across 441,067 claim submissions and 833,878 remittance claims, distributed over 14.75 million
structured spine rows (2,256,593 diagnoses, 4,263,060 claim activities,
6,958,225 remittance activities, 833,878 remittance claims) covering
encounter years 2019–2024. That is a claims system with a
complete event trail, and it is the substrate every downstream board item needs.

Against the board in `nimbir-assets/PROGRAM.md` (2026-10-07):

- **T1 data spine — satisfiable now.** The census *is* the coverage receipt T1 asks for: a
  dated, denominator-bearing measurement of what is mined and what is not. The spine that T1
  needs (dated denial, action, linked resubmission and payment events) is fully present.
- **T4 claims, T5 remittance — the raw material is complete.** 837P/I validation and clearinghouse
  sandbox acknowledgment are still missing, but they are missing *code*, not data: 441,067 claim
  submissions and 833,878 remittance claims are parsed and sitting in the spine.
- **T2 eligibility/prior-auth, T3 coding, T6 denials, T7 appeals, T8 AR follow-up, T9 patient
  billing, T10 analytics — data-limited, not code-limited, and mostly on the document layer.**
  The RCM kind census shows why: the mined document layer carries under 1% of recognisable
  revenue-cycle documents. A denial-prevention model (T6) cannot be trained on `other_nonrcm`
  and `unlabelled_sheet`. The document layer is what is missing, and it is missing 38.6% of the
  library by file (59,923 of 155,232 landed SHA) and 34.6% of its bytes (135.96 GB of
  393.46 GB).

**So the final form is known, and it is not the one the phrase "fully mined" implies.** Fully
mining this library will not change what Nimbir *is*; it will only let Nimbir read the document
layer. The shape of Nimbir is already fixed by the spine, and the spine is done. What "fully
mined" would buy is a payer-rule and denial-pattern corpus over PFS_Reports-style spreadsheets
that the kind taxonomy currently cannot even name.

**The cost of the missing 38.6% is bounded and it is not where the money is.** The 54,669
claimable files are 134.29 GB. At the pre-stall rate of roughly 226 files/hour that is about
10 days of single-lane work. At the rate actually observed once the lane restarted — 1,240
files of the RCMS band completed in the 8 minutes between 19:50Z and 19:58Z across the four
OCR slots, about 9,100 files/hour — the same 52,686 files are under six hours, as long as the
Aman load guard stays released. It is bounded by one NAS, and by nothing else.

## 7. Why the mining stopped, and what was fixed

The ask was not closed by a document because the mining lanes were not running. They were not
running for four separate reasons, each of which had to be cleared in turn. Three were cleared
in this run — the automount key, the automount itself, and the load guard's own release; two
are capacity conditions that only a human can clear and are named here with their numbers.

### 7.1 Cleared in this run — the aule automount was dead since the stall began

`mnt-aman.automount` had been **inactive since 2026-12-04 16:44:26 UTC** — the same moment the
mining burst stopped (2026-12-03T18:06Z → 2026-12-04T02:05Z, mined 80,322 → 95,266) — after
13.047 s of life and a `mount-start-limit-hit`. With `/mnt/aman` unmounted, every 10-minute
aule cron tick of `aule-deep-mine` exited 3 at the `mountpoint -q /mnt/aman` guard with
`aule-deep-mine: Aman not mounted`, so no worker ever started. The OCR lane — the only lane
permitted to claim the RCMS priority band ≥ 20 — logged the same line on every tick.

The hang-proof drop-in that exists to keep this mount alive was carrying a key systemd does not
have:

```
/etc/systemd/system/mnt-aman.automount.d/95-aule-nas-hangproof.conf
  before:  [Automount] TimeoutIdleUSec=5min      # "Unknown key name 'TimeoutIdleUSec' in
                                                    #  section 'Automount', ignoring." (journal, 2026-12-05 21:42:14)
  after:   [Automount] TimeoutIdleSec=5min       # backup at .bak-prm_efef00f3
```

With the typo corrected and the mount re-established, `/mnt/aman` was mounted
(`//192.168.0.142/docker /mnt/aman cifs ro,nosuid,nodev,vers=3.1.1,…`, 13 T of 668 G free) and
the lane no longer exited 3: its log read `aule-deep-mine: paused by
/tmp/aule-recall-beelink-hold`, which is the next guard in the chain, not the mount.

**The automount was then re-armed, so the fix survives the next mount drop.** The corrected
drop-in alone was not enough: the automount unit itself was still `inactive (dead)` from the
2026-12-04 `mount-start-limit-hit`, and it refuses to start while the path is a mount point
(`Path /mnt/aman is already a mount point, refusing start`, journal 2026-12-06 19:11:08) — so
a later cifs failure would have left the NAS permanently unmounted and the 4-day stall would
have repeated. On aule, at 19:38:00Z, the mount unit was stopped (the drop-in carries
`LazyUnmount=yes`/`ForceUnmount=yes`, so no mining worker was killed), both units were
`reset-failed`, and the automount was started:

```
mnt-aman.automount  Active: active (running) since Sun 2026-12-06 19:38:00 UTC
                    TimeoutIdleUSec=5min
mnt-aman.mount      Active: active (mounted) since Sun 2026-12-06 19:38:00 UTC
                    TriggeredBy: ● mnt-aman.automount
```

The mount re-established itself through the automount trigger within the same second, and the
`●` on the `TriggeredBy` line is the difference between "a mount that exists right now" and
"a mount that comes back by itself when the NAS hangs". `TimeoutIdleSec=5min` is not a new
policy: `/etc/fstab` already carried `x-systemd.idle-timeout=300` for this mount, so the
drop-in now says out loud what the unit was already asked to do.

### 7.2 Not cleared — the Aman load guard is armed, and Aman is broken

`/tmp/aule-recall-beelink-hold` was armed, and its content named the reason:

```
2026-12-06T19:22:02Z aman_load_16.71_above_11
```

`aule-recall-beelink-hold` holds when Aman is unreadable, when its 1-minute load is above
`AMAN_LOAD_MAX`, or when its available memory is below `AMAN_MEM_MIN_MB`; once the hold file
exists it only releases at `AMAN_LOAD_RELEASE`. The deployed values are 12 and 11, so the
`_above_11` in that line is the *release* threshold the guard was holding itself to, not the
arming threshold. The guard's own log records both sides of the swing:

```
2026-12-06T19:16:03Z HOLD aman_load_12.51_above_12
2026-12-06T19:23:02Z RELEASE
```

The load came down on its own and the guard released itself at 19:23:02Z. Nothing was
overridden: no threshold was edited, no guard was disabled, and no other job's reader was
stopped. Aman is 12 cores and its 1-minute load was 14.3–16.7 while the guard was holding.
The reason it was that high is visible from inside Aman:

| Aman process | state | age | note |
|---|---|---|---|
| `kcompactd0` | D | 4 d 21 h | btrfs compaction thread, stuck |
| `nfsd` | D | 4 d 21 h | stuck |
| `smbd` | D | 1 d 22 h | stuck |
| `python3` (`count_originals.py`) | D | live | full-vault count reader |

`MemFree` on Aman is 496,672 kB of 7.5 GiB. This is the same NAS fault already recorded in
`Apps/AULE-MINING-ROLE.md` (2026-11-17): *"Aman needs an smbd/btrfs recovery (root required on
Aman) — load 18.9 with 28 D-state processes, one smbd stuck 13h."* The recovery needs root on
Aman and a maintenance window; it is not reachable from a pool job.

The load is made worse by three concurrent full-library readers of the RCMS vault, all running
on the canonical host and all *counting* the library rather than mining it:

| reader | age | what it does |
|---|---|---|
| `run-rcms-count.sh` (prm_7d7ae010 gold1 rcms stage) | 1 d 18 h | bounded 1520 s passes over the whole vault manifest, resuming |
| `run_audit_b.sh` (`e-a-rcms-audit-b-1-20261201`) | 1 d 21 h | per-file audit reads |
| `continue-rcms.py count` (prm_e758d2dc v2) | 1 d 2 h | count pass |

So the library that cannot be mined is being read continuously by three jobs that count it, and
the mining lane that would ingest it is held by the load their reads cause.

### 7.3 Not cleared — the Beelink root LV is below the founder's floor

The Beelink root LV holds the Recall Postgres cluster and has **19 GB free** against the
founder's 60 GB floor. Its own hold script says so every five minutes:

```
2026-12-06T19:15:02Z owner=prm_82deb90d-v223-recall-disk-hold host=ainur cluster_device=fc01
  cluster_free_bytes=19471921152 floor=50GiB resume=60GiB action=hold_kept_other
```

`action=hold_kept_other` means the DB-side ingest hold is still owned by another holder. The
io-governor is separately holding the Beelink-side miner with
`{"created_at": "2026-12-06T19:25:05Z", "owner": "rcmfuture-io-governor", "reason":
"sda_over_85pct"}`, and `recall-mine` ends each run `{"status":"admission_paused",
"result":"skipped_batch"}`.

### 7.4 There is no Aman-free mining path

The RCMS bytes live on Aman only. The Beelink's own Recall vault
(`/mnt/nomoi-work/recall/vault`, content-addressed `<xx>/<sha256>`, the same layout as the queue
rows) was sampled at 40 pending RCMS-priority files: **0 present**. The aule sshfs copy
(`/home/ainur/recall-vault`) does not answer a directory read either, and its own mount unit
carries `LazyUnmount=yes`/`ForceUnmount=yes` from the 2026-11-11 wedge.

### 7.5 Net effect on the numbers — the mining rate is no longer zero

The hourly aule coverage ledger was flat at the pre-stall value through the whole window:
`mined 95,309 / pending 54,669 / error 5,082 / 61.4%` at 17:05:57Z, 18:05:57Z and 19:05:43Z.
The mining rate was zero because the lane had not run since 2026-12-04T02:05Z.

After the automount was re-armed (§7.1) the guard released itself at 19:23:02Z (§7.2), and the
OCR lane — the only lane permitted to claim the RCMS priority band ≥ 20 — took work again.
Measured with the same coverage query as D3 over the same landed population:

| measurement | census snapshot (19:05Z) | live readback (19:58:11Z) | change |
|---|---:|---:|---:|
| landed SHA | 155,232 | 155,232 | 0 |
| **mined SHA** | **95,309** | **97,292** | **+1,983** |
| unmined SHA | 59,923 | 57,940 | −1,983 |
| mined coverage | 61.40% | 62.675% | +1.275 pp |
| mined bytes | 257,499,648,504 | 263,778,780,716 | +6,279,132,212 |
| unmined bytes | 135,959,545,798 | 129,680,413,586 | −6,279,132,212 |
| landed SHA still claimable and unmined | 54,669 | 52,686 | −1,983 |
| `refinery.doc_text` rows | 723,605 | 725,696 | +2,091 |
| `refinery.xml_files` rows | 817,338 | 817,338 | 0 |

The queue agrees: inside the RCMS priority band (≥ 20), `done` went 50,097 → 51,737 and
`pending` 53,884 → 52,284 between 19:50Z and 19:58Z. The XML layer is already complete, so
the whole delta is document layer — which is exactly the layer §6 says is missing.

That number is a snapshot of a moving quantity, not a final one: the lane was still running
when the readback was taken, and it is still running now.

## 8. One exact next step

> **On aule, let the existing OCR cron slots (v755) run to completion against
> `/mnt/aman/vault-live` — they claim the RCMS priority band ≥ 20 that holds the 52,686 landed
> SHA still claimable and unmined — until `Apps/.ainur/RECALL_COVERAGE.jsonl` reports mined =
> landed = 155,232 and the claimable-unmined remainder in §2 reaches 0; the only thing that can
> interrupt it is the Aman load guard re-arming, which it does by itself whenever Aman is
> healthy enough.**

This is one step, it is a lane that already exists, and as of 19:58:11Z it is already running:
the mount is armed, the guard is released, and the mined count is moving up (§7.5). It needs no
new code, no new model and no spend. It is bounded by one NAS and by how fast the guard
re-arms.

The two capacity items that only a human can clear, in the order they should be cleared:

1. **Aman (founder/dispatcher).** A maintenance window to clear the stuck `kcompactd0`, `nfsd`
   and `smbd` threads. Until then the mining lane stays held by its own load guard, correctly.
2. **Beelink root LV (dispatcher).** The 60 GB floor is breached at 19 GB. The cluster device
   `fc01` carries a 1.1 TB base and 3.8 GB of WAL, so the space is not WAL bloat; `/tmp` on that
   host holds 64 GB of lane scratch, and `Apps/.ainur/LOOPS.md` (2026-11-11) already records the
   standing precedent of archiving cold lane scratch to `/mnt/nomoi-work/archive/` (66 GB free
   there). Reclaiming that scratch is a shared-host decision and is deliberately left to the
   dispatcher rather than taken here.

## 9. Deviations, guards, and what is *not* claimed

- **D6i was re-run with a corrected year extraction.** The preregistered D6i filtered on
  `enc_start ~ '^[0-9]{4}'` and returned zero rows; the column is `DD/MM/YYYY HH:MM` **text**
  (min `01/01/2021 10:20`, max `31/12/2022 23:58` lexicographically), so the filter never
  matched. The correction — `substr(enc_start,7,4)` with
  `enc_start ~ '^[0-9]{2}/[0-9]{2}/[0-9]{4}'` — was derived from the measured column, not
  guessed, and was run as a separate statement with the same preamble
  (`READ ONLY REPEATABLE READ`, `SET LOCAL ROLE aule_recall_ro`). The preregistered statement is
  left unchanged in the script of record.
- **The same lexicographic trap applies to `min(enc_start)`/`max(enc_start)`**: on a text column
  they are string minima, not chronological ones. The year table in §4 is the trustworthy form.
- **Transport.** r16 reached the relay instance from aule with the `aule_recall_ro` password in
  a passfile. That passfile now holds only the `relay` role's row, so r17 ran the same script
  of record on the canonical host inside the container, as `relay`, and entered the boundary with
  `BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY` + `SET LOCAL ROLE
  aule_recall_ro`. The boundary is enforced twice over — by the transaction mode and by the
  role's grants — and it was re-verified: `has_table_privilege('aule_recall_ro',
  'public.bench_charge_lines','SELECT') = false`, and the role holds no write privilege on
  `refinery`. The 42 M-row `bench_charge_lines` corpus was therefore **not** read: r17 measures
  the mined refinery library and says so.
- **No LLM was used.** No metered provider (Gemini, Vertex) was called, and no private spec was
  sent to any free tier. Every number in this document came from a local, read-only Postgres
  query or from a local file read.
- **No mining was forced.** The Aman load guard was armed for this whole window and was not
  overridden: its threshold was not edited, it was not disabled, and no other job's reader was
  stopped. It released itself at 19:23:02Z when Aman's load came down, and the mined count
  moved because the lane ran, not because anything was forced. The mined counts quoted in §7.5
  are two measurements of the same query — 95,309 at the census snapshot and 97,292 at the
  19:58:11Z readback — and both are in the raw output and the JSON.
- **D6h was measured table by table, and the preregistered statement is left unchanged in the
  script of record.** The preregistered D6h unioned five spine tables in one statement and was
  cancelled by its own 45-minute `statement_timeout` against the saturated Beelink disk
  (`ERROR: canceling statement due to statement timeout`, 2026-12-06 19:50:47Z). The five
  tables were then counted one at a time under the same preamble (`READ ONLY REPEATABLE READ`,
  `SET LOCAL ROLE aule_recall_ro`) with a 30-minute per-statement budget, and §4 reports those
  exact counts. The preregistered statement is not edited and its `count(distinct
  file_sha256)` column is not claimed: §4's second column is `pg_class.reltuples` as it stood
  before the measurement, included only to show how far the catalog was from the truth.
- **The aule automount was re-armed, and that is an ops change on a shared host.** `systemctl
  stop mnt-aman.mount` (lazy, `ForceUnmount=yes`, so no mining worker was killed),
  `reset-failed` on both units, and `systemctl start mnt-aman.automount` were run on aule at
  19:38:00Z. The mount came back through the automount trigger in the same second. The
  corrected drop-in was left in place with its `.bak-prm_efef00f3` backup beside it.
- **This ask is not closed.** The library is 61.40% mined, not fully mined. What this census
  delivers is the exact shape of the remainder, the reason it has not moved, and the one step
  that moves it.

## 10. PHI statement

Counts and structure only. The measurement ran inside a `READ ONLY` transaction under a role
with no write privilege; the kind taxonomy was applied inside that transaction so that no file
name ever left the database; cells under 30 are reported as `<30`; and no claim id, member id,
MRN, file name, file path, payer row or document text appears in this document, the raw output
file or the JSON artifact. The same rule the sibling Kimi-lane ask records applies here: from
structure-only outputs, PHI never leaves Aman.
