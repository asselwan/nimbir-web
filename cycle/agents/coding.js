'use strict';

// Nimbir cycle stage agent: "coding" — ClaimAct NCCI code-pair coding check.
//
// Source logic: deterministic NCCI code-pair indexing, lookup, and modifier-indicator
// evaluation ported from ClaimAct denial-engine (ncci-pairs.ts, detect.ts, parse.ts,
// analyze.ts, types.ts; read-only reference, no import from outside this repository).
// Plain CommonJS, no TypeScript, no external dependencies.
//
// Contract (cycle/CHARTER.md & cycle/AGENT_JOB.md):
//   module.exports = { id: 'coding', run, ... }
//   run(input, opts) -> { receipt, output }
//   input = { claimLines: [{ procedureCode, modifiers, dateOfService, units }], pairs? }
//
// Embedded synthetic pair table: DEFAULT_PAIRS holds a small 10-pair synthetic
// baseline for standalone and test execution. The production NCCI/PTP pair table
// is supplied by the caller through input.pairs.
//
// Deterministic: no clock read, no randomness, no network, no database. opts.now
// is an ISO string supplied by the caller.

const crypto = require('node:crypto');

const STAGE_ID = 'coding';
const AGENT_PATH = 'cycle/agents/coding';
const ACTION = 'checked_code_pairs';
const ESCALATION_AGENT = 'code-research';
const ESCALATION_REASON = 'invalid_code_format';

// CPT (5 digits, or 4 digits + letter) and HCPCS Level II (letter + 4 digits).
const PROCEDURE_CODE_RE = /^(\d{5}|\d{4}[A-Z]|[A-Z]\d{4})$/;

// ClaimAct listed modifiers that can resolve a modifierIndicator-1 edit.
const MODIFIER_25 = '25';
const NCCI_BYPASS_MODIFIERS = new Set(['59', 'XE', 'XS', 'XP', 'XU']);
const LISTED_BYPASS_MODIFIERS = new Set([MODIFIER_25, ...NCCI_BYPASS_MODIFIERS]);

// Embedded synthetic pair table (10 pairs) for standalone and test runs.
// The production table is supplied by the caller through input.pairs.
const DEFAULT_PAIRS = Object.freeze([
  Object.freeze({
    column1: '11042',
    column2: '97597',
    modifierIndicator: 1,
    note: 'Active wound-care management (97597) is bundled into surgical debridement (11042) unless performed on a distinct site',
    source: 'synthetic_baseline',
    edition: 'NCCI PTP synthetic baseline',
  }),
  Object.freeze({
    column1: '11043',
    column2: '97598',
    modifierIndicator: 1,
    note: 'Subsequent wound debridement (97598) is bundled into deeper surgical debridement (11043) of the same site',
    source: 'synthetic_baseline',
    edition: 'NCCI PTP synthetic baseline',
  }),
  Object.freeze({
    column1: '11400',
    column2: '12001',
    modifierIndicator: 1,
    note: 'Simple repair (12001) is included in excision of a benign lesion (11400) unless for a distinct lesion',
    source: 'synthetic_baseline',
    edition: 'NCCI PTP synthetic baseline',
  }),
  Object.freeze({
    column1: '20610',
    column2: '99213',
    modifierIndicator: 1,
    note: 'Office E/M (99213) on the same date as joint injection (20610) is bundled unless separately identifiable with modifier 25',
    source: 'synthetic_baseline',
    edition: 'NCCI PTP synthetic baseline',
  }),
  Object.freeze({
    column1: '80053',
    column2: '84443',
    modifierIndicator: 1,
    note: 'Separate lab analyte (84443) paired with comprehensive metabolic panel (80053) requires distinct-service modifier when bundled',
    source: 'synthetic_baseline',
    edition: 'NCCI PTP synthetic baseline',
  }),
  Object.freeze({
    column1: '45380',
    column2: '45378',
    modifierIndicator: 0,
    note: 'Diagnostic colonoscopy (45378) is mutually exclusive with colonoscopy with biopsy (45380) in the same session',
    source: 'synthetic_baseline',
    edition: 'NCCI PTP synthetic baseline',
  }),
  Object.freeze({
    column1: '43239',
    column2: '43235',
    modifierIndicator: 0,
    note: 'Diagnostic upper EGD (43235) is mutually exclusive with EGD with biopsy (43239) in the same session',
    source: 'synthetic_baseline',
    edition: 'NCCI PTP synthetic baseline',
  }),
  Object.freeze({
    column1: '93458',
    column2: '93454',
    modifierIndicator: 0,
    note: 'Coronary angiography (93454) is a non-separable component of cardiac catheterisation with angiography (93458)',
    source: 'synthetic_baseline',
    edition: 'NCCI PTP synthetic baseline',
  }),
  Object.freeze({
    column1: '80053',
    column2: '80048',
    modifierIndicator: 0,
    note: 'Basic metabolic panel (80048) is a non-separable subset of comprehensive metabolic panel (80053)',
    source: 'synthetic_baseline',
    edition: 'NCCI PTP synthetic baseline',
  }),
  Object.freeze({
    column1: '29881',
    column2: '29870',
    modifierIndicator: 0,
    note: 'Diagnostic knee arthroscopy (29870) is mutually exclusive with surgical knee arthroscopy with meniscectomy (29881)',
    source: 'synthetic_baseline',
    edition: 'NCCI PTP synthetic baseline',
  }),
]);

// ---------------------------------------------------------------------------
// Normalisation helpers (ported from ClaimAct parse.ts & ncci-pairs.ts)
// ---------------------------------------------------------------------------

function normaliseProcedureCode(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toUpperCase();
}

function isValidProcedureCode(code) {
  return typeof code === 'string' && PROCEDURE_CODE_RE.test(code);
}

function normaliseModifiers(raw) {
  const modSet = new Set();
  const pushToken = (tok) => {
    const cleaned = String(tok).trim().toUpperCase();
    if (cleaned) modSet.add(cleaned);
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item === null || item === undefined) continue;
      for (const tok of String(item).split(/[,;|/\s]+/)) pushToken(tok);
    }
  } else if (typeof raw === 'string') {
    for (const tok of raw.split(/[,;|/\s]+/)) pushToken(tok);
  }
  return Array.from(modSet).sort();
}

function normaliseDate(raw) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim();
  if (!s) return null;

  // ISO date or ISO datetime prefix: YYYY-MM-DD or YYYY-M-D
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s].*)?$/);
  if (m) {
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return `${m[1]}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  // US clearinghouse format: M/D/YYYY or M/D/YY
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (m) {
    let year = m[3];
    if (year.length === 2) year = `20${year}`;
    const month = Number(m[1]);
    const day = Number(m[2]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  return null;
}

function normaliseUnits(raw) {
  if (raw === null || raw === undefined || raw === '') return 1;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim());
  return Number.isFinite(n) ? n : 1;
}

// ---------------------------------------------------------------------------
// Deterministic NCCI pair index & lookup (ported from ClaimAct ncci-pairs.ts)
// ---------------------------------------------------------------------------

function pairKey(a, b) {
  return [normaliseProcedureCode(a), normaliseProcedureCode(b)].sort().join('|');
}

function normalisePairEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const column1 = normaliseProcedureCode(entry.column1);
  const column2 = normaliseProcedureCode(entry.column2);
  if (!column1 || !column2 || column1 === column2) return null;

  const rawInd =
    entry.modifierIndicator !== undefined
      ? entry.modifierIndicator
      : entry.modifier_indicator;
  const indNum = Number(rawInd);
  const modifierIndicator = indNum === 0 ? 0 : indNum === 1 ? 1 : null;
  if (modifierIndicator === null) return null;

  const allowedModifiers = Array.isArray(entry.allowedModifiers)
    ? normaliseModifiers(entry.allowedModifiers)
    : null;

  return {
    column1,
    column2,
    modifierIndicator,
    note: typeof entry.note === 'string'
      ? entry.note
      : typeof entry.rationale === 'string'
        ? entry.rationale
        : '',
    source: typeof entry.source === 'string' ? entry.source : 'caller_table',
    edition: typeof entry.edition === 'string' ? entry.edition : null,
    allowedModifiers,
  };
}

/**
 * Build an O(1) lookup index from a list of NCCI pairs.
 * When two entries share the same unordered code pair, the last entry wins.
 */
function buildPairIndex(pairs) {
  const index = new Map();
  if (!pairs || typeof pairs[Symbol.iterator] !== 'function') return index;
  for (const raw of pairs) {
    const entry = normalisePairEntry(raw);
    if (!entry) continue;
    index.set(pairKey(entry.column1, entry.column2), entry);
  }
  return index;
}

/**
 * Merge a base pair list with override pairs (last entry wins per unordered pair).
 */
function loadPairIndex(overridePairs, basePairs = DEFAULT_PAIRS) {
  const combined = [
    ...(Array.isArray(basePairs) ? basePairs : []),
    ...(Array.isArray(overridePairs) ? overridePairs : []),
  ];
  return buildPairIndex(combined);
}

const DEFAULT_INDEX = buildPairIndex(DEFAULT_PAIRS);

/**
 * Find a bundled NCCI code pair for an unordered pair of procedure codes.
 */
function findCodePair(a, b, index = DEFAULT_INDEX) {
  if (!a || !b) return undefined;
  const codeA = normaliseProcedureCode(a);
  const codeB = normaliseProcedureCode(b);
  if (!codeA || !codeB || codeA === codeB) return undefined;
  return index.get(pairKey(codeA, codeB));
}

// ---------------------------------------------------------------------------
// Canonical JSON and hashing
// ---------------------------------------------------------------------------

function canonicalJson(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const pairs = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    pairs.push(JSON.stringify(key) + ':' + canonicalJson(value[key]));
  }
  return '{' + pairs.join(',') + '}';
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Line extraction and pair evaluation
// ---------------------------------------------------------------------------

function extractRawCode(line) {
  if (!line || typeof line !== 'object') return null;
  for (const key of ['procedureCode', 'procedure_code', 'cptCode', 'cpt', 'code']) {
    if (line[key] !== undefined) return line[key];
  }
  return null;
}

function extractRawDate(line) {
  if (!line || typeof line !== 'object') return null;
  for (const key of ['dateOfService', 'date_of_service', 'serviceDate', 'dos']) {
    if (line[key] !== undefined) return line[key];
  }
  return null;
}

function extractClaimKey(line) {
  if (!line || typeof line !== 'object') return '';
  const raw = line.claimId !== undefined ? line.claimId : line.claim_id;
  if (raw === null || raw === undefined) return '';
  return String(raw).trim();
}

function evaluateCodePair(lineA, lineB, pair) {
  const col1Line = lineA.procedureCode === pair.column1 ? lineA : lineB;
  const col2Line = col1Line === lineA ? lineB : lineA;

  const combinedModifiers = Array.from(
    new Set([...col1Line.modifiers, ...col2Line.modifiers])
  ).sort();

  const allowedSet =
    pair.allowedModifiers && pair.allowedModifiers.length > 0
      ? new Set(pair.allowedModifiers)
      : LISTED_BYPASS_MODIFIERS;

  const resolvingModifiers = combinedModifiers.filter((m) => allowedSet.has(m));

  let settlement;
  let settled;
  let ruleCode;

  if (pair.modifierIndicator === 0) {
    settlement = 'column_two_not_payable';
    settled = true;
    ruleCode = 'NCCI_BUNDLE';
  } else if (resolvingModifiers.length > 0) {
    settlement = 'resolved_by_modifier';
    settled = true;
    ruleCode = 'NCCI_BUNDLE';
  } else {
    settlement = 'modifier_required';
    settled = false;
    ruleCode = 'MODIFIER_MISSING';
  }

  return {
    pair_key: pairKey(pair.column1, pair.column2),
    column1: pair.column1,
    column2: pair.column2,
    column1_line_index: col1Line.index,
    column2_line_index: col2Line.index,
    date_of_service: lineA.dateOfService,
    modifier_indicator: pair.modifierIndicator,
    modifiers_present: combinedModifiers,
    resolving_modifiers: resolvingModifiers,
    settlement,
    settled,
    rule_code: ruleCode,
    source: pair.source,
    edition: pair.edition,
    note: pair.note,
  };
}

// ---------------------------------------------------------------------------
// Stage agent entry point
// ---------------------------------------------------------------------------

function run(input, opts) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const now = typeof safeOpts.now === 'string' ? safeOpts.now : null;
  const inputSha256 = sha256(canonicalJson(input === undefined ? null : input));

  const stageInput = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const hasClaimLinesArray = Array.isArray(stageInput.claimLines);
  const rawLines = hasClaimLinesArray ? stageInput.claimLines : [];

  // Production pair table is supplied by the caller through input.pairs;
  // fall back to the embedded synthetic baseline when omitted.
  const hasCallerPairs = Array.isArray(stageInput.pairs);
  const pairIndex = hasCallerPairs ? buildPairIndex(stageInput.pairs) : DEFAULT_INDEX;
  const pairTableSource = hasCallerPairs ? 'caller' : 'synthetic_baseline';

  const validLines = [];
  const invalidLines = [];

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i];
    const rawCode = extractRawCode(raw);
    const code = normaliseProcedureCode(rawCode);

    if (!isValidProcedureCode(code)) {
      invalidLines.push({
        line_index: i,
        raw_code: rawCode === undefined ? null : rawCode,
        reason: ESCALATION_REASON,
      });
      continue;
    }

    validLines.push({
      index: i,
      claimKey: extractClaimKey(raw),
      procedureCode: code,
      modifiers: normaliseModifiers(raw && raw.modifiers),
      dateOfService: normaliseDate(extractRawDate(raw)),
      units: normaliseUnits(raw && raw.units),
    });
  }

  const totalLinePairs = (rawLines.length * (rawLines.length - 1)) / 2;
  let evaluatedLinePairs = 0;
  let sameDosPairsChecked = 0;

  const findings = [];
  const resolvedByModifier = [];
  const columnTwoNotPayable = [];
  const modifierRequired = [];

  for (let i = 0; i < validLines.length; i++) {
    for (let j = i + 1; j < validLines.length; j++) {
      const lineA = validLines[i];
      const lineB = validLines[j];
      evaluatedLinePairs += 1;

      // Bundling edits apply only to two lines on the same claim and date of service.
      if (lineA.claimKey !== lineB.claimKey) continue;
      if (!lineA.dateOfService || lineA.dateOfService !== lineB.dateOfService) continue;

      sameDosPairsChecked += 1;

      const pair = findCodePair(lineA.procedureCode, lineB.procedureCode, pairIndex);
      if (!pair) continue;

      const finding = evaluateCodePair(lineA, lineB, pair);
      findings.push(finding);

      if (finding.settlement === 'resolved_by_modifier') {
        resolvedByModifier.push(finding);
      } else if (finding.settlement === 'column_two_not_payable') {
        columnTwoNotPayable.push(finding);
      } else {
        modifierRequired.push(finding);
      }
    }
  }

  const activeConflicts = columnTwoNotPayable.length + modifierRequired.length;
  const decision = activeConflicts > 0 ? 'pair_conflicts_found' : 'coded_clean';
  const allPairsEvaluated =
    hasClaimLinesArray &&
    invalidLines.length === 0 &&
    evaluatedLinePairs === totalLinePairs;

  const detail = {
    claim_lines: rawLines.length,
    valid_lines: validLines.length,
    invalid_code_format_count: invalidLines.length,
    pairs_total: totalLinePairs,
    pairs_evaluated: evaluatedLinePairs,
    same_dos_pairs_checked: sameDosPairsChecked,
    pairs_matched: findings.length,
    conflicts_found: activeConflicts,
    resolved_by_modifier: resolvedByModifier.length,
    column_two_not_payable: columnTwoNotPayable.length,
    modifier_required: modifierRequired.length,
    pair_table_size: pairIndex.size,
    pair_table_source: pairTableSource,
    findings_sha256: sha256(canonicalJson(findings)),
  };

  const receipt = {
    stage: STAGE_ID,
    agent: AGENT_PATH,
    input_sha256: inputSha256,
    decision,
    detail,
    action: ACTION,
    performed: allPairsEvaluated,
    verify: {
      check: 'all_line_pairs_evaluated',
      pass: allPairsEvaluated,
    },
    wall: null,
    escalation:
      invalidLines.length > 0
        ? { to_agent: ESCALATION_AGENT, reason: ESCALATION_REASON }
        : null,
  };

  const output = {
    decision,
    evaluated_at: now,
    pair_table_source: pairTableSource,
    pair_table_size: pairIndex.size,
    findings,
    resolved_by_modifier: resolvedByModifier,
    column_two_not_payable: columnTwoNotPayable,
    modifier_required: modifierRequired,
    invalid_lines: invalidLines,
    summary: {
      claim_lines: rawLines.length,
      valid_lines: validLines.length,
      invalid_code_format_count: invalidLines.length,
      pairs_total: totalLinePairs,
      pairs_evaluated: evaluatedLinePairs,
      same_dos_pairs_checked: sameDosPairsChecked,
      pairs_matched: findings.length,
      conflicts_found: activeConflicts,
      resolved_by_modifier: resolvedByModifier.length,
      column_two_not_payable: columnTwoNotPayable.length,
      modifier_required: modifierRequired.length,
    },
  };

  return { receipt, output };
}

module.exports = {
  id: STAGE_ID,
  run,
  DEFAULT_PAIRS,
  MODIFIER_25,
  NCCI_BYPASS_MODIFIERS,
  LISTED_BYPASS_MODIFIERS,
  pairKey,
  buildPairIndex,
  loadPairIndex,
  findCodePair,
  isValidProcedureCode,
  normaliseDate,
  canonicalJson,
};
