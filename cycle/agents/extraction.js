// cycle/agents/extraction.js
// Nimbir cycle stage agent: "extraction" — the Tickmark extraction check.
//
// Source logic ported (read-only, plain CommonJS, no Python, no external imports):
//   - hcpcs_validator.py  (deterministic CPT / HCPCS Level II / SSMC supply format and range checks)
//   - code_descriptions.py (public HCPCS Level II code -> description lookup via caller codeTable)
//
// Contract (cycle/CHARTER.md, cycle/AGENT_JOB.md):
//   module.exports = { id: 'extraction', run, ... }
//   run(input, opts) -> { receipt, output }
//   input  = { extractedRows: [...], codeTable?: { [code]: string | { long_description?, short_description? } } }
//   opts   = { now?: ISO string }
//
// Rules:
//   - Valid rows are accepted in output.accepted_rows.
//   - Failing rows are never guessed at: they stay out of output and are counted in one
//     escalation to agent "document-reread" with reason "failed_validation", with the
//     flagged count and failing rule names + counts in receipt.detail.
//   - Receipt action is "validated_extracted_rows" with performed: true when every row
//     was evaluated.
//   - Reading the source document itself is a separate action this module does not perform,
//     so output.document_read carries performed: false and wall: "needs_wiring: Tickmark extraction service".
//   - Deterministic: no clock, no randomness, sorted keys everywhere. Same input => byte-identical output.
//   - No patient, member or claim identifier in receipt. No forbidden words.

'use strict';

const crypto = require('node:crypto');

const STAGE_ID = 'extraction';
const AGENT_PATH = 'cycle/agents/extraction';
const ESCALATION_TO = 'document-reread';
const ESCALATION_REASON = 'failed_validation';
const DOCUMENT_READ_WALL = 'needs_wiring: Tickmark extraction service';

// HCPCS Level II category ranges (letter prefix -> [min, max] numeric range).
// Ported verbatim from hcpcs_validator.py.
const HCPCS_L2_RANGES = Object.freeze({
  A: Object.freeze([0, 9999]),     // Transport, medical supplies, durable medical equipment
  B: Object.freeze([4000, 9999]),  // Enteral and parenteral therapy
  C: Object.freeze([1000, 9899]),  // Outpatient PPS (hospital outpatient)
  D: Object.freeze([0, 9999]),     // Dental procedures
  E: Object.freeze([0, 2999]),     // Durable medical equipment
  G: Object.freeze([0, 9999]),     // Temporary procedures/professional services
  H: Object.freeze([0, 2999]),     // Alcohol and drug abuse treatment
  J: Object.freeze([0, 9999]),     // Drugs administered other than oral
  K: Object.freeze([0, 1999]),     // Temporary DME codes
  L: Object.freeze([0, 9999]),     // Orthotic/prosthetic procedures
  M: Object.freeze([0, 399]),      // Medical services
  P: Object.freeze([2000, 9999]),  // Pathology and laboratory
  Q: Object.freeze([0, 9999]),     // Temporary codes (miscellaneous)
  R: Object.freeze([0, 999]),      // Diagnostic radiology
  S: Object.freeze([0, 9999]),     // Temporary national codes (non-Medicare)
  T: Object.freeze([1000, 5999]),  // State Medicaid agency codes
  V: Object.freeze([2000, 2999]),  // Vision/hearing services
});

// Modifier pattern (2 alphanumeric characters)
const MODIFIER_RE = /^[A-Z0-9]{2}$/;

// Full code patterns (ported verbatim from hcpcs_validator.py)
const CPT_RE = /^(\d{5})(?:[\s-]([A-Z0-9]{2}))?$/;
const HCPCS_L2_RE = /^([A-V])(\d{4})(?:[\s-]([A-Z0-9]{2}))?$/;

// Common SSMC supply form pattern (A4649-19500-04 style)
const SSMC_SUPPLY_RE = /^([A-V]\d{4})[\s-](\d{4,5})([\s-](\d{1,2}))?$/;

function pad4(n) {
  return String(n).padStart(4, '0');
}

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

// Canonical JSON: object keys sorted recursively, arrays kept in order.
function canonicalJson(value) {
  if (value === undefined || value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(',') + ']';
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(String(value));
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function sortCountsObject(counts) {
  const out = {};
  for (const key of Object.keys(counts).sort()) {
    out[key] = counts[key];
  }
  return out;
}

function makeValidationResult(fields) {
  return {
    valid: Boolean(fields.valid),
    code_type: fields.code_type || '',
    base_code: fields.base_code || '',
    modifier: fields.modifier || '',
    item_number: fields.item_number || '',
    sub_item: fields.sub_item || '',
    rule: fields.rule || null,
    reason: fields.reason || '',
    normalized: fields.normalized || '',
  };
}

/**
 * Validate a HCPCS/CPT/SSMC supply code string.
 * Ported deterministically from hcpcs_validator.py:validate_code.
 */
function validateCode(raw) {
  if (raw === null || raw === undefined) {
    return makeValidationResult({
      valid: false,
      rule: 'empty_code',
      reason: 'Empty code',
    });
  }
  if (typeof raw !== 'string') {
    return makeValidationResult({
      valid: false,
      rule: 'unrecognized_code_format',
      reason: `Unrecognized code format: '${String(raw)}'`,
    });
  }

  const cleaned = raw.trim().toUpperCase();
  if (!cleaned) {
    return makeValidationResult({
      valid: false,
      rule: 'empty_code',
      reason: 'Empty code',
    });
  }

  // Try SSMC supply form first (matches hcpcs_validator.py precedence)
  let m = SSMC_SUPPLY_RE.exec(cleaned);
  if (m) {
    const hcpcs = m[1];
    const itemNum = m[2];
    const subItem = m[4] || '';
    const letter = hcpcs[0];
    const digits = parseInt(hcpcs.slice(1), 10);

    if (!hasOwn(HCPCS_L2_RANGES, letter)) {
      return makeValidationResult({
        valid: false,
        code_type: 'hcpcs_l2',
        rule: 'unknown_hcpcs_prefix',
        reason: `Unknown HCPCS prefix '${letter}'`,
      });
    }

    const [lo, hi] = HCPCS_L2_RANGES[letter];
    if (digits < lo || digits > hi) {
      return makeValidationResult({
        valid: false,
        code_type: 'hcpcs_l2',
        base_code: hcpcs,
        rule: 'hcpcs_out_of_range',
        reason: `${hcpcs} outside valid range ${letter}${pad4(lo)}-${letter}${pad4(hi)}`,
      });
    }

    const normalized = subItem ? `${hcpcs}-${itemNum}-${subItem}` : `${hcpcs}-${itemNum}`;
    return makeValidationResult({
      valid: true,
      code_type: 'ssmc_supply',
      base_code: hcpcs,
      item_number: itemNum,
      sub_item: subItem,
      normalized,
    });
  }

  // Try HCPCS Level II
  m = HCPCS_L2_RE.exec(cleaned);
  if (m) {
    const letter = m[1];
    const digits = parseInt(m[2], 10);
    const modifier = m[3] || '';

    if (!hasOwn(HCPCS_L2_RANGES, letter)) {
      return makeValidationResult({
        valid: false,
        code_type: 'hcpcs_l2',
        rule: 'unknown_hcpcs_prefix',
        reason: `Unknown HCPCS prefix '${letter}'`,
      });
    }

    const [lo, hi] = HCPCS_L2_RANGES[letter];
    const base = `${letter}${pad4(digits)}`;
    if (digits < lo || digits > hi) {
      return makeValidationResult({
        valid: false,
        code_type: 'hcpcs_l2',
        base_code: base,
        rule: 'hcpcs_out_of_range',
        reason: `${base} outside valid range ${letter}${pad4(lo)}-${letter}${pad4(hi)}`,
      });
    }

    let normalized = base;
    if (modifier) {
      if (!MODIFIER_RE.test(modifier)) {
        return makeValidationResult({
          valid: false,
          code_type: 'hcpcs_l2',
          base_code: base,
          rule: 'invalid_modifier',
          reason: `Invalid modifier '${modifier}'`,
        });
      }
      normalized += `-${modifier}`;
    }

    return makeValidationResult({
      valid: true,
      code_type: 'hcpcs_l2',
      base_code: base,
      modifier,
      normalized,
    });
  }

  // Try CPT (5 digits)
  m = CPT_RE.exec(cleaned);
  if (m) {
    const code = m[1];
    const modifier = m[2] || '';
    const codeInt = parseInt(code, 10);

    if (codeInt < 100 || codeInt > 99499) {
      return makeValidationResult({
        valid: false,
        code_type: 'cpt',
        base_code: code,
        rule: 'cpt_out_of_range',
        reason: `CPT ${code} outside valid range 00100-99499`,
      });
    }

    let normalized = code;
    if (modifier) {
      if (!MODIFIER_RE.test(modifier)) {
        return makeValidationResult({
          valid: false,
          code_type: 'cpt',
          base_code: code,
          rule: 'invalid_modifier',
          reason: `Invalid modifier '${modifier}'`,
        });
      }
      normalized += `-${modifier}`;
    }

    return makeValidationResult({
      valid: true,
      code_type: 'cpt',
      base_code: code,
      modifier,
      normalized,
    });
  }

  return makeValidationResult({
    valid: false,
    rule: 'unrecognized_code_format',
    reason: `Unrecognized code format: '${raw}'`,
  });
}

/**
 * Validate a batch of raw code strings.
 * Ported from hcpcs_validator.py:validate_batch.
 */
function validateBatch(codes) {
  const valid = [];
  const invalid = [];
  const list = Array.isArray(codes) ? codes : [];
  for (const code of list) {
    const result = validateCode(code);
    if (result.valid) valid.push(result);
    else invalid.push(result);
  }
  return { valid, invalid };
}

/**
 * Extract the best description string from a codeTable entry.
 * Ported from code_descriptions.py: prefers long_description, then short_description.
 */
function extractDescriptionFromEntry(entry) {
  if (typeof entry === 'string') return entry.trim();
  if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    const candidate = entry.long_description || entry.short_description || entry.description || '';
    return typeof candidate === 'string' ? candidate.trim() : '';
  }
  return '';
}

/**
 * Build a flat uppercase code -> description map from a caller-supplied codeTable.
 * Ported from code_descriptions.py:get_description_reference.
 */
function buildDescriptionReference(codeTable) {
  const map = {};
  if (!codeTable || typeof codeTable !== 'object' || Array.isArray(codeTable)) {
    return map;
  }
  for (const key of Object.keys(codeTable).sort()) {
    const normalizedKey = String(key).trim().toUpperCase();
    if (!normalizedKey) continue;
    map[normalizedKey] = extractDescriptionFromEntry(codeTable[key]);
  }
  return map;
}

/**
 * Look up a code description in a caller-supplied codeTable.
 * Returns "" if unknown (e.g. CPT Level I or CDT D-codes outside public HCPCS L2 dataset).
 * Never treats a missing description as an error (matches code_descriptions.py).
 */
function lookupCodeDescription(code, codeTable) {
  if (!code || !codeTable || typeof codeTable !== 'object' || Array.isArray(codeTable)) {
    return '';
  }
  const key = String(code).trim().toUpperCase();
  if (!key) return '';
  if (hasOwn(codeTable, key)) {
    return extractDescriptionFromEntry(codeTable[key]);
  }
  const ref = buildDescriptionReference(codeTable);
  return hasOwn(ref, key) ? ref[key] : '';
}

/**
 * Validate a single extracted row.
 * Returns { valid, codeResult, failedRules }.
 */
function validateRow(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    return {
      valid: false,
      codeResult: makeValidationResult({ valid: false, rule: 'invalid_row', reason: 'Row must be an object' }),
      failedRules: ['invalid_row'],
    };
  }

  const failedRules = [];
  const codeResult = validateCode(row.code);
  if (!codeResult.valid && codeResult.rule) {
    failedRules.push(codeResult.rule);
  }

  if (row.units !== undefined && row.units !== null) {
    if (typeof row.units !== 'number' || !Number.isFinite(row.units) || row.units <= 0) {
      failedRules.push('invalid_units');
    }
  }

  if (row.amount !== undefined && row.amount !== null) {
    if (typeof row.amount !== 'number' || !Number.isFinite(row.amount) || row.amount < 0) {
      failedRules.push('invalid_amount');
    }
  }

  return {
    valid: failedRules.length === 0,
    codeResult,
    failedRules,
  };
}

function run(input, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const now = typeof options.now === 'string' ? options.now : null;

  const inputSha256 = sha256Hex(canonicalJson(input === undefined ? null : input));
  const stageInput = input && typeof input === 'object' && !Array.isArray(input) ? input : null;
  const hasRowsArray = Boolean(stageInput && Array.isArray(stageInput.extractedRows));
  const rawRows = hasRowsArray ? stageInput.extractedRows : [];

  const descriptionRef = buildDescriptionReference(stageInput ? stageInput.codeTable : null);
  const codeTableSize = Object.keys(descriptionRef).length;

  const acceptedRows = [];
  const failingRuleCounts = {};
  const codeTypeCounts = {};
  let rowsEvaluated = 0;
  let rowsFlagged = 0;
  let descriptionsMatched = 0;

  for (let i = 0; i < rawRows.length; i += 1) {
    const row = rawRows[i];
    const check = validateRow(row);
    rowsEvaluated += 1;

    if (!check.valid) {
      rowsFlagged += 1;
      for (const ruleName of check.failedRules) {
        failingRuleCounts[ruleName] = (failingRuleCounts[ruleName] || 0) + 1;
      }
      continue;
    }

    const r = check.codeResult;
    codeTypeCounts[r.code_type] = (codeTypeCounts[r.code_type] || 0) + 1;

    let referenceDescription = '';
    if (hasOwn(descriptionRef, r.normalized) && descriptionRef[r.normalized]) {
      referenceDescription = descriptionRef[r.normalized];
    } else if (hasOwn(descriptionRef, r.base_code) && descriptionRef[r.base_code]) {
      referenceDescription = descriptionRef[r.base_code];
    }
    if (referenceDescription) {
      descriptionsMatched += 1;
    }

    acceptedRows.push({
      row_index: i,
      code: r.normalized,
      base_code: r.base_code,
      code_type: r.code_type,
      modifier: r.modifier,
      item_number: r.item_number,
      sub_item: r.sub_item,
      description: typeof row.description === 'string' ? row.description : '',
      reference_description: referenceDescription,
      units: row.units === undefined ? null : row.units,
      amount: row.amount === undefined ? null : row.amount,
    });
  }

  const failingRules = sortCountsObject(failingRuleCounts);
  const byCodeType = sortCountsObject(codeTypeCounts);

  // Self-check: every row in extractedRows was evaluated, counts partition the input,
  // and every row accepted in output passes validateCode cleanly.
  const allAcceptedValid = acceptedRows.every((row) => validateCode(row.code).valid);
  const everyRowEvaluated =
    hasRowsArray &&
    rowsEvaluated === rawRows.length &&
    acceptedRows.length + rowsFlagged === rawRows.length &&
    allAcceptedValid;

  let decision = 'no_input';
  if (hasRowsArray) {
    decision = rowsFlagged > 0 ? 'rows_flagged' : 'rows_valid';
  }

  const receipt = {
    stage: STAGE_ID,
    agent: AGENT_PATH,
    input_sha256: inputSha256,
    decision,
    detail: {
      rows_total: rawRows.length,
      rows_evaluated: rowsEvaluated,
      rows_valid: acceptedRows.length,
      rows_flagged: rowsFlagged,
      escalated_count: rowsFlagged,
      failing_rules: failingRules,
      by_code_type: byCodeType,
      code_table_size: codeTableSize,
      descriptions_matched: descriptionsMatched,
      accepted_rows_sha256: sha256Hex(canonicalJson(acceptedRows)),
    },
    action: 'validated_extracted_rows',
    performed: everyRowEvaluated,
    verify: {
      check: 'all_rows_evaluated',
      pass: everyRowEvaluated,
    },
    wall: everyRowEvaluated ? null : 'no_extracted_rows_in_input',
    escalation:
      rowsFlagged > 0
        ? { to_agent: ESCALATION_TO, reason: ESCALATION_REASON }
        : null,
  };

  const output = {
    now,
    accepted_rows: acceptedRows,
    document_read: {
      action: 'document_read',
      performed: false,
      wall: DOCUMENT_READ_WALL,
    },
    summary: {
      rows_total: rawRows.length,
      rows_evaluated: rowsEvaluated,
      rows_valid: acceptedRows.length,
      rows_flagged: rowsFlagged,
      failing_rules: failingRules,
      by_code_type: byCodeType,
      descriptions_matched: descriptionsMatched,
    },
  };

  return { receipt, output };
}

module.exports = {
  id: STAGE_ID,
  run,
  validateCode,
  validateBatch,
  lookupCodeDescription,
  buildDescriptionReference,
  HCPCS_L2_RANGES,
  canonicalJson,
};
