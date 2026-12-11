'use strict';

// cycle/agents/authorisation.test.js
// Tests for the "authorisation" stage agent: an X12 278 health care services
// review response reader.
//
// Coverage required by cycle/AGENT_JOB.md and the task:
//   - the all certified pass path
//   - a partial path
//   - a not certified path
//   - a pended path
//   - an AAA rejection path
//   - the no response wall path
//   - determinism (two runs give identical JSON)
//   - the forbidden word check on the serialised receipt
//   - no identifier or certification number from the fixture appears in the receipt
//
// All data is synthetic. No network, no database, no clock, no randomness.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const agent = require('./authorisation.js');

const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'authorisation');
const FIXED_NOW = '2026-12-11T08:00:00.000Z';

const FORBIDDEN_RE = /human|reviewer|biller|approval/i;

const EXPECTED_RECEIPT_KEYS = [
  'action',
  'agent',
  'decision',
  'detail',
  'escalation',
  'input_sha256',
  'performed',
  'stage',
  'verify',
  'wall',
];

const EXPECTED_DETAIL_KEYS = [
  'aaa_count',
  'aaa_rejection_count',
  'aaa_reason_codes',
  'action_codes',
  'certification_number_count',
  'certification_numbers_sha256',
  'hcr_count',
  'matched_service_count',
  'outcome_counts',
  'parsed',
  'requested_service_count',
  'response_supplied',
  'service_line_count',
  'unmatched_service_count',
];

const DECISIONS = [
  'all_certified',
  'partially_certified',
  'not_certified',
  'pended',
  'rejected',
  'no_response_supplied',
];

// Identifiers that appear in the synthetic fixtures and must never reach a receipt.
const FIXTURE_IDENTIFIERS = [
  'SYNMEM00901',
  'SYNPAT00901',
  'SYNPYR001',
  'SYNCERT0001',
  'SYNCERT0002',
  'SYNCERT0006',
  'SYN278ACT001',
  'SYN278ACT002',
  'SYN278ACT003',
  'SYN278ACT004',
  'SYN278ACT005',
  'SYN278ACT006',
  'SYN278ACT007',
  'SYNTHETIC HEALTH PLAN',
  'SYNTHETIC CARDIOLOGY CLINIC',
  'Synthetic-Case',
  'Synthetic-Patient',
  '1234567893',
];

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

function runStage(input) {
  return agent.run(input, { now: FIXED_NOW });
}

function assertReceiptContract(receipt) {
  assert.deepEqual(Object.keys(receipt).sort(), EXPECTED_RECEIPT_KEYS.slice().sort());
  assert.deepEqual(Object.keys(receipt.detail).sort(), EXPECTED_DETAIL_KEYS.slice().sort());
  assert.equal(receipt.stage, 'authorisation');
  assert.equal(receipt.agent, 'cycle/agents/authorisation');
  assert.equal(receipt.action, 'read_278_response');
  assert.match(receipt.input_sha256, /^[0-9a-f]{64}$/);
  assert.ok(DECISIONS.includes(receipt.decision), 'decision must be one of the six named decisions');
  assert.equal(typeof receipt.performed, 'boolean');
  assert.deepEqual(Object.keys(receipt.verify).sort(), ['check', 'pass']);
  assert.equal(receipt.verify.check, 'all_requested_services_matched_once');
  assert.equal(typeof receipt.verify.pass, 'boolean');
  assert.ok(receipt.wall === null || typeof receipt.wall === 'string');
  if (receipt.escalation !== null) {
    assert.deepEqual(Object.keys(receipt.escalation).sort(), ['reason', 'to_agent']);
    assert.equal(typeof receipt.escalation.to_agent, 'string');
    assert.equal(typeof receipt.escalation.reason, 'string');
  }
  assert.equal(typeof receipt.detail.outcome_counts, 'object');
  assert.ok(Array.isArray(receipt.detail.action_codes));
  assert.ok(Array.isArray(receipt.detail.aaa_reason_codes));
}

function assertNoForbiddenWords(receipt) {
  const serialised = JSON.stringify(receipt);
  const match = FORBIDDEN_RE.exec(serialised);
  assert.equal(
    match,
    null,
    'forbidden word in serialised receipt: ' + (match ? match[0] : '')
  );
}

test('the module exports the contract shape', () => {
  assert.equal(agent.id, 'authorisation');
  assert.equal(typeof agent.run, 'function');
});

test('every synthetic fixture is present', () => {
  const files = [
    'synthetic-all-certified.278',
    'synthetic-partially-certified.278',
    'synthetic-not-certified.278',
    'synthetic-pended.278',
    'synthetic-aaa-rejection.278',
    'synthetic-modified.278',
    'synthetic-contact-payer.278',
  ];
  for (const file of files) {
    const full = path.join(FIXTURES_DIR, file);
    assert.ok(fs.existsSync(full), 'missing fixture: ' + file);
    assert.ok(fs.readFileSync(full, 'utf8').trim().length > 0, 'empty fixture: ' + file);
  }
});

test('all certified: every requested service is certified in total', () => {
  const input = {
    responseText: readFixture('synthetic-all-certified.278'),
    requestedServices: [
      { procedureCode: '99213', units: 2 },
      { procedureCode: '93000', units: 1 },
    ],
  };
  const { receipt, output } = runStage(input);

  assertReceiptContract(receipt);
  assertNoForbiddenWords(receipt);

  assert.equal(receipt.decision, 'all_certified');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.wall, null);
  assert.equal(receipt.escalation, null);
  assert.equal(receipt.verify.pass, true);
  assert.equal(receipt.detail.matched_service_count, 2);
  assert.equal(receipt.detail.unmatched_service_count, 0);
  assert.equal(receipt.detail.outcome_counts.certified_in_total, 2);
  assert.equal(receipt.detail.outcome_counts.certified_partial, 0);
  assert.deepEqual(receipt.detail.action_codes, ['A1']);
  assert.equal(receipt.detail.aaa_rejection_count, 0);
  assert.equal(receipt.detail.certification_number_count, 2);
  assert.match(receipt.detail.certification_numbers_sha256, /^[0-9a-f]{64}$/);

  assert.equal(output.decision, 'all_certified');
  assert.equal(output.evaluated_at, FIXED_NOW);
  assert.equal(output.service_lines.length, 2);
  assert.equal(output.requested_services.length, 2);
  assert.ok(output.requested_services.every((s) => s.matched === true));
  assert.ok(output.service_lines.every((l) => l.certification_number_present === true));
  assert.ok(output.service_lines.every((l) => l.outcome === 'certified_in_total'));
});

test('partial: one service certified in total, one certified in part', () => {
  const input = {
    responseText: readFixture('synthetic-partially-certified.278'),
    requestedServices: [
      { procedureCode: '99213', units: 2 },
      { procedureCode: '93000', units: 2 },
    ],
  };
  const { receipt, output } = runStage(input);

  assertReceiptContract(receipt);
  assertNoForbiddenWords(receipt);

  assert.equal(receipt.decision, 'partially_certified');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.verify.pass, true);
  assert.equal(receipt.detail.outcome_counts.certified_in_total, 1);
  assert.equal(receipt.detail.outcome_counts.certified_partial, 1);
  assert.deepEqual(receipt.detail.action_codes, ['A1', 'A2']);
  assert.deepEqual(receipt.escalation, { to_agent: 'resolution', reason: 'certified_partial' });

  const partial = output.requested_services.find((s) => s.procedure_code === '93000');
  assert.equal(partial.outcome, 'certified_partial');
  assert.equal(partial.requested_units, 2);
  assert.equal(partial.certified_units, 1);
});

test('not certified: A3 escalates to resolution', () => {
  const input = {
    responseText: readFixture('synthetic-not-certified.278'),
    requestedServices: [{ procedureCode: '93000', units: 1 }],
  };
  const { receipt } = runStage(input);

  assertReceiptContract(receipt);
  assertNoForbiddenWords(receipt);

  assert.equal(receipt.decision, 'not_certified');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.verify.pass, true);
  assert.equal(receipt.detail.outcome_counts.not_certified, 1);
  assert.deepEqual(receipt.detail.action_codes, ['A3']);
  assert.deepEqual(receipt.escalation, { to_agent: 'resolution', reason: 'not_certified' });
});

test('pended: A4 escalates to follow_up', () => {
  const input = {
    responseText: readFixture('synthetic-pended.278'),
    requestedServices: [{ procedureCode: '93000', units: 1 }],
  };
  const { receipt } = runStage(input);

  assertReceiptContract(receipt);
  assertNoForbiddenWords(receipt);

  assert.equal(receipt.decision, 'pended');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.verify.pass, true);
  assert.equal(receipt.detail.outcome_counts.pended, 1);
  assert.deepEqual(receipt.detail.action_codes, ['A4']);
  assert.deepEqual(receipt.escalation, { to_agent: 'follow_up', reason: 'pended' });
});

test('AAA rejection: the decision is rejected and the reason code is the AAA code', () => {
  const input = {
    responseText: readFixture('synthetic-aaa-rejection.278'),
    requestedServices: [{ procedureCode: '93000', units: 1 }],
  };
  const { receipt, output } = runStage(input);

  assertReceiptContract(receipt);
  assertNoForbiddenWords(receipt);

  assert.equal(receipt.decision, 'rejected');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.detail.aaa_count, 1);
  assert.equal(receipt.detail.aaa_rejection_count, 1);
  assert.deepEqual(receipt.detail.aaa_reason_codes, ['45']);
  assert.deepEqual(receipt.escalation, { to_agent: 'resolution', reason: '45' });
  assert.equal(output.aaa_rejections.length, 1);
  assert.equal(output.aaa_rejections[0].reject_reason_code, '45');

  // The AAA segment is what makes the difference: the same response without it
  // reads as not certified.
  const withoutAaa = { ...input, responseText: input.responseText.replace('AAA*N**45*C~\n', '') };
  const stripped = runStage(withoutAaa).receipt;
  assert.equal(stripped.decision, 'not_certified');
  assert.equal(stripped.detail.aaa_rejection_count, 0);
});

test('no response supplied: performed false and the wall names the feed', () => {
  const input = {
    requestedServices: [{ procedureCode: '93000', units: 1 }],
  };
  const { receipt, output } = runStage(input);

  assertReceiptContract(receipt);
  assertNoForbiddenWords(receipt);

  assert.equal(receipt.decision, 'no_response_supplied');
  assert.equal(receipt.action, 'read_278_response');
  assert.equal(receipt.performed, false);
  assert.equal(receipt.wall, 'needs_feed: payer authorisation feed');
  assert.equal(receipt.verify.pass, false);
  assert.equal(receipt.escalation, null);
  assert.equal(receipt.detail.response_supplied, false);
  assert.equal(receipt.detail.certification_numbers_sha256, null);
  assert.equal(output.payer_response.supplied, false);
  assert.equal(output.payer_response.wall, 'needs_feed: payer authorisation feed');
});

test('an empty response string is treated as no response supplied', () => {
  const { receipt } = runStage({
    responseText: '   ',
    requestedServices: [{ procedureCode: '93000', units: 1 }],
  });
  assertReceiptContract(receipt);
  assert.equal(receipt.decision, 'no_response_supplied');
  assert.equal(receipt.performed, false);
  assert.equal(receipt.wall, 'needs_feed: payer authorisation feed');
});

test('a requested service that the response does not mention is not performed', () => {
  const { receipt } = runStage({
    responseText: readFixture('synthetic-all-certified.278'),
    requestedServices: [
      { procedureCode: '99213', units: 2 },
      { procedureCode: '99999', units: 1 },
    ],
  });
  assertReceiptContract(receipt);
  assert.equal(receipt.performed, false);
  assert.equal(receipt.verify.pass, false);
  assert.equal(receipt.wall, 'unmatched_requested_service');
  assert.equal(receipt.detail.matched_service_count, 1);
  assert.equal(receipt.detail.unmatched_service_count, 1);
  assert.deepEqual(receipt.escalation, { to_agent: 'resolution', reason: 'unmatched_service' });
});

test('modified (A6) is a partial decision and escalates to resolution', () => {
  const { receipt } = runStage({
    responseText: readFixture('synthetic-modified.278'),
    requestedServices: [{ procedureCode: '93000', units: 2 }],
  });
  assertReceiptContract(receipt);
  assertNoForbiddenWords(receipt);
  assert.equal(receipt.decision, 'partially_certified');
  assert.equal(receipt.detail.outcome_counts.modified, 1);
  assert.deepEqual(receipt.detail.action_codes, ['A6']);
  assert.deepEqual(receipt.escalation, { to_agent: 'resolution', reason: 'modified' });
});

test('contact payer (CT) is not certified and escalates to resolution', () => {
  const { receipt, output } = runStage({
    responseText: readFixture('synthetic-contact-payer.278'),
    requestedServices: [{ procedureCode: '93000', units: 1 }],
  });
  assertReceiptContract(receipt);
  assertNoForbiddenWords(receipt);
  assert.equal(receipt.decision, 'not_certified');
  assert.equal(receipt.detail.outcome_counts.contact_payer, 1);
  assert.deepEqual(receipt.detail.action_codes, ['CT']);
  assert.deepEqual(receipt.escalation, { to_agent: 'resolution', reason: 'contact_payer' });
  assert.equal(output.service_lines[0].source, 'SV2');
});

test('an unreadable response walls on parse_failed and escalates to resolution', () => {
  const { receipt } = runStage({
    responseText: 'this is not an x12 transaction set',
    requestedServices: [{ procedureCode: '93000', units: 1 }],
  });
  assertReceiptContract(receipt);
  assertNoForbiddenWords(receipt);
  assert.equal(receipt.decision, 'no_response_supplied');
  assert.equal(receipt.performed, false);
  assert.equal(receipt.wall, 'parse_failed');
  assert.deepEqual(receipt.escalation, { to_agent: 'resolution', reason: 'parse_failed' });
});

test('determinism: two runs give identical JSON', () => {
  const input = {
    responseText: readFixture('synthetic-partially-certified.278'),
    requestedServices: [
      { procedureCode: '99213', units: 2 },
      { procedureCode: '93000', units: 2 },
    ],
  };
  const first = runStage(input);
  const second = runStage(input);

  assert.equal(JSON.stringify(first.receipt), JSON.stringify(second.receipt));
  assert.equal(JSON.stringify(first.output), JSON.stringify(second.output));
  assert.equal(first.receipt.input_sha256, second.receipt.input_sha256);

  // The input hash is canonical: re-ordering the input keys does not change it.
  const reordered = {
    requestedServices: [
      { units: 2, procedureCode: '99213' },
      { units: 2, procedureCode: '93000' },
    ],
    responseText: input.responseText,
  };
  const reorderedRun = runStage(reordered);
  assert.equal(reorderedRun.receipt.input_sha256, first.receipt.input_sha256);
  assert.equal(JSON.stringify(reorderedRun.receipt), JSON.stringify(first.receipt));

  // The clock is the caller's, never read from the system.
  assert.equal(first.output.evaluated_at, FIXED_NOW);
});

test('the serialised receipt contains no forbidden word', () => {
  const files = [
    'synthetic-all-certified.278',
    'synthetic-partially-certified.278',
    'synthetic-not-certified.278',
    'synthetic-pended.278',
    'synthetic-aaa-rejection.278',
    'synthetic-modified.278',
    'synthetic-contact-payer.278',
  ];
  for (const file of files) {
    const { receipt } = runStage({
      responseText: readFixture(file),
      requestedServices: [{ procedureCode: '93000', units: 1 }],
    });
    assertNoForbiddenWords(receipt);
  }
});

test('no identifier or certification number from the fixture appears in the receipt', () => {
  const files = [
    'synthetic-all-certified.278',
    'synthetic-partially-certified.278',
    'synthetic-not-certified.278',
    'synthetic-pended.278',
    'synthetic-aaa-rejection.278',
    'synthetic-modified.278',
    'synthetic-contact-payer.278',
  ];
  for (const file of files) {
    const text = readFixture(file);
    const { receipt } = runStage({
      responseText: text,
      requestedServices: [{ procedureCode: '93000', units: 1 }],
    });
    const serialised = JSON.stringify(receipt);

    for (const identifier of FIXTURE_IDENTIFIERS) {
      assert.equal(
        serialised.includes(identifier),
        false,
        'identifier leaked into receipt: ' + identifier + ' (' + file + ')'
      );
    }

    // Every certification number in the fixture is absent from the receipt.
    const certNumbers = text
      .split('~')
      .map((segment) => segment.trim())
      .filter((segment) => segment.startsWith('REF*1K*'))
      .map((segment) => segment.split('*')[2])
      .filter((value) => Boolean(value));
    for (const certNumber of certNumbers) {
      assert.equal(
        serialised.includes(certNumber),
        false,
        'certification number leaked into receipt: ' + certNumber
      );
    }

    const tokens = text.match(/[A-Z][A-Z0-9]{5,}/g) || [];
    for (const token of new Set(tokens)) {
      assert.equal(
        serialised.includes(token),
        false,
        'fixture token leaked into receipt: ' + token + ' (' + file + ')'
      );
    }
  }
});
