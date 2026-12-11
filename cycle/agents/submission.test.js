'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const submission = require('./submission.js');

const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'submission');
const FIXED_NOW = '2026-12-11T08:00:00.000Z';
const FORBIDDEN_RE = /human|reviewer|biller|approval/i;
const SENDING_WALL = 'needs_feed: clearing house or payer portal';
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
const FIXTURE_NAMES = [
  'synthetic-standard-claim.json',
  'synthetic-missing-field.json',
  'synthetic-charge-mismatch.json',
];

function readFixture(fileName) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, fileName), 'utf8'));
}

function assertReceiptContract(receipt) {
  assert.deepEqual(Object.keys(receipt).sort(), EXPECTED_RECEIPT_KEYS);
  assert.equal(receipt.stage, 'submission');
  assert.equal(receipt.agent, 'cycle/agents/submission');
  assert.equal(receipt.action, 'built_837p_file');
  assert.match(receipt.input_sha256, /^[0-9a-f]{64}$/);
  assert.ok(['file_built', 'build_blocked'].includes(receipt.decision));
  assert.equal(typeof receipt.performed, 'boolean');
  assert.equal(typeof receipt.verify, 'object');
  assert.equal(receipt.verify.check, 'round_trip_self_check');
  assert.equal(typeof receipt.verify.pass, 'boolean');
  assert.equal(receipt.verify.pass, receipt.performed);

  // The file was built but never sent: sending needs an outside feed.
  assert.equal(receipt.wall, SENDING_WALL);
  assert.equal(receipt.detail.file_sent, false);
  assert.equal(receipt.detail.send_action, 'submit_837p');

  if (receipt.escalation !== null) {
    assert.equal(typeof receipt.escalation.to_agent, 'string');
    assert.equal(typeof receipt.escalation.reason, 'string');
  }

  const serialized = JSON.stringify(receipt);
  assert.equal(FORBIDDEN_RE.test(serialized), false, `Forbidden word found in receipt: ${serialized}`);
}

test('module exports id "submission" and run function', () => {
  assert.equal(submission.id, 'submission');
  assert.equal(typeof submission.run, 'function');
});

test('a clean claim builds an 837P file and the self-check passes', () => {
  const input = readFixture('synthetic-standard-claim.json');
  const { receipt, output } = submission.run(input, { now: FIXED_NOW });

  assertReceiptContract(receipt);
  assert.equal(receipt.decision, 'file_built');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.verify.pass, true);
  assert.equal(receipt.escalation, null);

  // The receipt carries counts, codes and hashes only.
  assert.equal(receipt.detail.service_line_count, 2);
  assert.equal(receipt.detail.diagnosis_count, 2);
  assert.deepEqual(receipt.detail.procedure_codes, ['99213', '99214']);
  assert.deepEqual(receipt.detail.diagnosis_codes, ['M54.50', 'M25.561']);
  assert.equal(receipt.detail.place_of_service, '11');
  assert.equal(receipt.detail.self_check_passed, true);
  assert.deepEqual(receipt.detail.self_check_failed_checks, []);
  assert.equal(receipt.detail.file_sent, false);
  assert.equal(receipt.detail.send_action, 'submit_837p');
  assert.match(receipt.detail.file_sha256, /^[0-9a-f]{64}$/);
  assert.ok(receipt.detail.segment_count > 0);
  assert.ok(receipt.detail.transaction_segment_count > 0);

  // The output carries the file text and its sha256.
  assert.ok(output.file);
  assert.equal(typeof output.file.x12_837p_text, 'string');
  assert.equal(
    output.file.sha256,
    crypto.createHash('sha256').update(output.file.x12_837p_text, 'utf8').digest('hex')
  );
  assert.equal(output.file.sha256, receipt.detail.file_sha256);
  assert.equal(output.file.transaction_set_id, '837');
  assert.equal(output.evaluated_at, FIXED_NOW);

  // Sending is a separate action and needs an outside feed.
  assert.deepEqual(output.submission, {
    action: 'submit_837p',
    performed: false,
    wall: SENDING_WALL,
  });

  // The self-check ran and every check passed.
  assert.equal(output.self_check.pass, true);
  assert.ok(output.self_check.checks.length > 0);
  for (const check of output.self_check.checks) {
    assert.equal(check.pass, true, `check ${check.name} must pass`);
  }
});

test('the built 837P file has the required segments, loops and control numbers', () => {
  const input = readFixture('synthetic-standard-claim.json');
  const { output } = submission.run(input, { now: FIXED_NOW });
  const text = output.file.x12_837p_text;
  const segments = text.split('~').map((part) => part.trim()).filter((part) => part.length > 0);

  const tags = segments.map((segment) => segment.split('*')[0]);
  for (const tag of ['ISA', 'GS', 'ST', 'BHT', 'HL', 'NM1', 'SBR', 'CLM', 'HI', 'LX', 'SV1', 'DTP', 'SE', 'GE', 'IEA']) {
    assert.ok(tags.includes(tag), `file must contain a ${tag} segment`);
  }

  // Envelope and control numbers come from the input.
  assert.ok(text.includes(`ISA*00*          *00*          *ZZ*${input.sender.id}*ZZ*${input.receiver.id}*261201*0950*^*00501*${input.interchange.controlNumber}*0*T*:~`));
  assert.ok(text.includes(`GS*HC*${input.sender.id}*${input.receiver.id}*20261201*0950*${input.functionalGroup.controlNumber}*X*005010X222A1~`));
  assert.ok(text.includes(`ST*837*${input.transaction.controlNumber}*005010X222A1~`));
  assert.ok(text.includes(`GE*1*${input.functionalGroup.controlNumber}~`));
  assert.ok(text.includes(`IEA*1*${input.interchange.controlNumber}~`));
  assert.ok(text.includes(`SE*${segments.length - tags.indexOf('ST') - 2}*${input.transaction.controlNumber}~`));

  // Loop hierarchy: 1000A, 1000B, 2000A and 2000B.
  assert.ok(text.includes('HL*1**20*1~'));
  assert.ok(text.includes('HL*2*1*20*0~'));
  assert.ok(text.includes('HL*3*2*22*1~'));
  assert.ok(text.includes('HL*4*3*23*0~'));

  // Loop 2300 carries CLM and HI, loop 2400 carries LX, SV1 and DTP 472.
  assert.ok(text.includes('CLM*SYN-CLAIM-0001*310.00*1**11*Y*Y*Y~'));
  assert.ok(text.includes('HI*ABK:M54.50*ABF:M25.561~'));
  assert.ok(text.includes('LX*1~'));
  assert.ok(text.includes('SV1*HC:99213:25*180.00*1*UN~'));
  assert.ok(text.includes('DTP*472*D8*20261118~'));
  assert.ok(text.includes('LX*2~'));
  assert.ok(text.includes('SV1*HC:99214*130.00*1*UN~'));
  assert.ok(text.includes('DTP*472*D8*20261120~'));

  // SE01 counts the segments of the transaction set, ST through SE inclusive.
  const stIndex = tags.indexOf('ST');
  const seIndex = tags.indexOf('SE');
  const declared = Number(segments[seIndex].split('*')[1]);
  assert.equal(declared, seIndex - stIndex + 1);
  assert.equal(tags.filter((tag) => tag === 'SV1').length, 2);
  assert.equal(tags.filter((tag) => tag === 'NM1').length, 7);
});

test('a missing required field escalates to scrub with performed false', () => {
  const input = readFixture('synthetic-missing-field.json');
  const { receipt, output } = submission.run(input, { now: FIXED_NOW });

  assertReceiptContract(receipt);
  assert.equal(receipt.decision, 'build_blocked');
  assert.equal(receipt.performed, false);
  assert.equal(receipt.verify.pass, false);
  assert.deepEqual(receipt.escalation, {
    to_agent: 'scrub',
    reason: 'missing_required_input',
  });
  assert.ok(receipt.detail.missing_fields.includes('claim.totalCharge'));
  assert.equal(receipt.detail.file_sha256, null);
  assert.equal(output.file, null);
  assert.equal(output.self_check, null);
  assert.deepEqual(output.submission, {
    action: 'submit_837p',
    performed: false,
    wall: SENDING_WALL,
  });
});

test('a charge total mismatch escalates to scrub with the mismatch reason code', () => {
  const input = readFixture('synthetic-charge-mismatch.json');
  const { receipt, output } = submission.run(input, { now: FIXED_NOW });

  assertReceiptContract(receipt);
  assert.equal(receipt.decision, 'build_blocked');
  assert.equal(receipt.performed, false);
  assert.equal(receipt.verify.pass, false);
  assert.deepEqual(receipt.escalation, {
    to_agent: 'scrub',
    reason: 'charge_total_mismatch',
  });
  assert.deepEqual(receipt.detail.self_check_failed_checks, ['sv1_charge_sum_equals_clm02']);
  assert.equal(receipt.detail.file_sha256, null);
  assert.equal(output.file, null);
  assert.equal(output.self_check.pass, false);
  assert.equal(output.self_check.checks.find((c) => c.name === 'sv1_charge_sum_equals_clm02').pass, false);
});

test('determinism: two runs produce byte-for-byte identical JSON', () => {
  for (const name of FIXTURE_NAMES) {
    const input = readFixture(name);
    const first = submission.run(input, { now: FIXED_NOW });
    const second = submission.run(input, { now: FIXED_NOW });
    assert.equal(JSON.stringify(first), JSON.stringify(second), `${name} must be deterministic`);
  }

  // The input hash is canonical: the key order of the input does not matter.
  const input = readFixture('synthetic-standard-claim.json');
  const reordered = {};
  for (const key of Object.keys(input).reverse()) reordered[key] = input[key];
  const a = submission.run(input, { now: FIXED_NOW });
  const b = submission.run(reordered, { now: FIXED_NOW });
  assert.equal(a.receipt.input_sha256, b.receipt.input_sha256);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('receipts contain no forbidden words', () => {
  for (const name of FIXTURE_NAMES) {
    const input = readFixture(name);
    const { receipt } = submission.run(input, { now: FIXED_NOW });
    const serialized = JSON.stringify(receipt);
    assert.equal(FORBIDDEN_RE.test(serialized), false, `Forbidden word in ${name} receipt`);
  }
});

test('receipts contain no patient, member, claim or provider identifier', () => {
  const identifierTokens = [
    'SYN-MEMBER-0001',
    'SYN-MEMBER-0002',
    'SYN-MEMBER-0003',
    'SYN-CLAIM-0001',
    'SYN-CLAIM-0002',
    'SYN-CLAIM-0003',
    'SYN-PAYER-01',
    'SYNTHETIC MUTUAL PLAN',
    'Synthetic-Subscriber',
    'Synthetic-Patient',
    'Synthetic-First',
    'SYNTHETIC FAMILY MEDICINE CLINIC',
    'SYNTHETICSENDER',
    'SYNTHETICPAYER',
    '1999999984',
    '000000021',
    '000000022',
    '000000023',
  ];

  for (const name of FIXTURE_NAMES) {
    const input = readFixture(name);
    const { receipt } = submission.run(input, { now: FIXED_NOW });
    const serialized = JSON.stringify(receipt);
    for (const token of identifierTokens) {
      assert.equal(serialized.includes(token), false, `Receipt for ${name} leaked identifier: ${token}`);
    }
  }
});
