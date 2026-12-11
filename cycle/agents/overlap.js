'use strict';

// Nimbir cycle stage agent: "overlap" — the MergeAct encounter overlap check.
//
// Source logic: evaluateOverlapRows() in the api-server library
// src/lib/overlap-rules.ts (read-only port; nothing is imported from that
// repository). Plain CommonJS, no TypeScript.
//
// Contract (cycle/CHARTER.md):
//   run(input, opts) -> { receipt, output }
//   input = { rows, cfg, mode }      (the same inputs as the source function)
//   output = { includedEncounters, includedDecisions, overlaps }  (the same result fields)
//
// No clock, no random value, no network, no database. opts.now is accepted and
// ignored: the receipt carries no timestamp, so the same input always yields
// byte-identical receipts.

const crypto = require('node:crypto');

const ID = 'overlap';
const AGENT_PATH = 'cycle/agents/overlap';
const ESCALATION_AGENT = 'encounter-merge';
const ESCALATION_REASON = 'row_not_evaluable';

// ---------------------------------------------------------------------------
// Rule tables (ported verbatim from overlap-rules.ts)
// ---------------------------------------------------------------------------

const TYPE_RANK = {
  inpatient: 4, ip: 4, observation: 4,
  'day case': 3, daycase: 3, dc: 3, 'day surgery': 3,
  emergency: 2, er: 2, ed: 2,
  outpatient: 1, op: 1, telemedicine: 1, telehealth: 1, clinic: 1,
};
const EXCLUDED_SPECIALTIES = [
  'pharmacy', 'sspharmacy', 'disch pharmacy', 'inpatient disch pharmacy',
  'laboratory', 'sslaboratory', 'lab', 'radiology', 'ssradiology', 'imaging',
  'blood bank', 'pathology', 'lifetime',
];
const EXCLUDED_PHYSICIANS = ['sspharmacy', 'sslaboratory', 'ssradiology', 'ssblood'];
const PF_PROVIDER_PREFIX = /^PF/;

function classifyEncounter(typeStr) {
  if (!typeStr) return 'EXCLUDE';
  const t = String(typeStr).toLowerCase().trim();

  // Hard exclusions first
  if (t.includes('ambulance')) return 'EXCLUDE';
  if (t.includes('telephone')) return 'EXCLUDE';
  if (t.includes('lifetime')) return 'EXCLUDE';
  if (t.includes('pharmacy')) return 'EXCLUDE';

  // Inpatient family
  if (t.includes('inpatient')) return 'IP';
  if (t.includes('observation')) return 'IP';
  if (t.includes('short stay')) return 'IP';
  if (t.includes('day surgery')) return 'IP';
  if (t.includes('day case')) return 'IP';
  if (t.includes('surgical')) return 'IP';

  // Emergency
  if (t.includes('emergency')) return 'ED';

  // Telemedicine
  if (t.includes('telemedicine')) return 'TELE';
  if (t.includes('telehealth')) return 'TELE';

  // Outpatient
  if (t.includes('outpatient')) return 'OP';
  if (t.includes('clinic')) return 'OP';

  // Ancillary services that can clash with OP/TELE
  if (t.includes('specimen')) return 'ANCILLARY';
  if (t.includes('radiology')) return 'ANCILLARY';
  if (t.includes('imaging')) return 'ANCILLARY';
  if (t.includes('laboratory')) return 'ANCILLARY';
  if (t.includes(' lab')) return 'ANCILLARY';

  return 'EXCLUDE';
}

function isIncludedEncounter(row, typeField, specialtyField, physicianField, claimProviderIdField) {
  const cat = classifyEncounter(row[typeField]);
  if (cat === 'EXCLUDE') return false;

  // Specialty exclusions still apply (catches OP rows whose specialty is Pharmacy/Lab)
  const specialty = specialtyField ? String(row[specialtyField] || '').toLowerCase().trim() : '';
  if (specialty && EXCLUDED_SPECIALTIES.some(ex => specialty.includes(ex))) return false;

  // System-account physician exclusions still apply
  const physician = physicianField ? String(row[physicianField] || '').toLowerCase().trim() : '';
  if (physician && EXCLUDED_PHYSICIANS.some(ex => physician.includes(ex))) return false;

  // ClaimProviderID prefixed with PF = professional-fee row, exclude.
  const claimProviderId = claimProviderIdField ? String(row[claimProviderIdField] || '').toUpperCase().trim() : '';
  if (claimProviderId && PF_PROVIDER_PREFIX.test(claimProviderId)) return false;

  return true;
}

function rankType(t) {
  if (!t) return 0;
  const s = String(t).toLowerCase().trim();
  for (const [k, v] of Object.entries(TYPE_RANK)) {
    if (s.includes(k)) return v;
  }
  return 0;
}

function normalizeDate(d) {
  if (d == null || d === '') return null;

  // JS Date object (from SheetJS cellDates)
  if (d instanceof Date) {
    const y = d.getFullYear();
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    const da = String(d.getDate()).padStart(2, '0');
    return `${y}-${mo}-${da}`;
  }

  // Excel serial date number (e.g. 45966.8215)
  if (typeof d === 'number' || (typeof d === 'string' && /^\d{4,5}(\.\d+)?$/.test(String(d).trim()))) {
    const serial = typeof d === 'number' ? d : parseFloat(String(d).trim());
    if (serial > 40000 && serial < 55000) {
      const epoch = new Date(1899, 11, 30);
      const jsDate = new Date(epoch.getTime() + serial * 86400000);
      const y = jsDate.getFullYear();
      const mo = String(jsDate.getMonth() + 1).padStart(2, '0');
      const da = String(jsDate.getDate()).padStart(2, '0');
      return `${y}-${mo}-${da}`;
    }
  }

  const s = String(d).trim();
  // DD/MM/YYYY or DD-MM-YYYY
  let m = s.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
  if (m) {
    const day = parseInt(m[1], 10), month = parseInt(m[2], 10);
    if (day > 12) return `${m[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    if (month > 12) return `${m[3]}-${String(day).padStart(2, '0')}-${String(month).padStart(2, '0')}`;
    return `${m[3]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  // YYYY-MM-DD
  m = s.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  // ISO datetime (2025-12-22T08:30:00)
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})T/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  return s.substring(0, 10);
}

function parseNum(v) {
  if (!v) return 0;
  return parseFloat(String(v).replace(/,/g, '')) || 0;
}

// ---------------------------------------------------------------------------
// The ported rule engine
// ---------------------------------------------------------------------------

/**
 * Port of evaluateOverlapRows(rows, cfg, mode).
 *
 * The returned object carries the same result fields as the source:
 *   { includedEncounters, includedDecisions, overlaps }
 * plus one internal counter, notEvaluable, that says how many rows the rules
 * could not evaluate (no patient id, or no service date). Those rows are the
 * ones the stage hands on to agent encounter-merge.
 */
function evaluateOverlapRows(rows, cfg, mode) {
  const {
    mrnField, dateField, endDateField, typeField, specialtyField, physicianField,
    claimIdField, encounterIdField, amountField, deniedField, paidField, payerField,
    locationField, holdField, holdReasonField, denialCodeField, denialDescField,
    finClassField, principalDxField, claimProviderIdField,
  } = cfg || {};

  const groups = {};
  let includedEncounters = 0;
  let notEvaluable = 0;
  const includedDecisions = [];
  const seenInGroup = {};

  rows.forEach((row) => {
    const isObject = row && typeof row === 'object' && !Array.isArray(row);
    const mrn = isObject ? String(row[mrnField] || '').trim() : '';
    const startDate = isObject ? normalizeDate(row[dateField]) : null;

    if (!mrn || !startDate) {
      // The rules cannot key this row: it carries no patient id or no date.
      notEvaluable += 1;
      includedDecisions.push(false);
      return;
    }
    if (!isIncludedEncounter(row, typeField, specialtyField, physicianField, claimProviderIdField)) {
      includedDecisions.push(false);
      return;
    }
    includedDecisions.push(true);
    includedEncounters += 1;

    let endDate = endDateField ? normalizeDate(row[endDateField]) : null;
    if (!endDate || endDate < startDate) endDate = startDate;

    const start = new Date(startDate + 'T00:00:00');
    const end = new Date(endDate + 'T00:00:00');
    const maxEnd = new Date(start);
    maxEnd.setDate(maxEnd.getDate() + 90);
    const cappedEnd = end > maxEnd ? maxEnd : end;

    const encId = String(row[encounterIdField] || row[claimIdField] || '').trim();

    for (let d = new Date(start); d <= cappedEnd; d.setDate(d.getDate() + 1)) {
      const dayStr = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const key = `${mrn}||${dayStr}`;
      if (!groups[key]) groups[key] = [];
      const dedupeKey = `${key}||${encId}`;
      if (encId && seenInGroup[dedupeKey]) continue;
      if (encId) seenInGroup[dedupeKey] = true;
      groups[key].push(row);
    }
  });

  const overlaps = [];
  for (const [key, members] of Object.entries(groups)) {
    if (members.length < 2) continue;

    // Deduplicate: hold reports have multiple rows per encounter (one per hold reason).
    // Try encounter ID first (FIN), then claim ID. Aggregate hold info from duplicates.
    let unique;
    const dedupField = encounterIdField || claimIdField;
    if (dedupField) {
      const encMap = new Map();
      members.forEach(m => {
        const id = String(m[dedupField] || '').trim();
        if (!id) {
          // No ID — keep as unique row
          encMap.set(`_noId_${encMap.size}`, Object.assign({}, m, { _holdReasons: [] }));
        } else if (!encMap.has(id)) {
          // First occurrence — keep this row
          encMap.set(id, Object.assign({}, m, { _holdReasons: [] }));
        } else {
          // Duplicate — aggregate hold reason onto the first row
          const existing = encMap.get(id);
          if (holdReasonField) {
            const reason = String(m[holdReasonField] || '').trim();
            if (reason) existing._holdReasons.push(reason);
          }
        }
      });
      unique = Array.from(encMap.values());
    } else {
      unique = members;
    }
    if (unique.length < 2) continue;

    const [mrn, date] = key.split('||');
    const types = unique.map(m => String(m[typeField] || 'Unknown').trim());
    const typeSet = new Set(types.map(t => t.toLowerCase()));
    const specialties = unique.map(m => String(m[specialtyField] || '').trim());
    const physicians = physicianField ? unique.map(m => String(m[physicianField] || '').trim()) : [];
    const hasMixedTypes = typeSet.size > 1;
    const sameSpecialty = specialtyField ? new Set(specialties.filter(Boolean).map(s => s.toLowerCase())).size <= 1 : null;
    const samePhysician = physicianField ? new Set(physicians.filter(Boolean).map(p => p.toLowerCase())).size <= 1 : null;

    let totalAmount = 0, totalDenied = 0, totalPaid = 0, maxAmount = 0;
    unique.forEach(m => {
      const amt = parseNum(m[amountField]);
      totalAmount += amt;
      totalDenied += parseNum(m[deniedField]);
      totalPaid += parseNum(m[paidField]);
      if (amt > maxAmount) maxAmount = amt;
    });

    // Classify each encounter in the group
    const categories = unique.map(m => classifyEncounter(m[typeField]));
    const catSet = new Set(categories);

    // CLAI-008 overlap rules — explicit pair-based scoring
    let risk = null;
    let ruleHit = '';

    // Critical: OP/TELE/ED alongside IP (canonical CLAI-008 denial)
    if (catSet.has('IP') && (catSet.has('OP') || catSet.has('TELE') || catSet.has('ED'))) {
      risk = 'Critical';
      ruleHit = 'IP_with_outpatient_visit';
    }
    // High: OP alongside ED
    else if (catSet.has('OP') && catSet.has('ED')) {
      risk = 'High';
      ruleHit = 'OP_with_ED';
    }
    // High: TELE alongside ED or OP
    else if (catSet.has('TELE') && (catSet.has('ED') || catSet.has('OP'))) {
      risk = 'High';
      ruleHit = 'Tele_with_visit';
    }
    // High: two or more TELE on same day
    else if (categories.filter(c => c === 'TELE').length >= 2) {
      risk = 'High';
      ruleHit = 'Multiple_telemedicine';
    }
    // High: two or more OP on same day, same specialty
    else if (categories.filter(c => c === 'OP').length >= 2 && sameSpecialty === true) {
      risk = 'High';
      ruleHit = 'Duplicate_OP_same_specialty';
    }
    // High: OP alongside Ancillary
    else if (catSet.has('OP') && catSet.has('ANCILLARY')) {
      risk = 'High';
      ruleHit = 'OP_with_ancillary';
    }
    // High: TELE alongside Ancillary
    else if (catSet.has('TELE') && catSet.has('ANCILLARY')) {
      risk = 'High';
      ruleHit = 'Tele_with_ancillary';
    }

    // Drop everything else (IP + IP, IP + Ancillary, ED alone, etc — all legitimate)
    if (!risk) continue;

    let atRiskAmount = 0;
    if (hasMixedTypes) {
      const sorted = unique.slice().sort((a, b) => rankType(b[typeField]) - rankType(a[typeField]));
      atRiskAmount = parseNum(sorted[0] ? sorted[0][amountField] : undefined);
    }

    const diagnoses = principalDxField ? unique.map(m => String(m[principalDxField] || '').trim()).filter(Boolean) : [];
    const sameDiagnosis = diagnoses.length >= 2 ? new Set(diagnoses.map(d => d.toLowerCase())).size <= 1 : null;

    overlaps.push({
      key, mrn, date,
      encounters: unique, count: unique.length,
      types, specialties, physicians, diagnoses,
      hasMixedTypes, sameSpecialty, samePhysician, sameDiagnosis,
      risk, ruleHit, highValueType: types.find(t => rankType(t) >= 3) || '', totalAmount, totalDenied, totalPaid, maxAmount, atRiskAmount,
      payer: String(unique[0] ? unique[0][payerField] || '' : '').trim(),
      location: String(unique[0] ? unique[0][locationField] || '' : '').trim(),
      denialInfo: unique.map(m => ({
        code: String(m[denialCodeField] || '').trim(),
        desc: String(m[denialDescField] || '').trim(),
      })).filter(d => d.code),
      holdInfo: holdField ? unique.map(m => ({
        hold: String(m[holdField] || '').trim(),
        reason: String(m[holdReasonField] || '').trim(),
      })).filter(h => h.hold) : [],
      finClasses: finClassField ? unique.map(m => String(m[finClassField] || '').trim()).filter(Boolean) : [],
      mode,
    });
  }

  const riskOrder = { Critical: 0, High: 1 };
  overlaps.sort((a, b) => (riskOrder[a.risk] - riskOrder[b.risk]) || (b.atRiskAmount - a.atRiskAmount) || (b.totalAmount - a.totalAmount));
  return { includedEncounters, includedDecisions, overlaps, notEvaluable };
}

// ---------------------------------------------------------------------------
// Canonical JSON and hashing
// ---------------------------------------------------------------------------

function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value instanceof Date) return value.toISOString();
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const v = canonicalize(value[key]);
      if (v !== undefined) out[key] = v;
    }
    return out;
  }
  return value;
}

function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// ---------------------------------------------------------------------------
// The stage agent
// ---------------------------------------------------------------------------

function run(input, opts) {
  const safeOpts = opts || {};
  const stageInput = input && typeof input === 'object' ? input : {};

  const rows = Array.isArray(stageInput.rows) ? stageInput.rows : [];
  const cfg = stageInput.cfg && typeof stageInput.cfg === 'object' ? stageInput.cfg : {};
  const mode = typeof stageInput.mode === 'string' ? stageInput.mode : '';

  const result = evaluateOverlapRows(rows, cfg, mode);

  const byRule = {};
  const byRisk = {};
  let encountersInOverlaps = 0;
  for (const overlap of result.overlaps) {
    byRule[overlap.ruleHit] = (byRule[overlap.ruleHit] || 0) + 1;
    byRisk[overlap.risk] = (byRisk[overlap.risk] || 0) + 1;
    encountersInOverlaps += overlap.count;
  }

  const decision = result.overlaps.length === 0 ? 'no_overlap' : 'overlaps_found';
  const notEvaluable = result.notEvaluable;
  const rowsExcluded = rows.length - result.includedEncounters - notEvaluable;

  const receipt = {
    stage: ID,
    agent: AGENT_PATH,
    input_sha256: sha256(canonicalJson(stageInput)),
    decision,
    detail: {
      rows: rows.length,
      encounters_included: result.includedEncounters,
      rows_excluded_by_rule: rowsExcluded,
      rows_not_evaluable: notEvaluable,
      overlaps_found: result.overlaps.length,
      encounters_in_overlaps: encountersInOverlaps,
      by_rule: byRule,
      by_risk: byRisk,
      overlaps_sha256: sha256(canonicalJson(result.overlaps)),
    },
    action: 'evaluated_encounter_overlap',
    performed: true,
    verify: { check: 'overlap_rules_evaluated', pass: true },
    wall: null,
    escalation: notEvaluable > 0 ? { to_agent: ESCALATION_AGENT, reason: ESCALATION_REASON } : null,
  };

  const output = {
    includedEncounters: result.includedEncounters,
    includedDecisions: result.includedDecisions,
    overlaps: result.overlaps,
  };

  // opts.now is supplied by the caller and deliberately not used: the receipt
  // carries no timestamp, so the same input always yields the same receipt.
  void safeOpts.now;

  return { receipt, output };
}

module.exports = { id: ID, run };
