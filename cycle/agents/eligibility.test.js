'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const eligibility = require('./eligibility.js');

const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'eligibility');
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

function readFixture(fileName) {
  return fs.readFileSync(path.join(FIXTURES_DIR, fileName), 'utf8');
}

function assertReceiptContract(receipt) {
  assert.deepEqual(Object.keys(receipt).sort(), EXPECTED_RECEIPT_KEYS);
  assert.equal(receipt.stage, 'eligibility');
  assert.equal(receipt.agent, 'cycle/agents/eligibility');
  assert.equal(receipt.action, 'read_eligibility_response');
  assert.match(receipt.input_sha256, /^[0-9a-f]{64}$/);
  assert.ok(['active_coverage', 'inactive_coverage', 'coverage_unclear'].includes(receipt.decision));
  assert.equal(typeof receipt.performed, 'boolean');
  assert.equal(typeof receipt.verify, 'object');
  assert.equal(typeof receipt.verify.check, 'string');
  assert.equal(typeof receipt.verify.pass, 'boolean');

  if (receipt.performed) {
    assert.equal(receipt.wall, null);
    assert.equal(receipt.verify.pass, true);
  } else {
    assert.equal(typeof receipt.wall, 'string');
    assert.ok(receipt.wall.length > 0);
  }

  if (receipt.escalation !== null) {
    assert.equal(typeof receipt.escalation.to_agent, 'string');
    assert.equal(typeof receipt.escalation.reason, 'string');
  }

  const serialized = JSON.stringify(receipt);
  assert.equal(FORBIDDEN_RE.test(serialized), false, `Forbidden word found in receipt: ${serialized}`);
}

test('module exports id "eligibility" and run function', () => {
  assert.equal(eligibility.id, 'eligibility');
  assert.equal(typeof eligibility.run, 'function');
});

test('all four synthetic 271 fixtures exist and have member names starting with Synthetic', () => {
  const expectedFiles = [
    'synthetic-active-coverage.271',
    'synthetic-inactive-coverage.271',
    'synthetic-rejected-aaa.271',
    'synthetic-no-eb.271',
  ];
  for (const fileName of expectedFiles) {
    const raw = readFixture(fileName);
    const { output } = eligibility.run(raw, { now: FIXED_NOW });
    const subscriber = output.loops.loop2100.find((l) => l.loopId === '2100C');
    assert.ok(subscriber, `${fileName} must contain a 2100C subscriber loop`);
    assert.equal(subscriber.lastOrOrgName.startsWith('Synthetic'), true, `${fileName} last name must start with Synthetic`);
    assert.equal(subscriber.firstName.startsWith('Synthetic'), true, `${fileName} first name must start with Synthetic`);
  }
});

test('active coverage 271 parses envelope, 2100/2110 loops, EB benefits, deductibles, and copays', () => {
  const raw = readFixture('synthetic-active-coverage.271');
  const { receipt, output } = eligibility.run(raw, { now: FIXED_NOW });

  assertReceiptContract(receipt);
  assert.equal(receipt.decision, 'active_coverage');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.verify.pass, true);
  assert.equal(receipt.wall, null);
  assert.equal(receipt.escalation, null);

  assert.equal(receipt.detail.parsed, true);
  assert.equal(receipt.detail.se_count_matched, true);
  assert.equal(receipt.detail.se_declared_count, 24);
  assert.equal(receipt.detail.actual_segment_count, 24);
  assert.equal(receipt.detail.loop_2100_count, 3);
  assert.equal(receipt.detail.loop_2110_count, 8);
  assert.equal(receipt.detail.eb_count, 8);
  assert.equal(receipt.detail.aaa_count, 0);
  assert.equal(receipt.detail.deductible_count, 2);
  assert.equal(receipt.detail.copay_count, 2);

  // Envelope checks (ISA, GS, ST, SE)
  assert.equal(output.envelope.isa.controlNumber, '000000001');
  assert.equal(output.envelope.isa.usageIndicator, 'T');
  assert.equal(output.envelope.gs.functionalIdCode, 'HB');
  assert.equal(output.envelope.gs.versionCode, '005010X279A1');
  assert.equal(output.envelope.st.transactionSetId, '271');
  assert.equal(output.envelope.st.controlNumber, '0001');
  assert.equal(output.envelope.se.countMatched, true);
  assert.equal(output.envelope.se.declaredSegmentCount, 24);
  assert.equal(output.envelope.se.actualSegmentCount, 24);

  // Loops 2100 and 2110
  assert.deepEqual(
    output.loops.loop2100.map((l) => l.loopId),
    ['2100A', '2100B', '2100C']
  );
  assert.equal(output.loops.loop2110.length, 8);

  // Active coverage benefits list service type codes with benefit info codes
  const pairs = output.benefits.map((b) => `${b.service_type_code}:${b.benefit_information_code}`);
  assert.deepEqual(pairs, [
    '30:1',
    '98:1',
    '47:1',
    '50:1',
    '30:C',
    '30:C',
    '98:B',
    'UC:B',
    '30:A',
  ]);

  // Deductibles and copays
  assert.deepEqual(
    output.deductibles.map((d) => ({ amount: d.amount, period: d.time_period_qualifier, stc: d.service_type_codes })),
    [
      { amount: 1500, period: '23', stc: ['30'] },
      { amount: 425.5, period: '29', stc: ['30'] },
    ]
  );
  assert.deepEqual(
    output.copays.map((c) => ({ amount: c.amount, period: c.time_period_qualifier, stc: c.service_type_codes })),
    [
      { amount: 35, period: '27', stc: ['98'] },
      { amount: 75, period: '27', stc: ['UC'] },
    ]
  );

  // Separate payer_inquiry wall in output
  assert.deepEqual(output.payer_inquiry, {
    action: 'payer_inquiry',
    performed: false,
    wall: 'needs_feed: payer eligibility feed',
  });
  assert.equal(output.evaluated_at, FIXED_NOW);
});

test('inactive coverage 271 settles as inactive_coverage with no escalation', () => {
  const raw = readFixture('synthetic-inactive-coverage.271');
  const { receipt, output } = eligibility.run(raw, { now: FIXED_NOW });

  assertReceiptContract(receipt);
  assert.equal(receipt.decision, 'inactive_coverage');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.verify.pass, true);
  assert.equal(receipt.wall, null);
  assert.equal(receipt.escalation, null);
  assert.deepEqual(receipt.detail.benefit_information_codes, ['6']);
  assert.deepEqual(receipt.detail.service_type_codes, ['30']);
  assert.deepEqual(output.benefits, []);
  assert.deepEqual(output.deductibles, []);
  assert.deepEqual(output.copays, []);
  assert.deepEqual(output.payer_inquiry, {
    action: 'payer_inquiry',
    performed: false,
    wall: 'needs_feed: payer eligibility feed',
  });
});

test('AAA rejected 271 escalates to payer-requery with the AAA reject reason code', () => {
  const raw = readFixture('synthetic-rejected-aaa.271');
  const { receipt, output } = eligibility.run(raw, { now: FIXED_NOW });

  assertReceiptContract(receipt);
  assert.equal(receipt.decision, 'coverage_unclear');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.verify.pass, true);
  assert.equal(receipt.wall, null);
  assert.deepEqual(receipt.escalation, {
    to_agent: 'payer-requery',
    reason: '72',
  });
  assert.equal(receipt.detail.aaa_count, 1);
  assert.deepEqual(receipt.detail.aaa_reject_reason_codes, ['72']);
  assert.equal(output.aaa_rejections.length, 1);
  assert.equal(output.aaa_rejections[0].rejectReasonCode, '72');
  assert.equal(output.aaa_rejections[0].followUpActionCode, 'C');
});

test('271 with no EB segment escalates to payer-requery with reason no_benefit_segment', () => {
  const raw = readFixture('synthetic-no-eb.271');
  const { receipt, output } = eligibility.run(raw, { now: FIXED_NOW });

  assertReceiptContract(receipt);
  assert.equal(receipt.decision, 'coverage_unclear');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.verify.pass, true);
  assert.equal(receipt.wall, null);
  assert.deepEqual(receipt.escalation, {
    to_agent: 'payer-requery',
    reason: 'no_benefit_segment',
  });
  assert.equal(receipt.detail.eb_count, 0);
  assert.equal(output.eb_segments.length, 0);
});

test('SE segment count mismatch sets performed false and fails verify check', () => {
  const raw = readFixture('synthetic-active-coverage.271').replace('SE*24*0001~', 'SE*99*0001~');
  const { receipt } = eligibility.run(raw, { now: FIXED_NOW });

  assertReceiptContract(receipt);
  assert.equal(receipt.performed, false);
  assert.equal(receipt.verify.pass, false);
  assert.equal(receipt.wall, 'se_segment_count_mismatch');
  assert.equal(receipt.decision, 'coverage_unclear');
  assert.deepEqual(receipt.escalation, {
    to_agent: 'payer-requery',
    reason: 'se_segment_count_mismatch',
  });
  assert.equal(receipt.detail.se_count_matched, false);
  assert.equal(receipt.detail.se_declared_count, 99);
  assert.equal(receipt.detail.actual_segment_count, 24);
});

test('unparseable input sets performed false and escalates cleanly', () => {
  const { receipt, output } = eligibility.run('NOT AN X12 FILE', { now: FIXED_NOW });

  assertReceiptContract(receipt);
  assert.equal(receipt.performed, false);
  assert.equal(receipt.verify.pass, false);
  assert.equal(receipt.wall, 'parse_failed');
  assert.equal(receipt.decision, 'coverage_unclear');
  assert.deepEqual(receipt.escalation, {
    to_agent: 'payer-requery',
    reason: 'parse_failed',
  });
  assert.deepEqual(output.payer_inquiry, {
    action: 'payer_inquiry',
    performed: false,
    wall: 'needs_feed: payer eligibility feed',
  });
});

test('ambiguous EB status (e.g. Cannot Process V) yields coverage_unclear with performed true', () => {
  const raw = readFixture('synthetic-inactive-coverage.271').replace('EB*6*IND*30**GOLD PPO PLAN~', 'EB*V*IND*30**GOLD PPO PLAN~');
  const { receipt, output } = eligibility.run(raw, { now: FIXED_NOW });

  assertReceiptContract(receipt);
  assert.equal(receipt.performed, true);
  assert.equal(receipt.verify.pass, true);
  assert.equal(receipt.wall, null);
  assert.equal(receipt.decision, 'coverage_unclear');
  assert.deepEqual(receipt.escalation, {
    to_agent: 'payer-requery',
    reason: 'coverage_unclear',
  });
  assert.deepEqual(output.benefits, []);
});

test('dependent 2100D/2110D loops, LS/LE 2120 blocks, and zero-dollar copays parse accurately', () => {
  const raw = [
    'ISA*00*          *00*          *ZZ*SYNTHETICPYR   *ZZ*SYNTHETICPRV   *261201*0950*^*00501*000000005*0*T*:~',
    'GS*HB*SYNTHETICPYR*SYNTHETICPRV*20261201*0950*5*X*005010X279A1~',
    'ST*271*0005*005010X279A1~',
    'BHT*0022*11*SYN271DEP005*20261201*0950*DG~',
    'HL*1**20*1~',
    'NM1*PR*2*SYNTHETIC HEALTH PLAN*****PI*SYNPYR001~',
    'HL*2*1*21*1~',
    'NM1*1P*2*SYNTHETIC CARDIOLOGY CLINIC*****XX*1234567893~',
    'HL*3*2*22*1~',
    'NM1*IL*1*Synthetic-Sub*Synthetic-Parent****MI*SYNMEM00005~',
    'HL*4*3*23*0~',
    'NM1*03*1*Synthetic-Dep*Synthetic-Child~',
    'EB*1*IND*30**PREVENTIVE PPO~',
    'EB*B*IND*98***27*0.00*****Y~',
    'LS*2120~',
    'NM1*P3*1*SYNTHETIC*PCP****XX*1234567893~',
    'LE*2120~',
    'SE*16*0005~',
    'GE*1*5~',
    'IEA*1*000000005~',
  ].join('\n') + '\n';

  const { receipt, output } = eligibility.run(raw, { now: FIXED_NOW });
  assertReceiptContract(receipt);
  assert.equal(receipt.decision, 'active_coverage');
  assert.equal(receipt.performed, true);
  assert.deepEqual(
    output.loops.loop2100.map((l) => l.loopId),
    ['2100A', '2100B', '2100C', '2100D']
  );
  assert.deepEqual(
    output.loops.loop2110.map((l) => l.loopId),
    ['2110D', '2110D']
  );
  assert.equal(output.loops.loop2110[1].relatedEntities.length, 1);
  assert.equal(output.loops.loop2110[1].relatedEntities[0].entityIdentifierCode, 'P3');
  assert.deepEqual(output.copays, [
    {
      amount: 0,
      service_type_codes: ['98'],
      coverage_level_code: 'IND',
      time_period_qualifier: '27',
      in_plan_network: 'Y',
    },
  ]);
  assert.deepEqual(output.deductibles, []);
});

test('determinism: two runs produce byte-for-byte identical JSON and canonical input_sha256', () => {
  const fixtureNames = [
    'synthetic-active-coverage.271',
    'synthetic-inactive-coverage.271',
    'synthetic-rejected-aaa.271',
    'synthetic-no-eb.271',
  ];

  for (const name of fixtureNames) {
    const raw = readFixture(name);
    const first = eligibility.run(raw, { now: FIXED_NOW });
    const second = eligibility.run(raw, { now: FIXED_NOW });
    assert.equal(JSON.stringify(first), JSON.stringify(second), `${name} must be deterministic`);

    const expectedSha = crypto.createHash('sha256').update(JSON.stringify(raw), 'utf8').digest('hex');
    assert.equal(first.receipt.input_sha256, expectedSha);
  }

  // Canonical key sorting for object-wrapped inputs
  const raw = readFixture('synthetic-active-coverage.271');
  const a = eligibility.run({ z: 1, rawText: raw, a: { d: 4, c: 3 } }, { now: FIXED_NOW });
  const b = eligibility.run({ a: { c: 3, d: 4 }, rawText: raw, z: 1 }, { now: FIXED_NOW });
  assert.equal(a.receipt.input_sha256, b.receipt.input_sha256);
  assert.equal(JSON.stringify(a), JSON.stringify(b));
});

test('receipts contain no member identifiers, trace numbers, or forbidden words', () => {
  const sensitiveTokens = [
    'Synthetic-Active',
    'Synthetic-Alice',
    'Synthetic-Inactive',
    'Synthetic-Bob',
    'Synthetic-Rejected',
    'Synthetic-Carol',
    'Synthetic-NoEB',
    'Synthetic-Dave',
    'SYNMEM00001',
    'SYNMEM00002',
    'SYNMEM00003',
    'SYNMEM00004',
    'SYNTRC0001',
    'SYNTRC0002',
    'SYNTRC0003',
    'SYNTRC0004',
  ];

  const fixtureNames = [
    'synthetic-active-coverage.271',
    'synthetic-inactive-coverage.271',
    'synthetic-rejected-aaa.271',
    'synthetic-no-eb.271',
  ];

  for (const name of fixtureNames) {
    const raw = readFixture(name);
    const { receipt } = eligibility.run(raw, { now: FIXED_NOW });
    const serialized = JSON.stringify(receipt);

    assert.equal(FORBIDDEN_RE.test(serialized), false, `Forbidden word in ${name} receipt`);
    for (const token of sensitiveTokens) {
      assert.equal(serialized.includes(token), false, `Receipt for ${name} leaked identifier: ${token}`);
    }
  }
});
