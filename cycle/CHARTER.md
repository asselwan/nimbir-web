# Nimbir cycle: one revenue cycle, run by agents

Founder order, 2026-12-11 (TwoThumbs prm_605a6937): Nimbir is one uniform, end to end
replacement for an outsourced revenue cycle office. It runs on agents, with no human queue, and
it is built from the code and the library we already hold. Never sold inside the UAE.

This file is the charter for `cycle/` and the build spec for its first slice.

## The one contract

Every stage of the revenue cycle is an agent with the same shape. An agent takes a case, decides,
acts, checks its own effect, and writes one receipt. Modules (ClaimAct, MergeAct, Tickmark, the
pre-bill check, the appeal composer) are agents behind this contract, not separate products.

Receipt, one per stage per run:

    {
      stage:        string   // id from the stage registry below
      agent:        string   // module that did the work, e.g. "check/prebill-core"
      input_sha256: string   // hash of the canonical JSON of the stage input
      decision:     string   // short machine code, e.g. "pass", "edits_found", "denials_routed"
      detail:       object   // counts and codes only
      action:       string   // what the agent did, e.g. "drafted_corrected_claim"
      performed:    boolean  // true only when the effect exists and was checked
      verify:       { check: string, pass: boolean }
      wall:         string or null  // why performed is false, naming the missing feed
      escalation:   { to_agent: string, reason: string } or null
    }

Rules that bind every stage:

1. No stage hands work to a person. A case an agent cannot settle goes to another agent through
   `escalation`. The words human, reviewer, biller and approval never appear in a receipt.
2. `performed` is true only for an effect the stage itself checked. A drafted letter is
   `performed: true` for the action "drafted". Sending is a different action and needs a
   submission feed. A stage with no feed writes `performed: false` and a `wall`.
3. Receipts carry counts, codes and hashes. No patient, member or claim identifier.
4. Same input, same receipts, byte for byte. No clock, no random value inside a stage. The caller
   passes `now`.

## Stage registry (the whole cycle)

| id | stage | state in slice 1 | agent / source |
|---|---|---|---|
| eligibility | eligibility and registration | live | cycle/agents/eligibility.js |
| authorisation | prior authorisation | live_reads_supplied_278; needs_feed: payer authorisation feed | cycle/agents/authorisation.js |
| charge_capture | charge capture | live | cycle/agents/charge_capture.js |
| coding | coding and grouping | live | cycle/agents/coding.js (ClaimAct) |
| scrub | pre-bill claim edits | live | check/prebill-core.js |
| overlap | encounter overlap edits (MergeAct) | live | cycle/agents/overlap.js (MergeAct) |
| submission | claim submission | live_builds_837p; needs_feed: clearing house or payer portal | cycle/agents/submission.js |
| remittance | remittance ingest | live | x12/parse835.js, x12/to-nimbir.js |
| posting | payment posting | live | cycle/agents/posting.js |
| denial_triage | denial classification and routing | live | check/denial-check-core.js |
| resolution | appeal, corrected claim, reopening drafts | live | appeals/compose.js |
| follow_up | open item queue | live | x12/to-work-item.js |
| reporting | cycle summary | live | cycle/run.js |
| extraction | document extraction (Tickmark) | live | cycle/agents/extraction.js (Tickmark) |

Every run writes a receipt for all fourteen stages, in this order. Stages that are not live write
`performed: false`, `decision: "not_run"` and a `wall` equal to their state text. That makes the
gap visible in every run instead of hidden in a plan.

## Slice 1 build (new files only, all under cycle/)

- `cycle/registry.js`: the table above as frozen data.
- `cycle/run.js`: `runCycle({ claimLinesText, remit835Text, codes, ptpTable, sourceId, now })`
  returns `{ receipts, workItems, summary, manifest_sha256 }`. CommonJS, same style as the
  modules it calls. It calls the existing modules through `require` and changes none of them.
  - scrub: `parseLines` then `check` from `check/prebill-core.js`. Skipped inputs give
    `decision: "no_input"`.
  - remittance: `parse835`, then `fromX12Text` or `toNimbirRows`.
  - denial_triage: `analyze` from `check/denial-check-core.js`. A finding whose route is
    `human_triage` is re-labelled in the receipt layer as an escalation to agent
    `rules-research` with reason `no_verified_rule_for_carc`. A finding with missing inputs is an
    escalation to agent `evidence-gather` with the count of missing inputs.
  - resolution: counts of drafts by route, taken from the findings. Action `drafted`.
    `verify` passes when every drafted letter has all sentences cited (sentenceCount equals
    citedCount).
  - follow_up: `toWorkItems`.
  - reporting: the summary object. Totals by stage, count of escalations by agent, count of walls.
  - `manifest_sha256`: hash of the canonical JSON of all receipts.
- `cycle/cli.js`: `node cycle/cli.js <835 file> [claim lines file]` prints the receipts as JSON.
- `cycle/run.test.js` (node:test):
  1. every fixture in `x12/fixtures/*.835` runs and yields exactly fourteen receipts in registry order
  2. no receipt, serialised, matches `/human|reviewer|biller|approval/i`
  3. determinism: two runs on the same input give the same `manifest_sha256`, and a second run in
     a fresh child process gives it too
  4. a live stage never has `performed: true` together with a non-null `wall`
  5. the CO-97 fixture yields at least one drafted resolution and the unknown-code path yields an
     escalation to `rules-research` (build the input for that case inside the test)
- `package.json`: add `cycle/*.test.js` to the `test` script. This is the only edit outside cycle/.

## Not in slice 1

No edit to check/, x12/, appeals/, workspace/, agent/, the public pages, nginx or the Dockerfile.
No network call. No database. No new stored ledger. No real data: fixtures only.

## Done means

`npm test` passes, including the new tests, twice in a row. One commit on main with the prompt id
in the message. No push.
