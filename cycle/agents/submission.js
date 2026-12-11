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
//     transaction:   { controlNumber, version? },
//     billingProvider: { name, npi, address?, contact? },
//     subscriber:      { memberId, lastName, firstName?, dateOfBirth?, address? },
//     patient?:        { lastName, firstName?, dateOfBirth?, address? },
//     payer:           { name, id },
//     claim:           { id, totalCharge, placeOfService, date? },
//     diagnoses:       [ { code } ],
//     serviceLines:    [ { procedureCode, modifiers, charge, units, serviceDate } ]
//   }
//
// The agent builds the 837P interchange text: ISA, GS, ST, BHT, loop 1000A
// (submitter) and 1000B (billing provider), loop 2000A (patient) with 2010AA
// (subscriber), loop 2000B (payer) with 2010BA (subscriber), 2010BB (patient)
// and 2010BC (payer), loop 2300 (CLM, DTP and HI) and loop 2400 (LX, SV1 and
// DTP 472), then SE, GE and IEA.
//
// It then checks its own effect by parsing the file back and confirming:
//   * the segment count in SE01 matches the segments actually written,
//   * the control number in ST matches the control number in SE,
//   * the control number in GS matches the control number in GE,
//   * the control number in ISA matches the control number in IEA,
//   * every required segment and every required loop is present,
//   * the sum of the SV1 line charges equals CLM02,
//   * the claim round-trips to the same line count and the same procedure codes,
//   * the diagnosis codes round-trip.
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
const REASON_INVALID_INPUT = 'invalid_required_input';
const REASON_CHARGE_MISMATCH = 'charge_total_mismatch';
const REASON_SELF_CHECK = 'self_check_failed';

// X12 delimiters. The repetition separator is declared in ISA12, the component
// separator in ISA16.
const ELEMENT_SEP = '*';
const REPETITION_SEP = '^';
const COMPONENT_SEP = ':';
const SEGMENT_TERM = '~';

const DEFAULT_VERSION = '005010X222A1';
const DEFAULT_USAGE_INDICATOR = 'T';
const DEFAULT_TIME = '1200';
const DEFAULT_ID_QUALIFIER = 'ZZ';
const DEFAULT_FREQUENCY = '1';

// Segments that must be present in the built file.
const REQUIRED_SEGMENTS = Object.freeze([
  'ISA', 'GS', 'ST', 'BHT', 'HL', 'NM1', 'SBR', 'CLM', 'HI', 'LX', 'SV1', 'DTP', 'SE', 'GE', 'IEA',
]);

// Loops that must be present in the built file.
const REQUIRED_LOOPS = Object.freeze([
  '1000A', '1000B', '2000A', '2010AA', '2000B', '2010BA', '2010BB', '2010BC',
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

/**
 * A date from the input, normalised to CCYYMMDD. Accepts YYYY-MM-DD and
 * CCYYMMDD. The clock is never consulted.
 */
function normaliseDate(raw) {
  const text = trimmed(raw);
  if (!text) return null;
  let m = text.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) {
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

function readContact(raw) {
  if (!isPlainObject(raw)) return null;
  const name = trimmed(pick(raw, ['name', 'contactName']));
  const phone = trimmed(pick(raw, ['phone', 'phoneNumber']));
  const email = trimmed(pick(raw, ['email']));
  if (!name && !phone && !email) return null;
  return { name, phone, email };
}

/**
 * Reads and validates the case. Returns { ok, kase, missing, invalid } where
 * missing lists the field paths that were required but not supplied and invalid
 * lists the field paths that were supplied but unusable.
 */
function readCase(stageInput) {
  const missing = [];
  const invalid = [];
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
  if (interchangeDate === null) {
    if (pick(interchange, ['date', 'interchangeDate']) === undefined) missing.push('interchange.date');
    else invalid.push('interchange.date');
  }
  const interchangeTime = trimmed(pick(interchange, ['time', 'interchangeTime'])) || DEFAULT_TIME;
  if (!/^\d{4}$/.test(interchangeTime)) invalid.push('interchange.time');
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
  const subscriberBirth = normaliseDate(pick(subscriberRaw, ['dateOfBirth', 'date_of_birth', 'birthDate']));

  const patientLast = trimmed(pick(patientRaw, ['lastName', 'last_name', 'familyName'])) || subscriberLast;
  const patientFirst = trimmed(pick(patientRaw, ['firstName', 'first_name', 'givenName'])) || subscriberFirst;
  const patientBirth = normaliseDate(pick(patientRaw, ['dateOfBirth', 'date_of_birth', 'birthDate']));

  const payerName = trimmed(pick(payerRaw, ['name', 'payerName']));
  require(payerName, 'payer.name');
  const payerId = trimmed(pick(payerRaw, ['id', 'payerId', 'payer_id']));
  require(payerId, 'payer.id');

  const claimId = trimmed(pick(claimRaw, ['id', 'claimId', 'claim_id']));
  require(claimId, 'claim.id');
  const totalChargeRaw = pick(claimRaw, ['totalCharge', 'total_charge', 'totalAmount']);
  const totalCharge = normaliseAmount(totalChargeRaw);
  if (totalCharge === null) {
    if (totalChargeRaw === undefined) missing.push('claim.totalCharge');
    else invalid.push('claim.totalCharge');
  }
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
    const chargeRaw = pick(entry, ['charge', 'lineCharge', 'line_charge', 'amount']);
    const charge = normaliseAmount(chargeRaw);
    const units = normaliseUnits(pick(entry, ['units', 'unitCount', 'unit_count']));
    const serviceDateRaw = pick(entry, ['serviceDate', 'service_date', 'dateOfService', 'dos']);
    const serviceDate = normaliseDate(serviceDateRaw);
    if (!procedureCode) missing.push('serviceLines.procedureCode');
    if (charge === null) {
      if (chargeRaw === undefined) missing.push('serviceLines.charge');
      else invalid.push('serviceLines.charge');
    }
    if (units === null) missing.push('serviceLines.units');
    if (serviceDate === null) {
      if (serviceDateRaw === undefined) missing.push('serviceLines.serviceDate');
      else invalid.push('serviceLines.serviceDate');
    }
    if (!procedureCode || charge === null || units === null || !serviceDate) continue;
    lines.push({
      procedureCode,
      modifiers: normaliseModifiers(pick(entry, ['modifiers', 'modifier'])),
      charge,
      units,
      serviceDate,
    });
  }
  if (lines.length === 0) missing.push('serviceLines');

  if (missing.length > 0 || invalid.length > 0) {
    return {
      ok: false,
      missing: Array.from(new Set(missing)).sort(),
      invalid: Array.from(new Set(invalid)).sort(),
      kase: null,
    };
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
      contact: readContact(pick(providerRaw, ['contact'])),
    },
    subscriber: {
      memberId: subscriberMemberId,
      lastName: subscriberLast,
      firstName: subscriberFirst,
      dateOfBirth: subscriberBirth,
      address: readAddress(pick(subscriberRaw, ['address'])),
    },
    patient: {
      lastName: patientLast,
      firstName: patientFirst,
      dateOfBirth: patientBirth,
      address: readAddress(pick(patientRaw, ['address'])),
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
      frequency: trimmed(pick(claimRaw, ['frequency', 'frequencyType'])) || DEFAULT_FREQUENCY,
    },
    diagnoses,
    lines,
  };

  // The claim date falls back to the earliest service date, then to the
  // interchange date. It always comes from the input, never from the clock.
  const serviceDates = kase.lines.map((line) => line.serviceDate).sort();
  kase.claim.date = claimDate || serviceDates[0] || kase.interchange.date;

  return { ok: true, missing: [], invalid: [], kase };
}

// ---------------------------------------------------------------------------
// Building the 837P file
// ---------------------------------------------------------------------------

function seg(...elements) {
  return [elements[0]]
    .concat(elements.slice(1).map((e) => (e === undefined || e === null ? '' : String(e))))
    .join(ELEMENT_SEP);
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
 * Builds the 837P interchange text. Returns the text and the segment counts, so
 * the self-check can count the transaction set the way the envelope does.
 */
function build837p(kase) {
  const segments = [];

  // Envelope.
  segments.push(seg(
    'ISA', '00', '          ', '00', '          ',
    kase.sender.qualifier, kase.sender.id,
    kase.receiver.qualifier, kase.receiver.id,
    kase.interchange.date.slice(2), kase.interchange.time,
    REPETITION_SEP, '00501', kase.interchange.controlNumber,
    '0', kase.interchange.usageIndicator, COMPONENT_SEP,
  ));
  segments.push(seg(
    'GS', 'HC', kase.sender.id, kase.receiver.id,
    kase.interchange.date, kase.interchange.time,
    kase.functionalGroup.controlNumber, 'X', kase.functionalGroup.version,
  ));
  segments.push(seg('ST', '837', kase.transaction.controlNumber, kase.transaction.version));
  segments.push(seg(
    'BHT', '0019', '00', kase.claim.id,
    kase.claim.date, kase.interchange.time, 'CH',
  ));

  // Loop 1000A: submitter name.
  segments.push(seg('HL', '1', '', '20', '1'));
  segments.push(seg('NM1', '41', '2', kase.provider.name, '', '', '', '', 'XX', kase.provider.id));
  const contact = contactSegment(kase);
  if (contact) segments.push(contact);

  // Loop 1000B: billing provider name.
  segments.push(seg('HL', '2', '1', '20', '0'));
  segments.push(seg('NM1', '41', '2', kase.provider.name, '', '', '', '', 'XX', kase.provider.id));
  segments.push(...addressSegments(kase.provider.address));

  // Loop 2000A: patient name, with 2010AA subscriber name.
  segments.push(seg('HL', '3', '2', '22', '1'));
  segments.push(seg('NM1', 'IL', '1', kase.patient.lastName, kase.patient.firstName));
  segments.push(...addressSegments(kase.patient.address));
  if (kase.patient.dateOfBirth) segments.push(seg('DMG', 'D8', kase.patient.dateOfBirth));
  segments.push(seg('NM1', '70', '2', kase.subscriber.lastName, kase.subscriber.firstName));
  segments.push(...addressSegments(kase.subscriber.address));
  if (kase.subscriber.dateOfBirth) segments.push(seg('DMG', 'D8', kase.subscriber.dateOfBirth));

  // Loop 2000B: payer, with 2010BA subscriber name, 2010BB patient name and
  // 2010BC payer name.
  segments.push(seg('HL', '4', '3', '23', '0'));
  segments.push(seg('SBR', 'P', '18', '', '', '', 'CI'));
  segments.push(seg('NM1', 'IL', '2', kase.subscriber.lastName, kase.subscriber.firstName));
  if (kase.subscriber.dateOfBirth) segments.push(seg('DMG', 'D8', kase.subscriber.dateOfBirth));
  segments.push(seg('NM1', 'IL', '1', kase.patient.lastName, kase.patient.firstName));
  segments.push(seg('NM1', 'PR', '2', kase.payer.name, '', '', '', '', 'PI', kase.payer.id));

  // Loop 2300: claim header and diagnoses.
  segments.push(seg(
    'CLM', kase.claim.id, formatAmount(kase.claim.totalCharge), kase.claim.frequency, '',
    kase.claim.placeOfService, 'Y', 'Y', 'Y',
  ));
  segments.push(seg('DTP', '434', 'D8', kase.claim.date));
  const hiElements = ['HI'];
  kase.diagnoses.forEach((diagnosis, index) => {
    hiElements.push(`${index === 0 ? 'ABK' : 'ABF'}${COMPONENT_SEP}${diagnosis.code}`);
  });
  segments.push(hiElements.join(ELEMENT_SEP));

  // Loop 2400: service lines.
  kase.lines.forEach((line, index) => {
    const composite = ['HC', line.procedureCode].concat(line.modifiers).join(COMPONENT_SEP);
    segments.push(seg('LX', String(index + 1)));
    segments.push(seg(
      'SV1', composite,
      formatAmount(line.charge), String(line.units), 'UN',
    ));
    segments.push(seg('DTP', '472', 'D8', line.serviceDate));
  });

  // Transaction, group and interchange trailers.
  const stIndex = segments.findIndex((segment) => segment.startsWith('ST' + ELEMENT_SEP));
  const transactionSegmentCount = segments.length - stIndex + 1;
  segments.push(seg('SE', String(transactionSegmentCount), kase.transaction.controlNumber));
  segments.push(seg('GE', '1', kase.functionalGroup.controlNumber));
  segments.push(seg('IEA', '1', kase.interchange.controlNumber));

  const text = segments.map((segment) => segment + SEGMENT_TERM).join('\n') + '\n';
  return { text, segmentCount: segments.length, transactionSegmentCount };
}

function contactSegment(kase) {
  const contact = kase.provider && kase.provider.contact;
  if (!contact) return null;
  return seg('PER', 'IC', contact.name, contact.phone, contact.email);
}

// ---------------------------------------------------------------------------
// Parsing the file back (the self-check reads the agent's own output)
// ---------------------------------------------------------------------------

// The HL level code (HL03) says which loop the hierarchy level opens. Level code
// 20 with no parent is the submitter loop, 1000A; with a parent it is the
// billing provider loop, 1000B.
function loopNameForHl(elements) {
  const level = elements[3] || '';
  const parent = elements[2] || '';
  if (level === '20') return parent === '' ? '1000A' : '1000B';
  if (level === '22') return '2000A';
  if (level === '23') return '2000B';
  return null;
}

// The NM1 segments inside a hierarchy level, in document order, name the sub
// loops: the patient name and the subscriber name in 2000A, then the subscriber
// name, the patient name and the payer name in 2000B.
const SUB_LOOP_NAMES = {
  '2000A': ['2000A', '2010AA'],
  '2000B': ['2010BA', '2010BB', '2010BC'],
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
    transactionSegmentCount: null,
  };

  let currentLoop = null;
  let nm1InLoop = 0;
  let stIndex = -1;
  let seIndex = -1;

  segments.forEach((elements, index) => {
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
        const name = loopNameForHl(elements);
        currentLoop = name;
        nm1InLoop = 0;
        if (name) result.loops.push(name);
        break;
      }
      case 'NM1': {
        result.nm1Count += 1;
        const labels = SUB_LOOP_NAMES[currentLoop] || [];
        const label = labels[nm1InLoop] || null;
        if (label && label !== currentLoop && !result.loops.includes(label)) result.loops.push(label);
        nm1InLoop += 1;
        break;
      }
      case 'LX':
        result.lxCount += 1;
        break;
      case 'CLM': {
        result.clm = {
          totalCharge: normaliseAmount(elements[2]),
          placeOfService: elements[5] || null,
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
        const composite = (elements[1] || '').split(COMPONENT_SEP);
        result.sv1.push({
          procedureCode: composite.length > 1 ? composite[1] : null,
          modifiers: composite.slice(2),
          charge: normaliseAmount(elements[2]),
          units: normaliseUnits(elements[3]),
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
  });

  result.transactionSegmentCount = stIndex >= 0 && seIndex >= 0 ? seIndex - stIndex + 1 : null;
  return result;
}

// ---------------------------------------------------------------------------
// The self-check
// ---------------------------------------------------------------------------

function selfCheck(kase, built, parsed) {
  const checks = [];
  const add = (name, pass) => checks.push({ name, pass });

  // The segment count written into SE01 must match the segments actually
  // written between ST and SE inclusive.
  add(
    'segment_count_matches_se01',
    Boolean(parsed.se) &&
    parsed.transactionSegmentCount !== null &&
    parsed.se.segmentCount === parsed.transactionSegmentCount &&
    parsed.se.segmentCount === built.transactionSegmentCount,
  );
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
  add(
    'sv1_charge_sum_equals_clm02',
    Boolean(parsed.clm) && parsed.clm.totalCharge !== null && lineChargeSum === parsed.clm.totalCharge,
  );

  // The claim must round-trip to the same line count and the same codes.
  const inputCodes = kase.lines.map((line) => line.procedureCode);
  const parsedCodes = parsed.sv1.map((line) => line.procedureCode);
  const codesMatch = inputCodes.length === parsedCodes.length
    && inputCodes.every((code, index) => code === parsedCodes[index]);
  add('claim_round_trip_line_count_and_codes', codesMatch && parsed.sv1.length === kase.lines.length);

  // The diagnosis codes must round-trip too.
  const inputDiagnoses = kase.diagnoses.map((diagnosis) => diagnosis.code);
  const parsedDiagnoses = parsed.hiCodes.slice();
  const diagnosesMatch = inputDiagnoses.length === parsedDiagnoses.length
    && inputDiagnoses.every((code, index) => code === parsedDiagnoses[index]);
  add('diagnosis_codes_round_trip', diagnosesMatch);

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
    escalation = {
      to_agent: ESCALATION_AGENT,
      reason: read.invalid.length > 0 ? REASON_INVALID_INPUT : REASON_MISSING_INPUT,
    };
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
      invalid_fields: read.invalid,
      service_line_count: kase ? kase.lines.length : 0,
      diagnosis_count: kase ? kase.diagnoses.length : 0,
      segment_count: built ? built.segmentCount : 0,
      transaction_segment_count: built ? built.transactionSegmentCount : 0,
      procedure_codes: kase ? kase.lines.map((line) => line.procedureCode) : [],
      diagnosis_codes: kase ? kase.diagnoses.map((diagnosis) => diagnosis.code) : [],
      place_of_service: kase ? kase.claim.placeOfService : null,
      self_check_passed: performed,
      self_check_failed_checks: check ? check.failed : [],
      file_sha256: performed ? sha256Hex(built.text) : null,
      // The file was built and checked, but it was not sent.
      file_sent: false,
      send_action: 'submit_837p',
    },
    action: ACTION,
    performed,
    verify: {
      check: VERIFY_CHECK,
      pass: performed,
    },
    // Sending needs the clearing house or the payer portal, and this stage has
    // neither.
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
    invalid_fields: read.invalid,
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
};
