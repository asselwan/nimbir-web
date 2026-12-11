'use strict';

// cycle/agents/authorisation.js
// Nimbir cycle stage agent: "authorisation" — read a payer X12 278 health care
// services review RESPONSE and decide, per requested service, whether the payer
// certified it.
//
// Contract (cycle/CHARTER.md, cycle/AGENT_JOB.md):
//   module.exports = { id: 'authorisation', run, ... }
//   run(input, opts) -> { receipt, output }
//   input  = { responseText: string, requestedServices: [{ procedureCode, units }] }
//   opts   = { now?: ISO string }   (the caller passes the clock; never read it)
//
// The module NEVER contacts a payer. The caller supplies the 278 response text,
// exactly like the eligibility stage is handed a 271 response. A stage with no
// feed writes performed: false and a wall naming the feed.
//
// What is parsed (X12 005010 278 response):
//   ISA / GS / ST(278) / BHT envelope, the HL hierarchy (payer 20, requester 21,
//   subscriber 22, patient 23), and at service level: UM, HCR (review outcome with
//   the HCR01 action code), REF (REF*1K certification number), DTP, SV1 / SV2
//   service lines, and AAA error/rejection segments.
//
// HCR01 action code -> outcome:
//   A1  certified in total   A2  certified partial   A3  not certified
//   A4  pended               A6  modified             CT  contact payer
//
// Decisions: all_certified | partially_certified | not_certified | pended |
//            rejected | no_response_supplied
//
// Routing:
//   all_certified  -> no escalation.
//   pended         -> escalation to agent "follow_up" (the payer will answer later).
//   anything else  -> escalation to agent "resolution".
//   An AAA rejection segment makes the decision "rejected"; its reason codes are
//   the escalation reason.
//
// Receipt discipline:
//   - No patient, member or claim identifier, and never a certification number.
//     The receipt carries counts per outcome, the HCR action codes, the AAA reason
//     codes, a count of services carrying a certification number and a sha256 of
//     those certification numbers joined in order.
//   - The words human, reviewer, biller and approval never appear in a receipt.
//   - Deterministic: no clock, no randomness. Same input => byte-identical receipt.

const crypto = require('node:crypto');

const STAGE_ID = 'authorisation';
const AGENT_PATH = 'cycle/agents/authorisation';

const AUTHORISATION_FEED_WALL = 'needs_feed: payer authorisation feed';

const ESCALATION_RESOLUTION = 'resolution';
const ESCALATION_FOLLOW_UP = 'follow_up';

const VERIFY_CHECK = 'all_requested_services_matched_once';

// Per-service outcomes.
const OUTCOME_CERTIFIED_TOTAL = 'certified_in_total';
const OUTCOME_CERTIFIED_PARTIAL = 'certified_partial';
const OUTCOME_NOT_CERTIFIED = 'not_certified';
const OUTCOME_PENDED = 'pended';
const OUTCOME_MODIFIED = 'modified';
const OUTCOME_CONTACT_PAYER = 'contact_payer';

const OUTCOMES = [
  OUTCOME_CERTIFIED_TOTAL,
  OUTCOME_CERTIFIED_PARTIAL,
  OUTCOME_NOT_CERTIFIED,
  OUTCOME_PENDED,
  OUTCOME_MODIFIED,
  OUTCOME_CONTACT_PAYER,
];

const ACTION_TO_OUTCOME = {
  A1: OUTCOME_CERTIFIED_TOTAL,
  A2: OUTCOME_CERTIFIED_PARTIAL,
  A3: OUTCOME_NOT_CERTIFIED,
  A4: OUTCOME_PENDED,
  A6: OUTCOME_MODIFIED,
  CT: OUTCOME_CONTACT_PAYER,
};

// Each outcome folds into one of four classes.
const CLASS_CERTIFIED = 'certified';
const CLASS_PARTIAL = 'partial';
const CLASS_PENDED = 'pended';
const CLASS_NOT_CERTIFIED = 'not_certified';

const OUTCOME_CLASS = {
  [OUTCOME_CERTIFIED_TOTAL]: CLASS_CERTIFIED,
  [OUTCOME_CERTIFIED_PARTIAL]: CLASS_PARTIAL,
  [OUTCOME_MODIFIED]: CLASS_PARTIAL,
  [OUTCOME_PENDED]: CLASS_PENDED,
  [OUTCOME_NOT_CERTIFIED]: CLASS_NOT_CERTIFIED,
  [OUTCOME_CONTACT_PAYER]: CLASS_NOT_CERTIFIED,
};

// Worst class first. Worst wins the decision.
const CLASS_RANK = {
  [CLASS_NOT_CERTIFIED]: 3,
  [CLASS_PENDED]: 2,
  [CLASS_PARTIAL]: 1,
  [CLASS_CERTIFIED]: 0,
};

const CLASS_DECISION = {
  [CLASS_CERTIFIED]: 'all_certified',
  [CLASS_PARTIAL]: 'partially_certified',
  [CLASS_PENDED]: 'pended',
  [CLASS_NOT_CERTIFIED]: 'not_certified',
};

// REF qualifiers that carry a certification number.
const CERTIFICATION_REF_QUALIFIERS = new Set(['1K', '6R']);

// ---------------------------------------------------------------------------
// Canonical JSON and hashing
// ---------------------------------------------------------------------------

function canonicalJson(value) {
  if (value === undefined || value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? 'null' : canonicalJson(item)));
    return '[' + items.join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const pairs = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    pairs.push(JSON.stringify(key) + ':' + canonicalJson(value[key]));
  }
  return '{' + pairs.join(',') + '}';
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function toExactInt(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

function toNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function sortedUnique(list) {
  return Array.from(new Set(list.filter((v) => v !== null && v !== undefined && v !== ''))).sort();
}

function uniqueInOrder(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function firstString(source, keys) {
  for (const key of keys) {
    if (source && typeof source[key] === 'string' && source[key].trim()) return source[key].trim();
  }
  return null;
}

function firstNumber(source, keys) {
  for (const key of keys) {
    if (source && source[key] !== undefined && source[key] !== null && source[key] !== '') {
      const n = toNumber(source[key]);
      if (n !== null) return n;
    }
  }
  return null;
}

// A procedure code, reduced to the bare code so that "HC:99213" and "99213" match.
function bareCode(value) {
  if (value === undefined || value === null) return null;
  const parts = String(value).trim().toUpperCase().split(':').filter(Boolean);
  if (parts.length === 0) return null;
  return parts[parts.length - 1];
}

function sameCode(a, b) {
  if (!a || !b) return false;
  return bareCode(a) === bareCode(b);
}

// ---------------------------------------------------------------------------
// Input extraction
// ---------------------------------------------------------------------------

function extractResponseText(input) {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const keys = [
      'responseText',
      'response278Text',
      'authorisation278Text',
      'x12Text',
      'rawText',
      'text',
      'raw',
    ];
    for (const key of keys) {
      if (typeof input[key] === 'string') return input[key];
    }
  }
  return null;
}

function extractRequestedServices(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return [];
  const keys = [
    'requestedServices',
    'requested_services',
    'services',
    'requestedLines',
    'requested_lines',
  ];
  for (const key of keys) {
    if (Array.isArray(input[key])) return input[key];
  }
  return [];
}

function normaliseRequestedService(raw) {
  if (typeof raw === 'string') {
    const code = bareCode(raw);
    return code ? { code, units: null } : null;
  }
  if (!raw || typeof raw !== 'object') return null;
  const rawCode = firstString(raw, [
    'procedureCode',
    'procedure_code',
    'serviceCode',
    'service_code',
    'code',
    'cpt',
    'cptCode',
  ]);
  if (!rawCode) return null;
  const code = bareCode(rawCode);
  if (!code) return null;
  const units = firstNumber(raw, ['units', 'unit', 'quantity', 'qty', 'serviceUnits']);
  return { code, units };
}

// ---------------------------------------------------------------------------
// X12 278 parsing
// ---------------------------------------------------------------------------

function parseIsa(rawText) {
  const text = String(rawText).replace(/^﻿/, '').replace(/^[\r\n]+/, '');
  if (text.length < 20 || text.slice(0, 3) !== 'ISA') {
    return { ok: false, error: 'missing_isa_segment' };
  }
  const elementSep = text[3];
  if (!elementSep) return { ok: false, error: 'missing_element_separator' };
  let pos = 4;
  const isaElements = ['ISA'];
  for (let i = 0; i < 15; i++) {
    const next = text.indexOf(elementSep, pos);
    if (next === -1) return { ok: false, error: 'malformed_isa_segment' };
    isaElements.push(text.slice(pos, next));
    pos = next + 1;
  }
  const componentSep = text[pos];
  const segmentTerm = text[pos + 1];
  if (!componentSep || !segmentTerm) return { ok: false, error: 'malformed_isa_delimiters' };
  isaElements.push(componentSep);
  return {
    ok: true,
    isaElements,
    elementSep,
    componentSep,
    repetitionSep: isaElements[11] || null,
    segmentTerm,
    body: text.slice(pos + 2),
  };
}

function splitComposite(value, componentSep) {
  if (value === undefined || value === null || value === '') return [];
  return String(value)
    .split(componentSep || ':')
    .map((part) => part.trim())
    .filter(Boolean);
}

function emptyParsed(error) {
  return {
    parsed: false,
    error,
    isa: null,
    functionalGroups: [],
    transactions: [],
    warnings: [],
  };
}

function newServiceGroup() {
  return { um: null, hcr: null, refs: [], dtps: [], serviceLines: [], aaa: [] };
}

function parse278(rawText) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return emptyParsed('empty_input');
  }
  const isaParsed = parseIsa(rawText);
  if (!isaParsed.ok) return emptyParsed(isaParsed.error);

  const { isaElements, elementSep, componentSep, repetitionSep, segmentTerm, body } = isaParsed;

  const isa = {
    senderIdQualifier: isaElements[5] || null,
    receiverIdQualifier: isaElements[7] || null,
    date: isaElements[9] || null,
    time: isaElements[10] || null,
    versionNumber: isaElements[12] || null,
    controlNumber: isaElements[13] || null,
    usageIndicator: isaElements[15] || null,
    elementSeparator: elementSep,
    componentSeparator: componentSep,
    segmentTerminator: segmentTerm,
  };

  const segments = [isaElements];
  for (const rawSeg of body.split(segmentTerm)) {
    const trimmed = rawSeg.replace(/^[\r\n]+/, '').replace(/[\r\n]+$/, '');
    if (!trimmed) continue;
    segments.push(trimmed.split(elementSep));
  }

  const warnings = [];
  const functionalGroups = [];
  const transactions = [];

  let currentGroup = null;
  let currentTx = null;
  let currentSegmentCount = 0;
  let currentHl = null;
  let skippingNon278 = false;

  function lastGroup() {
    if (!currentHl) return null;
    if (currentHl.groups.length === 0) return null;
    return currentHl.groups[currentHl.groups.length - 1];
  }

  function ensureGroup() {
    if (!currentHl) return null;
    if (currentHl.groups.length === 0) {
      const group = newServiceGroup();
      currentHl.groups.push(group);
      return group;
    }
    return lastGroup();
  }

  // A new service group starts when the current one already carries an outcome
  // (HCR) or already carries service lines.
  function startGroup() {
    if (!currentHl) return null;
    const group = lastGroup();
    if (!group || group.hcr || group.serviceLines.length > 0) {
      const fresh = newServiceGroup();
      currentHl.groups.push(fresh);
      return fresh;
    }
    return group;
  }

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const segId = seg[0];

    if (skippingNon278) {
      if (segId === 'SE') skippingNon278 = false;
      continue;
    }

    if (currentTx && segId !== 'SE') currentSegmentCount += 1;

    switch (segId) {
      case 'GS': {
        currentGroup = {
          functionalIdCode: seg[1] || null,
          senderCode: seg[2] || null,
          receiverCode: seg[3] || null,
          date: seg[4] || null,
          time: seg[5] || null,
          controlNumber: seg[6] || null,
          versionCode: seg[8] || null,
        };
        functionalGroups.push(currentGroup);
        break;
      }
      case 'GE': {
        currentGroup = null;
        break;
      }
      case 'ST': {
        if (seg[1] !== '278') {
          warnings.push('skipped_non_278_transaction');
          skippingNon278 = true;
          break;
        }
        currentSegmentCount = 1;
        currentHl = null;
        currentTx = {
          st: {
            transactionSetId: seg[1],
            controlNumber: seg[2] || null,
            implementationRef: seg[3] || null,
          },
          gs: currentGroup,
          bht: null,
          se: {
            declaredSegmentCount: null,
            actualSegmentCount: 1,
            controlNumber: null,
            controlNumberMatched: false,
            countMatched: false,
          },
          hl: [],
          serviceLines: [],
          aaaSegments: [],
          hcrCount: 0,
        };
        transactions.push(currentTx);
        break;
      }
      case 'SE': {
        if (!currentTx) break;
        currentSegmentCount += 1;
        const declaredCount = toExactInt(seg[1]);
        const seControl = seg[2] || null;
        currentTx.se = {
          declaredSegmentCount: declaredCount,
          actualSegmentCount: currentSegmentCount,
          controlNumber: seControl,
          controlNumberMatched: Boolean(currentTx.st.controlNumber) && seControl === currentTx.st.controlNumber,
          countMatched: declaredCount !== null && declaredCount === currentSegmentCount,
        };
        currentTx = null;
        currentSegmentCount = 0;
        currentHl = null;
        break;
      }
      case 'BHT': {
        if (!currentTx) break;
        currentTx.bht = {
          hierarchicalStructureCode: seg[1] || null,
          transactionSetPurposeCode: seg[2] || null,
          referenceId: seg[3] || null,
          date: seg[4] || null,
          time: seg[5] || null,
          transactionTypeCode: seg[6] || null,
        };
        break;
      }
      case 'HL': {
        if (!currentTx) break;
        currentHl = {
          id: seg[1] || null,
          parentId: seg[2] || null,
          levelCode: seg[3] || null,
          entityTypeCode: null,
          groups: [],
        };
        currentTx.hl.push(currentHl);
        break;
      }
      case 'NM1': {
        if (!currentTx) break;
        // Only the entity type code is kept. Names and identifiers never enter the
        // parsed structure, so they can never reach a receipt.
        if (currentHl && !currentHl.entityTypeCode) {
          currentHl.entityTypeCode = seg[1] || null;
        }
        break;
      }
      case 'UM': {
        if (!currentTx) break;
        const group = startGroup();
        if (!group) break;
        group.um = {
          sourceCode: seg[1] || null,
          industryCode: seg[2] || null,
          certificationTypeCode: seg[3] || null,
        };
        break;
      }
      case 'HCR': {
        if (!currentTx) break;
        const group = startGroup();
        if (!group) break;
        const actionCode = seg[1] ? seg[1].trim().toUpperCase() : null;
        group.hcr = {
          actionCode,
          certificationTypeCode: seg[2] || null,
          levelOfCareCode: seg[3] || null,
          dateCertified: seg[4] || null,
          certificationExpirationDate: seg[5] || null,
          certifiedInFullOrPartIndicator: seg[6] || null,
        };
        currentTx.hcrCount += 1;
        break;
      }
      case 'REF': {
        if (!currentTx) break;
        const group = ensureGroup();
        if (!group) break;
        group.refs.push({
          qualifier: seg[1] ? seg[1].trim().toUpperCase() : null,
          id: seg[2] || null,
        });
        break;
      }
      case 'DTP': {
        if (!currentTx) break;
        const group = ensureGroup();
        if (!group) break;
        group.dtps.push({
          qualifier: seg[1] || null,
          formatQualifier: seg[2] || null,
          value: seg[3] || null,
        });
        break;
      }
      case 'SV1':
      case 'SV2': {
        if (!currentTx) break;
        const group = ensureGroup();
        if (!group) break;
        const composite = splitComposite(seg[1], componentSep);
        const codeSet = composite.length > 1 ? composite[0] : null;
        const code = composite.length > 1 ? composite[1] : composite[0] || null;
        group.serviceLines.push({
          source: segId,
          codeSet,
          code: code ? code.trim().toUpperCase() : null,
          units: toNumber(seg[2]),
          unitCode: seg[3] || null,
        });
        break;
      }
      case 'AAA': {
        if (!currentTx) break;
        const aaa = {
          validRequestIndicator: seg[1] || null,
          agencyQualifierCode: seg[2] || null,
          rejectReasonCode: seg[3] || null,
          followUpActionCode: seg[4] || null,
          levelCode: currentHl ? currentHl.levelCode : null,
        };
        currentTx.aaaSegments.push(aaa);
        const group = lastGroup();
        if (group) group.aaa.push(aaa);
        break;
      }
      case 'TRN':
      case 'PER':
      case 'PRV':
      case 'INS':
      case 'HI':
      case 'MPI':
      case 'III':
      case 'QTY':
        break;
      default:
        warnings.push('unhandled_segment:' + segId);
    }
  }

  if (currentTx) {
    currentTx.se.actualSegmentCount = currentSegmentCount;
    currentTx.se.countMatched = false;
    currentTx.se.controlNumberMatched = false;
  }

  // Resolve each service line against the HCR and certification number of its group.
  for (const tx of transactions) {
    for (const hl of tx.hl) {
      for (const group of hl.groups) {
        const actionCode = group.hcr ? group.hcr.actionCode : null;
        const outcome = actionCode && ACTION_TO_OUTCOME[actionCode] ? ACTION_TO_OUTCOME[actionCode] : null;
        const certificationRef = group.refs.find(
          (ref) => ref.qualifier && CERTIFICATION_REF_QUALIFIERS.has(ref.qualifier) && ref.id
        );
        for (const line of group.serviceLines) {
          tx.serviceLines.push({
            levelCode: hl.levelCode,
            procedureCode: line.code,
            codeSet: line.codeSet,
            units: line.units,
            unitCode: line.unitCode,
            source: line.source,
            actionCode,
            outcome,
            certificationNumber: certificationRef ? certificationRef.id : null,
          });
        }
      }
    }
  }

  const parsed = functionalGroups.length > 0 && transactions.length > 0;

  return {
    parsed,
    error: parsed
      ? null
      : functionalGroups.length === 0
        ? 'missing_gs_segment'
        : 'missing_st_278_segment',
    isa,
    functionalGroups,
    transactions,
    warnings,
  };
}

// ---------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------

function emptyOutcomeCounts() {
  const counts = {};
  for (const outcome of OUTCOMES) counts[outcome] = 0;
  return counts;
}

function evaluate(parsed, requested) {
  const serviceLines = [];
  const aaaSegments = [];
  const actionCodes = [];

  for (const tx of parsed.transactions) {
    for (const line of tx.serviceLines) {
      serviceLines.push(line);
      if (line.actionCode) actionCodes.push(line.actionCode);
    }
    for (const aaa of tx.aaaSegments) aaaSegments.push(aaa);
  }

  const aaaRejections = aaaSegments.filter(
    (aaa) => Boolean(aaa.rejectReasonCode) || aaa.validRequestIndicator === 'N'
  );
  const aaaReasonCodes = sortedUnique(aaaRejections.map((a) => a.rejectReasonCode));

  // Certification numbers, in response order. They never leave this function
  // except as a count and a hash.
  const certificationNumbers = serviceLines
    .filter((line) => Boolean(line.certificationNumber))
    .map((line) => line.certificationNumber);

  const requestedResults = requested.map((req) => {
    const matches = serviceLines.filter((line) => sameCode(line.procedureCode, req.code));
    const outcomes = uniqueInOrder(matches.map((m) => m.outcome).filter(Boolean));
    const base = {
      procedureCode: req.code,
      requestedUnits: req.units,
      matched: false,
      matchCount: matches.length,
      ambiguous: outcomes.length > 1,
    };
    if (matches.length === 0 || outcomes.length === 0) {
      return Object.assign(base, { outcome: null, certifiedUnits: null });
    }
    if (outcomes.length > 1) {
      return Object.assign(base, { outcome: null, certifiedUnits: null });
    }
    const certifiedUnits = matches.reduce((acc, m) => acc + (m.units === null ? 0 : m.units), 0);
    base.matched = true;
    return Object.assign(base, { outcome: outcomes[0], certifiedUnits });
  });

  const outcomeCounts = emptyOutcomeCounts();
  for (const result of requestedResults) {
    if (result.matched) outcomeCounts[result.outcome] += 1;
  }

  const matchedCount = requestedResults.filter((r) => r.matched).length;
  const unmatchedCount = requestedResults.length - matchedCount;

  return {
    serviceLines,
    aaaSegments,
    aaaRejections,
    aaaReasonCodes,
    actionCodes: sortedUnique(actionCodes),
    requestedResults,
    outcomeCounts,
    matchedCount,
    unmatchedCount,
    certificationNumberCount: certificationNumbers.length,
    certificationNumbersSha256:
      certificationNumbers.length > 0 ? sha256Hex(certificationNumbers.join(',')) : null,
  };
}

function decide(evaluated) {
  const aaaPresent = evaluated.aaaRejections.length > 0;

  const classes = new Set();
  for (const result of evaluated.requestedResults) {
    if (!result.matched) {
      classes.add(CLASS_NOT_CERTIFIED);
      continue;
    }
    classes.add(OUTCOME_CLASS[result.outcome] || CLASS_NOT_CERTIFIED);
  }

  let decision;
  if (aaaPresent) {
    decision = 'rejected';
  } else {
    let worst = CLASS_CERTIFIED;
    for (const cls of classes) {
      if (CLASS_RANK[cls] > CLASS_RANK[worst]) worst = cls;
    }
    decision = CLASS_DECISION[worst];
  }

  let reason = null;
  if (decision === 'rejected') {
    reason = evaluated.aaaReasonCodes.length > 0 ? evaluated.aaaReasonCodes.join(',') : 'aaa_rejection';
  } else if (evaluated.outcomeCounts[OUTCOME_NOT_CERTIFIED] > 0) {
    reason = 'not_certified';
  } else if (evaluated.unmatchedCount > 0) {
    reason = 'unmatched_service';
  } else if (evaluated.outcomeCounts[OUTCOME_CONTACT_PAYER] > 0) {
    reason = 'contact_payer';
  } else if (evaluated.outcomeCounts[OUTCOME_MODIFIED] > 0) {
    reason = 'modified';
  } else if (evaluated.outcomeCounts[OUTCOME_PENDED] > 0) {
    reason = 'pended';
  } else if (evaluated.outcomeCounts[OUTCOME_CERTIFIED_PARTIAL] > 0) {
    reason = 'certified_partial';
  }

  let escalation = null;
  if (decision === 'all_certified') {
    escalation = null;
  } else if (decision === 'pended') {
    escalation = { to_agent: ESCALATION_FOLLOW_UP, reason: reason || 'pended' };
  } else {
    escalation = { to_agent: ESCALATION_RESOLUTION, reason: reason || 'not_certified' };
  }

  return { decision, escalation };
}

// ---------------------------------------------------------------------------
// Stage entry point
// ---------------------------------------------------------------------------

function run(input, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const now = typeof options.now === 'string' ? options.now : null;

  const inputSha256 = sha256Hex(canonicalJson(input === undefined ? null : input));

  const responseText = extractResponseText(input);
  const hasResponse = typeof responseText === 'string' && responseText.trim().length > 0;
  const requested = extractRequestedServices(input)
    .map(normaliseRequestedService)
    .filter(Boolean);

  let parsed = emptyParsed('empty_input');
  let evaluated = evaluate(parsed, requested);
  let decision = 'no_response_supplied';
  let escalation = null;
  let performed = false;
  let wall = null;
  let verifyPass = false;

  if (!hasResponse) {
    // No feed has arrived yet. Wall on the feed, no escalation: nothing is wrong.
    wall = AUTHORISATION_FEED_WALL;
  } else {
    parsed = parse278(responseText);
    if (!parsed.parsed) {
      wall = 'parse_failed';
      escalation = { to_agent: ESCALATION_RESOLUTION, reason: 'parse_failed' };
    } else if (requested.length === 0) {
      wall = 'missing_requested_services';
      escalation = { to_agent: ESCALATION_RESOLUTION, reason: 'missing_requested_services' };
    } else {
      evaluated = evaluate(parsed, requested);
      const decided = decide(evaluated);
      decision = decided.decision;
      escalation = decided.escalation;
      verifyPass = evaluated.matchedCount === requested.length;
      if (verifyPass) {
        performed = true;
        wall = null;
      } else {
        performed = false;
        wall = 'unmatched_requested_service';
      }
    }
  }

  const receipt = {
    stage: STAGE_ID,
    agent: AGENT_PATH,
    input_sha256: inputSha256,
    decision,
    detail: {
      response_supplied: hasResponse,
      parsed: parsed.parsed,
      requested_service_count: requested.length,
      matched_service_count: evaluated.matchedCount,
      unmatched_service_count: evaluated.unmatchedCount,
      outcome_counts: evaluated.outcomeCounts,
      action_codes: evaluated.actionCodes,
      aaa_count: evaluated.aaaSegments.length,
      aaa_rejection_count: evaluated.aaaRejections.length,
      aaa_reason_codes: evaluated.aaaReasonCodes,
      hcr_count: parsed.transactions.reduce((acc, tx) => acc + tx.hcrCount, 0),
      service_line_count: evaluated.serviceLines.length,
      certification_number_count: evaluated.certificationNumberCount,
      certification_numbers_sha256: evaluated.certificationNumbersSha256,
    },
    action: 'read_278_response',
    performed,
    verify: {
      check: VERIFY_CHECK,
      pass: verifyPass,
    },
    wall,
    escalation,
  };

  const primaryTx = parsed.transactions[0] || null;

  const output = {
    decision,
    evaluated_at: now,
    envelope: {
      isa: parsed.isa,
      gs: parsed.functionalGroups[0] || null,
      st: primaryTx ? primaryTx.st : null,
      bht: primaryTx ? primaryTx.bht : null,
      se: primaryTx ? primaryTx.se : null,
      transaction_count: parsed.transactions.length,
    },
    hierarchy: parsed.transactions.flatMap((tx) =>
      tx.hl.map((hl) => ({
        level_code: hl.levelCode,
        entity_type_code: hl.entityTypeCode,
        service_group_count: hl.groups.length,
        service_line_count: hl.groups.reduce((acc, g) => acc + g.serviceLines.length, 0),
      }))
    ),
    service_lines: evaluated.serviceLines.map((line) => ({
      procedure_code: line.procedureCode,
      code_set: line.codeSet,
      units: line.units,
      unit_code: line.unitCode,
      source: line.source,
      action_code: line.actionCode,
      outcome: line.outcome,
      certification_number_present: Boolean(line.certificationNumber),
    })),
    requested_services: evaluated.requestedResults.map((result) => ({
      procedure_code: result.procedureCode,
      requested_units: result.requestedUnits,
      certified_units: result.certifiedUnits,
      outcome: result.outcome,
      matched: result.matched,
      match_count: result.matchCount,
      ambiguous: result.ambiguous,
    })),
    outcome_counts: evaluated.outcomeCounts,
    aaa_rejections: evaluated.aaaRejections.map((aaa) => ({
      valid_request_indicator: aaa.validRequestIndicator,
      agency_qualifier_code: aaa.agencyQualifierCode,
      reject_reason_code: aaa.rejectReasonCode,
      follow_up_action_code: aaa.followUpActionCode,
      level_code: aaa.levelCode,
    })),
    payer_response: {
      supplied: hasResponse,
      parsed: parsed.parsed,
      wall,
    },
  };

  return { receipt, output };
}

module.exports = {
  id: STAGE_ID,
  run,
  parse278,
  canonicalJson,
};
