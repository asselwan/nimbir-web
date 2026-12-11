'use strict';

// Nimbir cycle stage agent: "charge_capture" — capture charges from a bulk
// charge-entry text against a charge master.
//
// Source (read-only, not imported): the charge-capture routes in the api-server
// library, src/routes/charge-capture.ts. Those routes answer three questions:
//   * /charge-capture/parse-bulk and /charge-capture/parse-voice turn a free-form
//     utterance into structured rows,
//   * /charge-capture/smart-match picks catalog items for a typed fragment,
//   * /charge-capture/suggest-code proposes a CDM code for an item name.
// Every one of them is a model call over the network.
//
// This module ports only the parts of that surface that need no model and no
// network, and that are deterministic:
//   * the deterministic part of parse-bulk: splitting a bulk text into charge
//     rows and keeping a row only when its values are well formed, and
//   * the deterministic part of the catalog matching: a row survives only when
//     its code is present in the supplied charge master, compared by exact code.
// The model parts (free-form phrase parsing, fuzzy item matching, code
// suggestion) are deliberately not ported. A row that the deterministic parser
// cannot read, and a row whose code is not in the master, are not guessed at:
// they go to another agent as one escalation.
//
// Contract (cycle/CHARTER.md):
//   run(input, opts) -> { receipt, output }
//   input  = { bulkText, chargeMaster }
//   output = { captured, unmatched, unparsed }
//
// Charge line format (deterministic, one charge per line, fields separated by
// "|" or a tab):
//     <code> | <description> | <units> | <date of service>
// The date may be YYYY-MM-DD, YYYY/MM/DD or DD-MM-YYYY / DD/MM/YYYY (day first
// unless the second field is unambiguously a month); it is normalised to
// YYYY-MM-DD. A line that does not yield a code, a non-empty description, a
// positive unit count and a valid calendar date is unparsed.
//
// No clock, no random value, no network, no database. opts.now is accepted and
// deliberately unused: the same input always yields byte-identical receipts.

const crypto = require('node:crypto');

const ID = 'charge_capture';
const AGENT_PATH = 'cycle/agents/charge_capture';

// A row the stage cannot settle goes to another agent, never to a person.
const ESCALATION_TO = 'charge-research';
const ESCALATION_REASON = 'unmatched_or_unparsed';

// A charge code: letters, digits and the separators used by CDM codes.
const CODE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

// ---------------------------------------------------------------------------
// Canonical JSON and hashing
// ---------------------------------------------------------------------------

function canonicalJson(value) {
  if (value === undefined) return 'null';
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(String(value));
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

// ---------------------------------------------------------------------------
// Field parsing
// ---------------------------------------------------------------------------

function pad2(n) {
  return String(n).padStart(2, '0');
}

// Builds a YYYY-MM-DD string, or null when the date does not exist on the
// calendar (2025-02-30 is not a date).
function isoDate(year, month, day) {
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) return null;
  if (year < 1000 || year > 9999) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() !== month - 1 ||
    probe.getUTCDate() !== day
  ) {
    return null;
  }
  return `${year}-${pad2(month)}-${pad2(day)}`;
}

// Date of service: YYYY-MM-DD, YYYY/MM/DD, DD-MM-YYYY, DD/MM/YYYY.
function parseDateOfService(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text) return null;

  let m = text.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (m) return isoDate(Number(m[1]), Number(m[2]), Number(m[3]));

  m = text.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (m) {
    const first = Number(m[1]);
    const second = Number(m[2]);
    const year = Number(m[3]);
    if (first > 12) return isoDate(year, second, first); // day first, unambiguous
    if (second > 12) return isoDate(year, first, second); // month first, unambiguous
    return isoDate(year, second, first); // day first by default
  }

  return null;
}

// Units: a positive count. Zero and negatives are not a captureable quantity.
function parseUnits(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text || !/^\d+(?:\.\d+)?$/.test(text)) return null;
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0) return null;
  return value;
}

// The charge master row may name its code under any of these keys.
function masterCode(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  for (const key of ['code', 'charge_code', 'item_code', 'cdm']) {
    if (typeof row[key] === 'string' && row[key].trim()) return row[key].trim();
  }
  return null;
}

// ---------------------------------------------------------------------------
// Line parsing
// ---------------------------------------------------------------------------

function splitFields(line) {
  if (line.includes('|')) return line.split('|');
  if (line.includes('\t')) return line.split('\t');
  return null;
}

/**
 * Parses one charge line into { code, description, units, date_of_service }.
 * Returns { ok: true, charge } or { ok: false, reason }.
 */
function parseChargeLine(line) {
  const text = String(line == null ? '' : line).trim();
  if (!text) return { ok: false, reason: 'blank_line' };

  const fields = splitFields(text);
  if (!fields) return { ok: false, reason: 'missing_fields' };

  const parts = fields.map((f) => String(f).trim());
  if (parts.length !== 4) return { ok: false, reason: 'field_count' };

  const [rawCode, rawDescription, rawUnits, rawDate] = parts;

  if (!rawCode || !CODE_PATTERN.test(rawCode)) return { ok: false, reason: 'bad_code' };
  if (!rawDescription) return { ok: false, reason: 'missing_description' };

  const units = parseUnits(rawUnits);
  if (units === null) return { ok: false, reason: 'bad_units' };

  const dateOfService = parseDateOfService(rawDate);
  if (!dateOfService) return { ok: false, reason: 'bad_date_of_service' };

  return {
    ok: true,
    charge: {
      code: rawCode,
      description: rawDescription,
      units,
      date_of_service: dateOfService,
    },
  };
}

// ---------------------------------------------------------------------------
// The stage agent
// ---------------------------------------------------------------------------

function run(input, opts) {
  const stageInput = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const bulkText = typeof stageInput.bulkText === 'string' ? stageInput.bulkText : '';
  const chargeMaster = Array.isArray(stageInput.chargeMaster) ? stageInput.chargeMaster : [];

  // The master is indexed by exact code. First row wins on a duplicate code.
  const masterByCode = new Map();
  for (const row of chargeMaster) {
    const code = masterCode(row);
    if (code && !masterByCode.has(code)) masterByCode.set(code, row);
  }

  const lines = bulkText.split(/\r\n|\r|\n/);
  const captured = [];
  const unmatched = [];
  const unparsed = [];

  for (const rawLine of lines) {
    const line = String(rawLine).trim();
    if (!line) continue;

    const parsed = parseChargeLine(line);
    if (!parsed.ok) {
      unparsed.push({ line, reason: parsed.reason });
      continue;
    }

    const charge = parsed.charge;
    if (masterByCode.has(charge.code)) {
      captured.push(charge);
    } else {
      unmatched.push(charge);
    }
  }

  const unmatchedCount = unmatched.length;
  const unparsedCount = unparsed.length;
  const escalatedCount = unmatchedCount + unparsedCount;

  // Every captured charge was checked against the master: a charge is captured
  // only when its exact code is in the master index.
  const allCapturedChecked = captured.every((c) => masterByCode.has(c.code));
  const performed = captured.length > 0 && allCapturedChecked;

  const sortedCodes = (list) => Array.from(new Set(list.map((c) => c.code))).sort();
  const capturedUnits = captured.reduce((acc, c) => acc + c.units, 0);

  const decision = captured.length === 0 ? 'no_capture' : (escalatedCount > 0 ? 'partial_capture' : 'captured');

  const receipt = {
    stage: ID,
    agent: AGENT_PATH,
    input_sha256: sha256Hex(canonicalJson(stageInput)),
    decision,
    detail: {
      lines_total: captured.length + unmatched.length + unparsed.length,
      charges_parsed: captured.length + unmatched.length,
      charges_captured: captured.length,
      captured_units_total: capturedUnits,
      unmatched_count: unmatchedCount,
      unparsed_count: unparsedCount,
      escalated_count: escalatedCount,
      master_rows: chargeMaster.length,
      master_codes: Array.from(masterByCode.keys()).sort(),
      captured_codes: sortedCodes(captured),
      unmatched_codes: sortedCodes(unmatched),
      captured_sha256: sha256Hex(canonicalJson(captured)),
    },
    action: 'captured_charges',
    performed,
    verify: {
      check: 'captured_charges_matched_to_master',
      pass: performed,
    },
    wall: performed ? null : 'no_capturable_charges',
    escalation:
      escalatedCount > 0
        ? { to_agent: ESCALATION_TO, reason: ESCALATION_REASON }
        : null,
  };

  const output = {
    captured,
    unmatched,
    unparsed,
  };

  // opts.now is supplied by the caller and deliberately not used: the receipt
  // carries no timestamp, so the same input always yields the same receipt.
  void (opts && opts.now);

  return { receipt, output };
}

module.exports = {
  id: ID,
  run,
  parseChargeLine,
  parseDateOfService,
  parseUnits,
  canonicalJson,
};
