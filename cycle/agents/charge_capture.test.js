'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const { run, id } = require('./charge_capture.js');

const NOW = '2026-12-11T00:00:00.000Z';
const FORBIDDEN = /human|reviewer|biller|approval/i;

// ---------------------------------------------------------------------------
// Synthetic charge master: ten rows, all fake codes and descriptions.
// ---------------------------------------------------------------------------

const CHARGE_MASTER = [
  { code: 'A6209-00033-30', description: 'Wheelchair seat cushion', uom: 'each', unit_price: 145.5 },
  { code: 'A4649-0005', description: 'Administration set, IV', uom: 'each', unit_price: 3.2 },
  { code: 'E0110', description: 'Hospital bed, semi-electric', uom: 'each', unit_price: 980 },
  { code: 'E0601', description: 'Continuous positive airway pressure device', uom: 'each', unit_price: 1120 },
  { code: '99213', description: 'Office visit, established patient, low complexity', uom: 'service', unit_price: 121 },
  { code: '99214', description: 'Office visit, established patient, moderate complexity', uom: 'service', unit_price: 178 },
  { code: '80053', description: 'Comprehensive metabolic panel', uom: 'test', unit_price: 41.5 },
  { code: '85025', description: 'Complete blood count with differential', uom: 'test', unit_price: 34 },
  { code: 'J1885', description: 'Injection, ketorolac, 15 mg', uom: 'dose', unit_price: 7.8 },
  { code: 'S1010', description: 'Therapeutic breathing treatment', uom: 'service', unit_price: 62 },
];

const MASTER_CODES = CHARGE_MASTER.map((r) => r.code);

const BULK_TEXT = [
  'A6209-00033-30 | Wheelchair seat cushion | 2 | 2025-12-01',
  'A4649-0005 | Administration set, IV | 4 | 2025-12-01',
  '99213 | Office visit, established patient, low complexity | 1 | 2025-12-02',
  'J1885 | Injection, ketorolac, 15 mg | 3 | 2025-12-02',
].join('\n');

function input(overrides) {
  return Object.assign({ bulkText: BULK_TEXT, chargeMaster: CHARGE_MASTER }, overrides || {});
}

// ---------------------------------------------------------------------------
// Module shape
// ---------------------------------------------------------------------------

test('module exports the stage id', () => {
  assert.equal(id, 'charge_capture');
});

// ---------------------------------------------------------------------------
// The pass path
// ---------------------------------------------------------------------------

test('pass path: every charge matches the master and is captured', () => {
  const { receipt, output } = run(input(), { now: NOW });

  assert.deepEqual(Object.keys(receipt).sort(), [
    'action', 'agent', 'decision', 'detail', 'escalation', 'input_sha256', 'performed',
    'stage', 'verify', 'wall',
  ]);

  assert.equal(receipt.stage, 'charge_capture');
  assert.equal(receipt.agent, 'cycle/agents/charge_capture');
  assert.equal(receipt.decision, 'captured');
  assert.equal(receipt.action, 'captured_charges');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.wall, null);
  assert.equal(receipt.escalation, null);
  assert.equal(receipt.verify.check, 'captured_charges_matched_to_master');
  assert.equal(receipt.verify.pass, true);

  assert.equal(output.captured.length, 4);
  assert.deepEqual(output.unmatched, []);
  assert.deepEqual(output.unparsed, []);

  assert.deepEqual(output.captured[0], {
    code: 'A6209-00033-30',
    description: 'Wheelchair seat cushion',
    units: 2,
    date_of_service: '2025-12-01',
  });
  assert.deepEqual(
    output.captured.map((c) => c.code),
    ['A6209-00033-30', 'A4649-0005', '99213', 'J1885']
  );

  assert.equal(receipt.detail.charges_captured, 4);
  assert.equal(receipt.detail.unmatched_count, 0);
  assert.equal(receipt.detail.unparsed_count, 0);
  assert.equal(receipt.detail.escalated_count, 0);
  assert.equal(receipt.detail.captured_units_total, 10);
  assert.equal(receipt.detail.master_rows, 10);
  assert.deepEqual(receipt.detail.captured_codes, ['99213', 'A4649-0005', 'A6209-00033-30', 'J1885']);
});

test('the master is matched by exact code, case and punctuation included', () => {
  const { output } = run(input({
    bulkText: 'a6209-00033-30 | Wheelchair seat cushion | 1 | 2025-12-01',
  }), { now: NOW });

  assert.equal(output.captured.length, 0);
  assert.equal(output.unmatched.length, 1);
  assert.equal(output.unmatched[0].code, 'a6209-00033-30');
});

test('a date of service is normalised to YYYY-MM-DD', () => {
  const { output } = run(input({
    bulkText: [
      '99213 | Office visit, established patient, low complexity | 1 | 02/12/2025',
      '99214 | Office visit, established patient, moderate complexity | 1 | 2025/12/02',
    ].join('\n'),
  }), { now: NOW });

  assert.equal(output.captured.length, 2);
  assert.deepEqual(output.captured.map((c) => c.date_of_service), ['2025-12-02', '2025-12-02']);
});

test('a line that carries no charge fields is not parsed', () => {
  const { receipt, output } = run(input({
    bulkText: 'A4649-0005 | Administration set, IV | 4 | 2025-12-01\njust a note with no fields\n',
  }), { now: NOW });

  assert.equal(output.captured.length, 1);
  assert.equal(output.unparsed.length, 1);
  assert.equal(output.unparsed[0].reason, 'missing_fields');
  assert.equal(receipt.detail.unparsed_count, 1);
  assert.equal(receipt.escalation.to_agent, 'charge-research');
  assert.equal(receipt.escalation.reason, 'unmatched_or_unparsed');
});

// ---------------------------------------------------------------------------
// The escalation path
// ---------------------------------------------------------------------------

test('escalation path: an unmatched code goes to charge-research with the count', () => {
  const { receipt, output } = run(input({
    bulkText: [
      'A4649-0005 | Administration set, IV | 4 | 2025-12-01',
      'X9999-0001 | Not on the charge master | 1 | 2025-12-02',
    ].join('\n'),
  }), { now: NOW });

  assert.equal(receipt.decision, 'partial_capture');
  assert.equal(receipt.performed, true);
  assert.deepEqual(receipt.escalation, {
    to_agent: 'charge-research',
    reason: 'unmatched_or_unparsed',
  });

  assert.equal(output.captured.length, 1);
  assert.equal(output.unmatched.length, 1);
  assert.equal(output.unmatched[0].code, 'X9999-0001');
  assert.equal(receipt.detail.unmatched_count, 1);
  assert.equal(receipt.detail.unparsed_count, 0);
  assert.equal(receipt.detail.escalated_count, 1);
  assert.deepEqual(receipt.detail.unmatched_codes, ['X9999-0001']);
});

test('escalation path: unmatched and unparsed lines make one escalation', () => {
  const { receipt } = run(input({
    bulkText: [
      'A4649-0005 | Administration set, IV | 4 | 2025-12-01',
      'X9999-0001 | Not on the charge master | 1 | 2025-12-02',
      'garbage line without fields',
      'A4649-0005 | Missing units | not-a-number | 2025-12-02',
      'A4649-0005 | Missing date | 1 | 2025-02-30',
    ].join('\n'),
  }), { now: NOW });

  assert.equal(receipt.escalation.to_agent, 'charge-research');
  assert.equal(receipt.escalation.reason, 'unmatched_or_unparsed');
  assert.equal(receipt.detail.unmatched_count, 1);
  assert.equal(receipt.detail.unparsed_count, 3);
  assert.equal(receipt.detail.escalated_count, 4);
  assert.equal(receipt.detail.charges_captured, 1);
});

test('a bulk text with nothing captureable captures nothing and walls', () => {
  const { receipt, output } = run(input({ bulkText: '' }), { now: NOW });

  assert.equal(receipt.decision, 'no_capture');
  assert.equal(receipt.performed, false);
  assert.equal(receipt.verify.pass, false);
  assert.notEqual(receipt.wall, null);
  assert.equal(receipt.escalation, null);
  assert.deepEqual(output.captured, []);
});

// ---------------------------------------------------------------------------
// Determinism
// ---------------------------------------------------------------------------

test('determinism: two runs on the same input give identical JSON', () => {
  const payload = input({
    bulkText: [
      'A6209-00033-30 | Wheelchair seat cushion | 2 | 2025-12-01',
      'X9999-0001 | Not on the charge master | 1 | 2025-12-02',
    ].join('\n'),
  });

  const first = run(payload, { now: NOW });
  const second = run(payload, { now: NOW });

  assert.equal(JSON.stringify(first), JSON.stringify(second));
  assert.equal(first.receipt.input_sha256, second.receipt.input_sha256);
  assert.match(first.receipt.input_sha256, /^[0-9a-f]{64}$/);
});

test('the input hash changes when the input changes', () => {
  const a = run(input(), { now: NOW });
  const b = run(input({ bulkText: BULK_TEXT + '\n99214 | Office visit, moderate | 1 | 2025-12-03' }), { now: NOW });
  assert.notEqual(a.receipt.input_sha256, b.receipt.input_sha256);
});

// ---------------------------------------------------------------------------
// Forbidden words
// ---------------------------------------------------------------------------

test('the serialised receipt carries no forbidden word', () => {
  const { receipt } = run(input({
    bulkText: [
      'A4649-0005 | Administration set, IV | 4 | 2025-12-01',
      'X9999-0001 | Not on the charge master | 1 | 2025-12-02',
      'garbage line without fields',
    ].join('\n'),
  }), { now: NOW });

  const serialised = JSON.stringify(receipt);
  assert.equal(FORBIDDEN.test(serialised), false);
});

test('the serialised receipt carries no identifier beyond codes and counts', () => {
  const { receipt } = run(input(), { now: NOW });
  const serialised = JSON.stringify(receipt);
  for (const master of CHARGE_MASTER) {
    assert.equal(serialised.includes(master.description), false);
  }
});
