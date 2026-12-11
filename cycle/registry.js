// cycle/registry.js
// The stage registry from cycle/CHARTER.md as frozen data. Order is the receipt
// order: every run writes one receipt per stage, in this order.

'use strict';

const ENTRIES = [
  { id: 'eligibility', stage: 'eligibility and registration', state: 'live', agent: 'cycle/agents/eligibility.js' },
  { id: 'authorisation', stage: 'prior authorisation', state: 'live_reads_supplied_278; needs_feed: payer authorisation feed', needs_feed: 'payer authorisation feed', agent: 'cycle/agents/authorisation.js' },
  { id: 'charge_capture', stage: 'charge capture', state: 'live', agent: 'cycle/agents/charge_capture.js' },
  { id: 'coding', stage: 'coding and grouping', state: 'live', agent: 'cycle/agents/coding.js' },
  { id: 'scrub', stage: 'pre-bill claim edits', state: 'live', agent: 'check/prebill-core.js' },
  { id: 'overlap', stage: 'encounter overlap edits (MergeAct)', state: 'live', agent: 'cycle/agents/overlap.js' },
  { id: 'submission', stage: 'claim submission', state: 'live_builds_837p; needs_feed: clearing house or payer portal', needs_feed: 'clearing house or payer portal', agent: 'cycle/agents/submission.js' },
  { id: 'remittance', stage: 'remittance ingest', state: 'live', agent: 'x12/parse835.js' },
  { id: 'posting', stage: 'payment posting', state: 'live', agent: 'cycle/agents/posting.js' },
  { id: 'denial_triage', stage: 'denial classification and routing', state: 'live', agent: 'check/denial-check-core.js' },
  { id: 'resolution', stage: 'appeal, corrected claim, reopening drafts', state: 'live', agent: 'appeals/compose.js' },
  { id: 'follow_up', stage: 'open item queue', state: 'live', agent: 'x12/to-work-item.js' },
  { id: 'reporting', stage: 'cycle summary', state: 'live', agent: 'cycle/run.js' },
  { id: 'extraction', stage: 'document extraction (Tickmark)', state: 'live', agent: 'cycle/agents/extraction.js' }
];

module.exports = Object.freeze(ENTRIES.map(entry => Object.freeze({ ...entry })));
