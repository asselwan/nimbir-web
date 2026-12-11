'use strict';

// Nimbir cycle stage agent: "submission" — build an X12 837P professional claim
// file from a scrubbed claim case, then check the file the agent just built.
//
// Contract (cycle/CHARTER.md & cycle/AGENT_JOB.md):
//   module.exports = { id: 'submission', run }
//   run(input, opts) -> { receipt, output }
//
// Input (plain JSON, supplied by the caller — synthetic data only):
//
//   {
//     interchange:   { date, time, controlNumber, usageIndicator? },
//     sender:        { id, qualifier? },
//     receiver:      { id, qualifier? },
//     functionalGroup: { controlNumber, version? },
//     transaction:     { controlNumber, version? },
//     billingProvider: { name, npi, address?: { line1, city, state, postalCode } },
//     subscriber:      { memberId, lastName, firstName?, address? },
//     patient?:        { lastName, firstName? },
//     payer:           { name, id },
//     claim:           { id, totalCharge, placeOfService, date? },
//     diagnoses:       [ { code } ],
//     serviceLines:    [ { procedureCode, modifiers, charge, units, serviceDate } ]
//   }
//
// The agent builds the 837P interchange text: ISA, GS, ST, BHT, loop 1000A
// (billing provider) and 1000B (payee), loop 2000A (patient) with 2010AA
// (subscriber), loop 2000B (payer) with 2010BA (subscriber) and 2010BB
// (patient), loop 2300 (CLM and HI) and loop 2400 (LX, SV1, DTP 472), then SE,
// GE and IEA.
//
// It then checks its own effect by parsing the file back and confirming:
//   * the segment count in SE01 matches the segments actually written,
//   * the control number in ST matches the control number in SE,
//   * the control number in GS matches the control number in GE,
//   * the control number in ISA matches the control number in IEA,
//   * every required segment and every required loop is present,
//   * the sum of the SV1 line charges equals CLM02,
//   * the claim round-trips to the same line count and the same procedure codes.
//
// Dates and control numbers come from the input. The clock is never read and no
// random value is used, so the same input always yields byte-identical results.
//
// Sending the file is a different action and needs an outside feed: this stage
// builds and checks the file, it does not send it. The receipt therefore always
// carries the wall "needs_feed: clearing house or payer portal" for the sending
// step. performed is true only when this module built the file and its own
// round-trip check passed.
//
// No network, no database, no new stored ledger. No patient, member or claim
// identifier ever reaches a receipt: receipts carry counts, codes and hashes.

const crypto = require('node:crypto');

const STAGE_ID = 'submission';
const AGENT_PATH = 'cycle/agents/submission';
const ACTION = 'built_837p_file';

// The sending step needs an outside feed this stage does not have.
const SENDING_WALL = 'needs_feed: clearing house or payer portal';

// The self-check the stage performs on its own output.
const VERIFY_CHECK = 'round_trip_self_check';

// A case the stage cannot settle goes to another agent, never to a person.
const ESCALATION_AGENT = 'scrub';
const REASON_MISSING_INPUT = 'missing_required_input';
const REASON_CHARGE_MISMATCH = 'charge_total_mismatch';
const REASON_SELF_CHECK = 'self_check_failed';

// X12 delimiters. The repetition separator is declared in ISA11 and is used
// between repeated procedure modifiers in SV1.
const ELEMENT_SEP = '*';
const REPETITION_SEP = '^';
const COMPONENT_SEP = ':';
const SEGMENT_TERM = '~';

const DEFAULT_VERSION = '005010X222A1';
const DEFAULT_USAGE_INDICATOR = 'T';
const DEFAULT_TIME = '1200';
const DEFAULT_ID_QUALIFIER = 'ZZ';

// Segments that must be present in the built file.
const REQUIRED_SEGMENTS = Object.freeze([
  'ISA', 'GS', 'ST', 'BHT', 'NM1', 'CLM', 'HI', 'LX', 'SV1', 'DTP', 'SE', 'GE', 'IEA',
]);

// Loops that must be present in the built file.
const REQUIRED_LOOPS = Object.freeze([
  '1000A', '1000B', '2000A', '2010AA', '2000B', '2010BA', '2010BB',
]);

// ---------------------------------------------------------------------------
// Canonical JSON and hashing
// ---------------------------------------------------------------------------

function canonicalJson(value) {
  if (value === undefined || value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return '[' + value.map((item) => (item === undefined ? 'null' : canonicalJson(item))).join(',') + ']';
  }
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  const pairs = [];
  for (const key of keys) {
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

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

// First value found under any of the given keys.
function pick(source, keys) {
  if (!isPlainObject(source)) return undefined;
  for (const key of keys) {
    if (source[key] !== undefined && source[key] !== null) return source[key];
  }
  return undefined;
}

function trimmed(value) {
  if (value === undefined || value === null) return null;
  const text = String(value).trim();
  return text ? text : null;
}

function padStart(value, width) {
  return String(value).padStart(width, '0');
}

/**
 * A date from the input, normalised to CCYYMMDD. Accepts YYYY-MM-DD and
 * CCYYMMDD. The clock is never consulted.
 */
function normaliseDate(raw) {
  const text = trimmed(raw);
  if (!text) return null;
  let m = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return `${m[1]}${m[2]}${m[3]}`;
  }
  m = text.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) {
    const month = Number(m[2]);
    const day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    return `${m[1]}${m[2]}${m[3]}`;
  }
  return null;
}

// A monetary amount, kept in cents so sums are exact.
function normaliseAmount(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = String(raw).trim().replace(/^\$/, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return null;
  const cents = Math.round(Number(text) * 100);
  if (!Number.isFinite(cents)) return null;
  return cents;
}

function formatAmount(cents) {
  const whole = Math.floor(Math.abs(cents) / 100);
  const part = String(Math.abs(cents) % 100).padStart(2, '0');
  const sign = cents < 0 ? '-' : '';
  return `${sign}${whole}.${part}`;
}

function normaliseUnits(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return null;
  const units = Number(text);
  if (!Number.isSafeInteger(units) || units <= 0) return null;
  return units;
}

function normaliseCode(raw) {
  const text = trimmed(raw);
  if (!text) return null;
  return text.toUpperCase();
}

function normaliseModifiers(raw) {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const item of list) {
    if (item === undefined || item === null) continue;
    for (const token of String(item).split(/[,;\s]+/)) {
      const code = trimmed(token);
      if (code) out.push(code.toUpperCase());
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Reading the case
// ---------------------------------------------------------------------------

function readParty(raw, idKeys) {
  if (typeof raw === 'string') return { id: trimmed(raw), qualifier: null };
  if (!isPlainObject(raw)) return { id: null, qualifier: null };
  return {
    id: trimmed(pick(raw, idKeys)),
    qualifier: trimmed(pick(raw, ['qualifier', 'idQualifier', 'id_qualifier'])),
  };
}

function readAddress(raw) {
  if (!isPlainObject(raw)) return null;
  const line1 = trimmed(pick(raw, ['line1', 'addressLine1', 'address_line1']));
  const city = trimmed(pick(raw, ['city']));
  const state = trimmed(pick(raw, ['state', 'stateCode']));
  const postalCode = trimmed(pick(raw, ['postalCode', 'postal_code', 'zip']));
  if (!line1 && !city && !state && !postalCode) return null;
  return { line1, city, state, postalCode };
}

/**
 * Reads and validates the case. Returns { ok, kase, missing } where missing
 * lists the field paths that were required but not supplied.
 */
function readCase(stageInput) {
  const missing = [];
  const require = (value, path) => {
    if (value === undefined || value === null || value === '') missing.push(path);
    return value;
  };

  const interchange = pick(stageInput, ['interchange', 'envelope']) || {};
  const sender = readParty(pick(stageInput, ['sender']), ['id', 'senderId', 'sender_id']);
  const receiver = readParty(pick(stageInput, ['receiver']), ['id', 'receiverId', 'receiver_id']);
  const functionalGroup = pick(stageInput, ['functionalGroup', 'functional_group', 'group']) || {};
  const transaction = pick(stageInput, ['transaction', 'transactionSet', 'transaction_set']) || {};
  const providerRaw = pick(stageInput, ['billingProvider', 'billing_provider', 'provider']) || {};
  const subscriberRaw = pick(stageInput, ['subscriber']) || {};
  const patientRaw = pick(stageInput, ['patient']) || {};
  const payerRaw = pick(stageInput, ['payer']) || {};
  const claimRaw = pick(stageInput, ['claim', 'claimHeader', 'claim_header']) || {};
  const diagnosesRaw = pick(stageInput, ['diagnoses', 'diagnosisCodes', 'diagnosis_codes']) || [];
  const linesRaw = pick(stageInput, ['serviceLines', 'service_lines', 'lines']) || [];

  const interchangeDate = normaliseDate(pick(interchange, ['date', 'interchangeDate']));
  require(interchangeDate, 'interchange.date');
  const interchangeTime = trimmed(pick(interchange, ['time', 'interchangeTime'])) || DEFAULT_TIME;
  if (!/^\d{4}$/.test(interchangeTime)) missing.push('interchange.time');
  const interchangeControl = trimmed(pick(interchange, ['controlNumber', 'control_number', 'control']));
  require(interchangeControl, 'interchange.controlNumber');

  require(sender.id, 'sender.id');
  require(receiver.id, 'receiver.id');

  const groupControl = trimmed(pick(functionalGroup, ['controlNumber', 'control_number', 'control']));
  require(groupControl, 'functionalGroup.controlNumber');
  const transactionControl = trimmed(pick(transaction, ['controlNumber', 'control_number', 'control']));
  require(transactionControl, 'transaction.controlNumber');

  const providerName = trimmed(pick(providerRaw, ['name', 'organizationName', 'orgName']));
  require(providerName, 'billingProvider.name');
  const providerId = trimmed(pick(providerRaw, ['npi', 'id', 'providerId', 'taxonomyId']));
  require(providerId, 'billingProvider.npi');

  const subscriberLast = trimmed(pick(subscriberRaw, ['lastName', 'last_name', 'familyName']));
  require(subscriberLast, 'subscriber.lastName');
  const subscriberMemberId = trimmed(pick(subscriberRaw, ['memberId', 'member_id', 'id', 'subscriberId']));
  require(subscriberMemberId, 'subscriber.memberId');
  const subscriberFirst = trimmed(pick(subscriberRaw, ['firstName', 'first_name', 'givenName']));

  const patientLast = trimmed(pick(patientRaw, ['lastName', 'last_name', 'familyName'])) || subscriberLast;
  const patientFirst = trimmed(pick(patientRaw, ['firstName', 'first_name', 'givenName'])) || subscriberFirst;

  const payerName = trimmed(pick(payerRaw, ['name', 'payerName']));
  require(payerName, 'payer.name');
  const payerId = trimmed(pick(payerRaw, ['id', 'payerId', 'payer_id']));
  require(payerId, 'payer.id');

  const claimId = trimmed(pick(claimRaw, ['id', 'claimId', 'claim_id']));
  require(claimId, 'claim.id');
  const totalCharge = normaliseAmount(pick(claimRaw, ['totalCharge', 'total_charge', 'totalAmount']));
  if (totalCharge === null) missing.push('claim.totalCharge');
  const placeOfService = trimmed(pick(claimRaw, ['placeOfService', 'place_of_service', 'pos']));
  require(placeOfService, 'claim.placeOfService');
  const claimDate = normaliseDate(pick(claimRaw, ['date', 'statementDate', 'claimDate']));

  const diagnoses = [];
  const rawDiagnoses = Array.isArray(diagnosesRaw) ? diagnosesRaw : [];
  for (const entry of rawDiagnoses) {
    const code = normaliseCode(pick(entry, ['code', 'diagnosisCode', 'diagnosis_code', 'icd']));
    if (code) diagnoses.push({ code });
  }
  if (diagnoses.length === 0) missing.push('diagnoses');

  const lines = [];
  const rawLines = Array.isArray(linesRaw) ? linesRaw : [];
  for (const entry of rawLines) {
    const procedureCode = normaliseCode(pick(entry, ['procedureCode', 'procedure_code', 'cpt', 'code']));
    const charge = normaliseAmount(pick(entry, ['charge', 'lineCharge', 'line_charge', 'amount']));
    const units = normaliseUnits(pick(entry, ['units', 'unitCount', 'unit_count']));
    const serviceDate = normaliseDate(pick(entry, ['serviceDate', 'service_date', 'dateOfService', 'dos']));
    if (!procedureCode || charge === null || units === null || !serviceDate) {
      missing.push('serviceLines');
      continue;
    }
    lines.push({
      procedureCode,
      modifiers: normaliseModifiers(pick(entry, ['modifiers', 'modifier'])),
      charge,
      units,
      serviceDate,
    });
  }
  if (lines.length === 0) missing.push('serviceLines');

  if (missing.length > 0) {
    return { ok: false, missing: Array.from(new Set(missing)).sort(), kase: null };
  }

  const kase = {
    interchange: {
      date: interchangeDate,
      time: interchangeTime,
      controlNumber: interchangeControl,
      usageIndicator: trimmed(pick(interchange, ['usageIndicator', 'usage_indicator'])) || DEFAULT_USAGE_INDICATOR,
    },
    sender: {
      id: sender.id,
      qualifier: sender.qualifier || DEFAULT_ID_QUALIFIER,
    },
    receiver: {
      id: receiver.id,
      qualifier: receiver.qualifier || DEFAULT_ID_QUALIFIER,
    },
    functionalGroup: {
      controlNumber: groupControl,
      version: trimmed(pick(functionalGroup, ['version', 'versionCode'])) || DEFAULT_VERSION,
    },
    transaction: {
      controlNumber: transactionControl,
      version: trimmed(pick(transaction, ['version', 'versionCode'])) || DEFAULT_VERSION,
    },
    provider: {
      name: providerName,
      id: providerId,
      address: readAddress(pick(providerRaw, ['address'])),
    },
    subscriber: {
      memberId: subscriberMemberId,
      lastName: subscriberLast,
      firstName: subscriberFirst,
      address: readAddress(pick(subscriberRaw, ['address'])),
    },
    patient: {
      lastName: patientLast,
      firstName: patientFirst,
    },
    payer: {
      name: payerName,
      id: payerId,
    },
    claim: {
      id: claimId,
      totalCharge,
      placeOfService,
      date: claimDate,
    },
    diagnoses,
    lines,
  };

  // The claim date falls back to the earliest service date, then to the
  // interchange date. It always comes from the input, never from the clock.
  const serviceDates = kase.lines.map((line) => line.serviceDate).sort();
  kase.claim.date = claimDate || serviceDates[0] || kase.interchange.date;

  return { ok: true, missing: [], kase };
}

// ---------------------------------------------------------------------------
// Building the 837P file
// ---------------------------------------------------------------------------

function seg(...elements) {
  return [elements[0]].concat(elements.slice(1).map((e) => (e === undefined || e === null ? '' : String(e)))).join(ELEMENT_SEP);
}

function addressSegments(address) {
  if (!address) return [];
  const out = [];
  if (address.line1) out.push(seg('N3', address.line1));
  if (address.city || address.state || address.postalCode) {
    out.push(seg('N4', address.city, address.state, address.postalCode));
  }
  return out;
}

/**
 * Builds the 837P interchange text. Returns { text, segmentCount, stSegments }.
 */
function build837p(kase) {
  const envelope = [];
  const tx = [];

  // Envelope.
  envelope.push(seg(
    'ISA', '00', '          ', '00', '          ',
    kase.sender.qualifier, kase.sender.id,
    kase.receiver.qualifier, kase.receiver.id,
    kase.interchange.date.slice(2), kase.interchange.time,
    REPETITION_SEP, '00501', kase.interchange.controlNumber,
    '0', kase.interchange.usageIndicator, COMPONENT_SEP,
  ));
  envelope.push(seg(
    'GS', 'HC', kase.sender.id, kase.receiver.id,
    kase.interchange.date, kase.interchange.time,
    kase.functionalGroup.controlNumber, 'X', kase.functionalGroup.version,
  ));
  tx.push(seg('ST', '837', kase.transaction.controlNumber, kase.transaction.version));
  tx.push(seg(
    'BHT', '0019', '00', kase.claim.id,
    kase.claim.date, kase.interchange.time, 'CH',
  ));

  // Loop 1000A: billing provider.
  tx.push(seg('HL', '1', '', '20', '1'));
  tx.push(seg('NM1', '41', '2', kase.provider.name, '', '', '', '', '46', 'TIN', '', 'XX', kase.provider.id));
  tx.push(...addressSegments(kase.provider.address));

  // Loop 1000B: payee (the subscriber).
  tx.push(seg('HL', '2', '1', '20', '0'));
  tx.push(seg('NM1', '85', '2', kase.subscriber.lastName, kase.subscriber.firstName, '', '', '', 'MI', kase.subscriber.memberId));
  tx.push(...addressSegments(kase.subscriber.address));

  // Loop 2000A: patient, with 2010AA (subscriber name).
  tx.push(seg('HL', '3', '2', '22', '1'));
  tx.push(seg('NM1', 'IL', '1', kase.patient.lastName, kase.patient.firstName));
  tx.push(seg('NM1', 'IL', '1', kase.subscriber.lastName, kase.subscriber.firstName));

  // Loop 2000B: payer, with 2010BA (subscriber name) and 2010BB (patient name).
  tx.push(seg('HL', '4', '3', '23', '0'));
  tx.push(seg('NM1', 'PR', '2', kase.payer.name, '', '', '', '', 'PI', kase.payer.id));
  tx.push(seg('NM1', 'IL', '1', kase.subscriber.lastName, kase.subscriber.firstName));
  tx.push(seg('NM1', 'IL', '1', kase.patient.lastName, kase.patient.firstName));

  // Loop 2300: claim header.
  tx.push(seg(
    'CLM', kase.claim.id, formatAmount(kase.claim.totalCharge), '',
    kase.claim.placeOfService, '11', '1', '1',
  ));
  tx.push(seg('DTP', '434', 'D8', kase.claim.date));

  // Loop 2300: health care diagnoses.
  const hiElements = ['HI'];
  kase.diagnoses.forEach((diagnosis, index) => {
    hiElements.push(`${index === 0 ? 'ABK' : 'ABF'}${COMPONENT_SEP}${diagnosis.code}`);
  });
  tx.push(hiElements.join(ELEMENT_SEP));

  // Loop 2400: service lines.
  kase.lines.forEach((line, index) => {
    const modifierText = line.modifiers.join(REPETITION_SEP);
    tx.push(seg('LX', String(index + 1)));
    tx.push(seg(
      'SV1', `HC${COMPONENT_SEP}${line.procedureCode}`, modifierText,
      formatAmount(line.charge), String(line.units), 'UN',
    ));
    tx.push(seg('DTP', '472', 'D8', line.serviceDate));
  });

  // Transaction trailer. SE01 counts the segments of the transaction set, ST
  // through SE inclusive.
  const stSegmentCount = tx.length + 1;
  tx.push(seg('SE', String(stSegmentCount), kase.transaction.controlNumber));

  envelope.push(seg('GE', '1', kase.functionalGroup.controlNumber));
  envelope.push(seg('IEA', '1', kase.interchange.controlNumber));

  const segments = envelope.slice(0, 2).concat(tx, envelope.slice(2));
  const text = segments.map((segment) => segment + SEGMENT_TERM).join('\n') + '\n';
  return { text, segmentCount: segments.length, stSegmentCount };
}

// ---------------------------------------------------------------------------
// Parsing the file back (the self-check reads the agent's own output)
// ---------------------------------------------------------------------------

const HL_LOOP_NAMES = {
  '20:': '1000A',
  '20:1': '1000B',
  '22:2': '2000A',
  '23:3': '2000B',
};

const SUB_LOOP_NAMES = {
  '2000A': ['2000A', '2010AA'],
  '2000B': ['2000B', '2010BA', '2010BB'],
};

function parse837p(text) {
  const raw = String(text === undefined || text === null ? '' : text).replace(/^﻿/, '');
  const segments = [];
  for (const part of raw.split(SEGMENT_TERM)) {
    const trimmedPart = part.replace(/^[\r\n]+/, '').replace(/[\r\n]+$/, '').trim();
    if (!trimmedPart) continue;
    segments.push(trimmedPart.split(ELEMENT_SEP));
  }

  const result = {
    segments,
    segmentCount: segments.length,
    isa: null,
    gs: null,
    st: null,
    se: null,
    ge: null,
    iea: null,
    loops: [],
    nm1Count: 0,
    lxCount: 0,
    clm: null,
    hiCodes: [],
    sv1: [],
    dtp472: [],
    repetitions: 1,
  };

  let currentLoop = null;
  let nm1InLoop = 0;
  let stIndex = -1;
  let seIndex = -1;

  for (let index = 0; index < segments.length; index += 1) {
    const elements = segments[index];
    const tag = elements[0];
    switch (tag) {
      case 'ISA':
        result.isa = {
          senderQualifier: elements[5] || null,
          senderId: elements[6] || null,
          receiverQualifier: elements[7] || null,
          receiverId: elements[8] || null,
          date: elements[9] || null,
          time: elements[10] || null,
          repetitionSeparator: elements[11] || null,
          version: elements[12] || null,
          controlNumber: elements[13] || null,
          usageIndicator: elements[15] || null,
        };
        if (result.isa.repetitionSeparator) result.repetitions = result.isa.repetitionSeparator;
        break;
      case 'GS':
        result.gs = {
          functionalIdCode: elements[1] || null,
          senderId: elements[2] || null,
          receiverId: elements[3] || null,
          date: elements[4] || null,
          time: elements[5] || null,
          controlNumber: elements[6] || null,
          version: elements[8] || null,
        };
        break;
      case 'ST':
        stIndex = index;
        result.st = {
          transactionSetId: elements[1] || null,
          controlNumber: elements[2] || null,
          version: elements[3] || null,
        };
        break;
      case 'SE':
        seIndex = index;
        result.se = {
          segmentCount: Number(elements[1]),
          controlNumber: elements[2] || null,
        };
        break;
      case 'GE':
        result.ge = {
          transactionCount: Number(elements[1]),
          controlNumber: elements[2] || null,
        };
        break;
      case 'IEA':
        result.iea = {
          groupCount: Number(elements[1]),
          controlNumber: elements[2] || null,
        };
        break;
      case 'HL': {
        const parent = elements[2] || '';
        const level = elements[3] || '';
        const key = `${level}:${parent}`;
        const name = HL_LOOP_NAMES[key] || (level === '22' ? '2000A' : level === '23' ? '2000B' : null);
        currentLoop = name;
        nm1InLoop = 0;
        if (name) result.loops.push(name);
        break;
      }
      case 'NM1': {
        result.nm1Count += 1;
        const names = SUB_LOOP_NAMES[currentLoop] || [];
        const subName = names[nm1InLoop] || null;
        if (subName && subName !== currentLoop) result.loops.push(subName);
        nm1InLoop += 1;
        break;
      }
      case 'LX':
        result.lxCount += 1;
        break;
      case 'CLM': {
        const total = normaliseAmount(elements[2]);
        result.clm = {
          id: elements[1] || null,
          totalCharge: total === null ? null : total,
          placeOfService: elements[4] || null,
        };
        break;
      }
      case 'HI': {
        for (const element of elements.slice(1)) {
          if (!element) continue;
          const parts = element.split(COMPONENT_SEP);
          const code = parts.length > 1 ? parts[1] : null;
          if (code) result.hiCodes.push(code);
        }
        break;
      }
      case 'SV1': {
        const procedure = (elements[1] || '').split(COMPONENT_SEP);
        const modifierElement = elements[2] || '';
        const modifiers = modifierElement
          ? modifierElement.split(result.repetitions).map((m) => m.trim()).filter(Boolean)
          : [];
        const charge = normaliseAmount(elements[3]);
        const units = normaliseUnits(elements[4]);
        result.sv1.push({
          procedureCode: procedure.length > 1 ? procedure[1] : null,
          modifiers,
          charge: charge === null ? null : charge,
          units: units === null ? null : units,
        });
        break;
      }
      case 'DTP': {
        if (elements[1] === '472') result.dtp472.push(elements[3] || null);
        break;
      }
      default:
        break;
    }
  }

  result.transactionSegmentCount = (stIndex >= 0 && seIndex >= stIndex) ? (seIndex - stIndex + 1) : 0;

  return result;
}

// ---------------------------------------------------------------------------
// The self-check
// ---------------------------------------------------------------------------

function selfCheck(kase, built, parsed) {
  const checks = [];
  const add = (name, pass) => checks.push({ name, pass });

  // The transaction segment count written into SE01 must match the segments
  // actually written between ST and SE inclusive.
  const stToSeCount = parsed.transactionSegmentCount;
  add('segment_count_matches_se01', Boolean(parsed.se) && parsed.se.segmentCount === stToSeCount && parsed.se.segmentCount === built.stSegmentCount);
  add('st_se_control_number_match', Boolean(parsed.st && parsed.se) && parsed.st.controlNumber === parsed.se.controlNumber);
  add('gs_ge_control_number_match', Boolean(parsed.gs && parsed.ge) && parsed.gs.controlNumber === parsed.ge.controlNumber);
  add('isa_iea_control_number_match', Boolean(parsed.isa && parsed.iea) && parsed.isa.controlNumber === parsed.iea.controlNumber);

  const segmentCounts = {};
  for (const elements of parsed.segments) {
    segmentCounts[elements[0]] = (segmentCounts[elements[0]] || 0) + 1;
  }
  add('required_segments_present', REQUIRED_SEGMENTS.every((tag) => (segmentCounts[tag] || 0) > 0));
  add('required_loops_present', REQUIRED_LOOPS.every((name) => parsed.loops.includes(name)));

  // The sum of the SV1 line charges must equal CLM02.
  const lineChargeSum = parsed.sv1.reduce((acc, line) => acc + (line.charge === null ? 0 : line.charge), 0);
  add('sv1_charge_sum_equals_clm02', Boolean(parsed.clm) && parsed.clm.totalCharge !== null && lineChargeSum === parsed.clm.totalCharge);

  // The claim must round-trip to the same line count and the same codes.
  const inputCodes = kase.lines.map((line) => line.procedureCode);
  const parsedCodes = parsed.sv1.map((line) => line.procedureCode);
  const codesMatch = inputCodes.length === parsedCodes.length && inputCodes.every((code, index) => code === parsedCodes[index]);
  add('claim_round_trip_line_count_and_codes', codesMatch && parsed.sv1.length === kase.lines.length);

  return {
    checks,
    pass: checks.every((check) => check.pass),
    failed: checks.filter((check) => !check.pass).map((check) => check.name),
    lineChargeSum,
  };
}

// ---------------------------------------------------------------------------
// The stage agent
// ---------------------------------------------------------------------------

function run(input, opts) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const now = typeof safeOpts.now === 'string' ? safeOpts.now : null;
  const stageInput = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const inputSha256 = sha256Hex(canonicalJson(input === undefined ? null : input));

  const read = readCase(stageInput);
  let built = null;
  let parsed = null;
  let check = null;
  let escalation = null;
  let decision = 'file_built';

  if (!read.ok) {
    decision = 'build_blocked';
    escalation = { to_agent: ESCALATION_AGENT, reason: REASON_MISSING_INPUT };
  } else {
    built = build837p(read.kase);
    parsed = parse837p(built.text);
    check = selfCheck(read.kase, built, parsed);
    if (!check.pass) {
      decision = 'build_blocked';
      const reason = check.failed.includes('sv1_charge_sum_equals_clm02')
        ? REASON_CHARGE_MISMATCH
        : REASON_SELF_CHECK;
      escalation = { to_agent: ESCALATION_AGENT, reason };
    }
  }

  const performed = Boolean(built && check && check.pass);
  const kase = read.ok ? read.kase : null;

  const receipt = {
    stage: STAGE_ID,
    agent: AGENT_PATH,
    input_sha256: inputSha256,
    decision,
    detail: {
      missing_fields: read.missing,
      service_line_count: kase ? kase.lines.length : 0,
      diagnosis_count: kase ? kase.diagnoses.length : 0,
      segment_count: built ? built.segmentCount : 0,
      transaction_segment_count: built ? built.stSegmentCount : 0,
      procedure_codes: kase ? kase.lines.map((line) => line.procedureCode) : [],
      diagnosis_codes: kase ? kase.diagnoses.map((diagnosis) => diagnosis.code) : [],
      place_of_service: kase ? kase.claim.placeOfService : null,
      self_check_passed: performed,
      self_check_failed_checks: check ? check.failed : [],
      // The stage builds the file. Sending it is a separate action that needs
      // the clearing house or the payer portal, so no file is ever sent here.
      file_sent: false,
      send_action: 'submit_837p',
      // Only a file that passed the self-check is handed on, so only a checked
      // file carries a hash in the receipt.
      file_sha256: performed ? sha256Hex(built.text) : null,
    },
    action: ACTION,
    performed,
    verify: {
      check: VERIFY_CHECK,
      pass: performed,
    },
    // The file was built and checked, but it was not sent: sending needs the
    // clearing house or the payer portal, and this stage has neither.
    wall: SENDING_WALL,
    escalation,
  };

  const output = {
    evaluated_at: now,
    file: performed
      ? {
        x12_837p_text: built.text,
        sha256: sha256Hex(built.text),
        segment_count: built.segmentCount,
        transaction_set_id: '837',
      }
      : null,
    self_check: check
      ? {
        check: VERIFY_CHECK,
        pass: check.pass,
        checks: check.checks,
      }
      : null,
    missing_fields: read.missing,
    // Sending is a separate action and needs an outside feed.
    submission: {
      action: 'submit_837p',
      performed: false,
      wall: SENDING_WALL,
    },
  };

  return { receipt, output };
}

module.exports = {
  id: STAGE_ID,
  run,
  build837p,
  parse837p,
  selfCheck,
  readCase,
  canonicalJson,
};
