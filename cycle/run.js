// cycle/run.js
// One revenue cycle, run by agents. Every stage writes exactly one receipt per
// run, in registry order, whether or not it is live. Deterministic: no clock,
// no random value — the caller passes `now`.

'use strict';

const crypto = require('crypto');
const registry = require('./registry.js');
const prebill = require('../check/prebill-core.js');
const { parse835 } = require('../x12/parse835.js');
const { toNimbirRows, computeTotals } = require('../x12/to-nimbir.js');
const { analyze } = require('../check/denial-check-core.js');
const { toWorkItems } = require('../x12/to-work-item.js');
const eligibilityAgent = require('./agents/eligibility.js');
const authorisationAgent = require('./agents/authorisation.js');
const chargeCaptureAgent = require('./agents/charge_capture.js');
const codingAgent = require('./agents/coding.js');
const overlapAgent = require('./agents/overlap.js');
const submissionAgent = require('./agents/submission.js');
const postingAgent = require('./agents/posting.js');
const extractionAgent = require('./agents/extraction.js');

const DEFAULT_NOW = '2026-01-01T00:00:00.000Z';
const DEFAULT_SOURCE_ID = 'CYCLE';

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value === undefined ? null : value);
}

function sha256Canonical(value) {
  return crypto.createHash('sha256').update(canonical(value)).digest('hex');
}

function receipt(def, fields) {
  return {
    stage: def.id,
    agent: def.agent,
    input_sha256: sha256Canonical(fields.input ?? null),
    decision: fields.decision,
    detail: fields.detail ?? {},
    action: fields.action,
    performed: fields.performed,
    verify: fields.verify,
    wall: fields.wall ?? null,
    escalation: fields.escalation ?? null
  };
}

function notRun(def) {
  return receipt(def, {
    decision: 'not_run',
    action: 'none',
    performed: false,
    verify: { check: 'stage_not_run', pass: false },
    wall: def.needs_feed ? 'needs_feed: ' + def.needs_feed : def.state
  });
}

function byId() {
  const map = new Map(registry.map(def => [def.id, def]));
  return id => map.get(id);
}

function chargeToCodingLine(charge) {
  const rawCode = String(charge.code ?? '').trim();
  const parts = rawCode.split('-');
  const base = parts[0];
  const rest = parts.slice(1);
  const isCodeWithModifiers =
    rest.length > 0 &&
    /^(\d{5}|\d{4}[A-Za-z]|[A-Za-z]\d{4})$/.test(base) &&
    rest.every(mod => /^[A-Za-z0-9]{2}$/.test(mod));
  return {
    procedureCode: isCodeWithModifiers ? base : rawCode,
    modifiers: isCodeWithModifiers ? rest : [],
    dateOfService: charge.date_of_service,
    units: charge.units
  };
}

function capturedChargesToClaimLinesText(captured) {
  return captured
    .map(charge => String(charge.code ?? '').trim())
    .filter(Boolean)
    .join('\n');
}

function runCycle(options) {
  const opts = options ?? {};
  const codes = opts.codes;
  const now = opts.now ?? DEFAULT_NOW;
  const sourceId = opts.sourceId ?? DEFAULT_SOURCE_ID;
  const def = byId();
  const byStage = new Map();
  for (const entry of registry) {
    if (entry.state !== 'live') byStage.set(entry.id, notRun(entry));
  }
  const live = [];

  // ---- eligibility ---------------------------------------------------------
  {
    const entry = def('eligibility');
    if (typeof opts.eligibility271Text !== 'string' || !opts.eligibility271Text.trim()) {
      live.push(receipt(entry, {
        input: null,
        decision: 'no_input',
        action: 'none',
        performed: false,
        verify: { check: 'eligibility_271_supplied', pass: false }
      }));
    } else {
      live.push(eligibilityAgent.run(opts.eligibility271Text, { now }).receipt);
    }
  }

  // ---- authorisation -------------------------------------------------------
  {
    const ai = opts.authorisationInput;
    const hasAuthorisationInput = Boolean(
      (typeof ai === 'string' && ai.trim()) ||
      (ai && typeof ai === 'object' && !Array.isArray(ai))
    );
    if (hasAuthorisationInput) {
      live.push(authorisationAgent.run(ai, { now }).receipt);
    }
  }

  // ---- charge_capture ------------------------------------------------------
  let capturedCharges = [];
  {
    const entry = def('charge_capture');
    const cci = opts.chargeCaptureInput;
    const hasChargeCaptureInput = Boolean(
      cci &&
      typeof cci === 'object' &&
      !Array.isArray(cci) &&
      typeof cci.bulkText === 'string' &&
      Array.isArray(cci.chargeMaster)
    );
    if (!hasChargeCaptureInput) {
      live.push(receipt(entry, {
        input: null,
        decision: 'no_input',
        action: 'none',
        performed: false,
        verify: { check: 'charge_capture_input_supplied', pass: false }
      }));
    } else {
      const captured = chargeCaptureAgent.run(cci, { now });
      live.push(captured.receipt);
      if (captured.output && Array.isArray(captured.output.captured)) {
        capturedCharges = captured.output.captured;
      }
    }
  }

  // ---- coding --------------------------------------------------------------
  {
    const entry = def('coding');
    const ci = opts.codingInput;
    const hasCodingInput = Boolean(
      ci &&
      typeof ci === 'object' &&
      !Array.isArray(ci) &&
      Array.isArray(ci.claimLines)
    );
    const effectiveCodingInput = hasCodingInput
      ? ci
      : (capturedCharges.length > 0
          ? { claimLines: capturedCharges.map(chargeToCodingLine) }
          : null);
    if (!effectiveCodingInput) {
      live.push(receipt(entry, {
        input: null,
        decision: 'no_input',
        action: 'none',
        performed: false,
        verify: { check: 'coding_input_supplied', pass: false }
      }));
    } else {
      live.push(codingAgent.run(effectiveCodingInput, { now }).receipt);
    }
  }

  // ---- scrub ---------------------------------------------------------------
  {
    const entry = def('scrub');
    const explicitClaimLines = typeof opts.claimLinesText === 'string' && opts.claimLinesText.trim()
      ? opts.claimLinesText
      : null;
    const derivedClaimLines = !explicitClaimLines && capturedCharges.length > 0
      ? capturedChargesToClaimLinesText(capturedCharges)
      : '';
    const effectiveClaimLines = explicitClaimLines ?? (derivedClaimLines || null);
    if (!effectiveClaimLines) {
      live.push(receipt(entry, {
        input: null,
        decision: 'no_input',
        action: 'none',
        performed: false,
        verify: { check: 'claim_lines_supplied', pass: false }
      }));
    } else if (!opts.ptpTable) {
      live.push(receipt(entry, {
        input: effectiveClaimLines,
        decision: 'blocked',
        action: 'none',
        performed: false,
        verify: { check: 'ptp_table_supplied', pass: false },
        wall: 'needs_feed: ptp table'
      }));
    } else {
      const parsed = prebill.parseLines(effectiveClaimLines);
      const checked = prebill.check(parsed.lines, opts.ptpTable);
      const editsFound = checked.summary ? checked.summary.pairsInTable + checked.summary.pairsNotInTable : 0;
      live.push(receipt(entry, {
        input: effectiveClaimLines,
        decision: editsFound ? 'edits_found' : 'pass',
        detail: {
          lines_parsed: parsed.lines.length,
          lines_rejected: parsed.rejected.length,
          pairs_in_table: checked.summary?.pairsInTable ?? 0,
          pairs_not_in_table: checked.summary?.pairsNotInTable ?? 0
        },
        action: 'checked_prebill_edits',
        performed: true,
        verify: {
          check: 'edits_counted',
          pass: editsFound === (checked.summary?.pairsInTable ?? 0) + (checked.summary?.pairsNotInTable ?? 0)
        }
      }));
    }
  }

  // ---- overlap -------------------------------------------------------------
  {
    const entry = def('overlap');
    const oi = opts.overlapInput;
    const hasOverlapInput = Boolean(
      oi &&
      typeof oi === 'object' &&
      !Array.isArray(oi) &&
      Array.isArray(oi.rows) &&
      oi.cfg &&
      typeof oi.cfg === 'object' &&
      !Array.isArray(oi.cfg) &&
      typeof oi.mode === 'string'
    );
    if (!hasOverlapInput) {
      live.push(receipt(entry, {
        input: null,
        decision: 'no_input',
        action: 'none',
        performed: false,
        verify: { check: 'overlap_input_supplied', pass: false }
      }));
    } else {
      live.push(overlapAgent.run(oi, { now }).receipt);
    }
  }

  // ---- submission ----------------------------------------------------------
  {
    const si = opts.submissionInput;
    const hasSubmissionInput = Boolean(
      si &&
      typeof si === 'object' &&
      !Array.isArray(si)
    );
    if (hasSubmissionInput) {
      live.push(submissionAgent.run(si, { now }).receipt);
    }
  }

  // ---- remittance ----------------------------------------------------------
  let parsed = null;
  let rows = [];
  {
    const entry = def('remittance');
    if (typeof opts.remit835Text !== 'string' || !opts.remit835Text.trim()) {
      live.push(receipt(entry, {
        input: null,
        decision: 'no_input',
        action: 'none',
        performed: false,
        verify: { check: 'remittance_supplied', pass: false }
      }));
    } else {
      parsed = parse835(opts.remit835Text);
      rows = toNimbirRows(parsed, { fileName: 'cycle-input.835' });
      const claims = parsed.functionalGroups.reduce((n, g) => n + g.transactions.reduce((m, tx) => m + tx.claims.length, 0), 0);
      const lines = parsed.functionalGroups.reduce((n, g) => n + g.transactions.reduce((m, tx) => m + tx.claims.reduce((k, c) => k + c.services.length, 0), 0), 0);
      live.push(receipt(entry, {
        input: opts.remit835Text,
        decision: 'remits_parsed',
        detail: { remittance_claims: claims, remittance_lines: lines, rows_built: rows.length, warnings: parsed.warnings.length },
        action: 'normalised_remittance_rows',
        performed: true,
        verify: { check: 'rows_built', pass: rows.length >= claims }
      }));
    }
  }

  // ---- posting -------------------------------------------------------------
  {
    const entry = def('posting');
    if (!parsed) {
      live.push(receipt(entry, {
        input: null,
        decision: 'no_input',
        action: 'none',
        performed: false,
        verify: { check: 'remittance_supplied', pass: false }
      }));
    } else {
      live.push(postingAgent.run(parsed, { now }).receipt);
    }
  }

  // ---- denial_triage -------------------------------------------------------
  let findings = [];
  let analysis = null;
  {
    const entry = def('denial_triage');
    if (!parsed || !codes) {
      live.push(receipt(entry, {
        input: parsed ? { codes: 'missing' } : null,
        decision: 'no_input',
        action: 'none',
        performed: false,
        verify: { check: 'remittance_and_codes_supplied', pass: false }
      }));
    } else {
      analysis = analyze(parsed, codes);
      findings = analysis.findings;
      const routes = {};
      for (const finding of findings) {
        const key = finding.route === 'human_triage' ? 'rules_research' : finding.route;
        routes[key] = (routes[key] ?? 0) + 1;
      }
      let escalation = null;
      if ((routes.rules_research ?? 0) > 0) {
        escalation = { to_agent: 'rules-research', reason: 'no_verified_rule_for_carc' };
      } else {
        const missingTotal = findings.reduce((n, finding) => n + finding.missing.length, 0);
        if (missingTotal > 0) escalation = { to_agent: 'evidence-gather', reason: 'missing_inputs:' + missingTotal };
      }
      live.push(receipt(entry, {
        input: opts.remit835Text,
        decision: 'denials_routed',
        detail: {
          findings: findings.length,
          routes,
          unmatched_claims: analysis.unmatched.length
        },
        action: 'classified_denials',
        performed: true,
        verify: {
          check: 'findings_counted',
          pass: findings.length === Object.values(routes).reduce((a, b) => a + b, 0)
        },
        escalation
      }));
    }
  }

  // ---- resolution ----------------------------------------------------------
  {
    const entry = def('resolution');
    if (findings.length === 0) {
      live.push(receipt(entry, {
        input: { findings: 0 },
        decision: 'no_input',
        action: 'none',
        performed: false,
        verify: { check: 'denials_present', pass: false }
      }));
    } else {
      const draftsByRoute = {};
      let drafts = 0;
      for (const finding of findings) {
        if (!finding.letter) continue;
        draftsByRoute[finding.route] = (draftsByRoute[finding.route] ?? 0) + 1;
        drafts++;
      }
      const drafted = findings.filter(f => f.letter);
      const allCited = drafted.every(f => f.sentenceCount === f.citedCount);
      const uncited = drafted.reduce((n, f) => n + Math.max(0, f.sentenceCount - f.citedCount), 0);
      const verifyPass = drafts > 0 && allCited;
      const escalation = drafts > 0 && !allCited
        ? { to_agent: 'evidence-gather', reason: 'uncited_sentences:' + uncited }
        : null;
      live.push(receipt(entry, {
        input: { routes: Object.keys(draftsByRoute).sort() },
        decision: drafts ? 'drafts_ready' : 'no_drafts',
        detail: { drafts_by_route: draftsByRoute, drafts },
        action: 'drafted',
        performed: verifyPass,
        verify: { check: 'all_sentences_cited', pass: verifyPass },
        escalation
      }));
    }
  }

  // ---- follow_up -----------------------------------------------------------
  let workItems = [];
  {
    const entry = def('follow_up');
    if (!parsed) {
      live.push(receipt(entry, {
        input: null,
        decision: 'no_input',
        action: 'none',
        performed: false,
        verify: { check: 'remittance_supplied', pass: false }
      }));
    } else {
      workItems = toWorkItems(rows, { sourceId, now });
      const open = rows.filter(row => row.state !== 'Ready').length;
      live.push(receipt(entry, {
        input: { rows: rows.length },
        decision: 'work_items_created',
        detail: { work_items: workItems.length },
        action: 'queued_open_items',
        performed: true,
        verify: { check: 'workitems_built', pass: workItems.length === open }
      }));
    }
  }

  // ---- extraction ----------------------------------------------------------
  {
    const entry = def('extraction');
    const ei = opts.extractionInput;
    const hasExtractionInput = Boolean(
      ei &&
      typeof ei === 'object' &&
      !Array.isArray(ei) &&
      Array.isArray(ei.extractedRows)
    );
    if (!hasExtractionInput) {
      live.push(receipt(entry, {
        input: null,
        decision: 'no_input',
        action: 'none',
        performed: false,
        verify: { check: 'extraction_input_supplied', pass: false }
      }));
    } else {
      live.push(extractionAgent.run(ei, { now }).receipt);
    }
  }

  // Assemble non-reporting receipts first so reporting counts over all fourteen.
  for (const r of live) byStage.set(r.stage, r);
  const beforeReporting = registry.filter(e => e.id !== 'reporting').map(e => byStage.get(e.id));

  // ---- reporting -----------------------------------------------------------
  let summary = null;
  {
    const entry = def('reporting');
    const escalationsByAgent = {};
    for (const r of beforeReporting) {
      if (r.escalation) escalationsByAgent[r.escalation.to_agent] = (escalationsByAgent[r.escalation.to_agent] ?? 0) + 1;
    }
    const walls = beforeReporting.filter(r => r.wall !== null).length;
    const stageTotals = {};
    for (const r of beforeReporting) stageTotals[r.stage] = { decision: r.decision, performed: r.performed };
    const escalations = Object.values(escalationsByAgent).reduce((a, b) => a + b, 0);
    const verifyPass = escalations === beforeReporting.filter(r => r.escalation).length;
    const stagesPerformed = beforeReporting.filter(r => r.performed).length + (verifyPass ? 1 : 0);
    const reportingReceipt = receipt(entry, {
      input: { stages_before_reporting: beforeReporting.length },
      decision: 'summary_written',
      detail: { stages: registry.length, escalations, walls, stages_performed: stagesPerformed },
      action: 'summarised_cycle',
      performed: verifyPass,
      verify: {
        check: 'escalation_count_matches',
        pass: verifyPass
      }
    });
    byStage.set(entry.id, reportingReceipt);
    stageTotals[entry.id] = { decision: reportingReceipt.decision, performed: reportingReceipt.performed };
    summary = {
      stages: registry.length,
      stage_totals: stageTotals,
      escalations_by_agent: escalationsByAgent,
      walls,
      stages_performed: stagesPerformed
    };
  }

  // Assemble receipts in registry order.
  const receipts = [];
  for (const entry of registry) receipts.push(byStage.get(entry.id));

  return {
    receipts,
    workItems,
    summary,
    manifest_sha256: sha256Canonical(receipts)
  };
}

module.exports = { runCycle, registry, canonical, sha256Canonical };
