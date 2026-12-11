// cycle/agents/extraction.test.js
// node:test coverage for the Tickmark extraction check stage agent.
//
// Synthetic fixtures under cycle/agents/fixtures/extraction/ port every case
// from test_hcpcs_validator.py plus codeTable lookup and mixed-batch runs.

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const extraction = require('./extraction.js');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'extraction');
const NOW = '2026-12-11T10:00:00.000Z';
const FORBIDDEN = /human|reviewer|biller|approval/i;

function loadFixture(name) {
  return JSON.parse(fs.readFileSync(path.join(FIXTURE_DIR, name), 'utf8'));
}

function listFixtures() {
  return fs
    .readdirSync(FIXTURE_DIR)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => ({ name, data: loadFixture(name) }));
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

test('the agent exports the shape cycle/run.js expects', () => {
  assert.strictEqual(extraction.id, 'extraction');
  assert.strictEqual(typeof extraction.run, 'function');
  assert.strictEqual(typeof extraction.validateCode, 'function');
  assert.strictEqual(typeof extraction.validateBatch, 'function');
  assert.strictEqual(typeof extraction.lookupCodeDescription, 'function');
});

test('ported Python test cases from test_hcpcs_validator.py match exact rules', () => {
  // test_valid_cpt
  const rCpt = extraction.validateCode('99213');
  assert.strictEqual(rCpt.valid, true);
  assert.strictEqual(rCpt.code_type, 'cpt');
  assert.strictEqual(rCpt.normalized, '99213');

  // test_valid_cpt_with_modifier
  const rCptMod = extraction.validateCode('99213-25');
  assert.strictEqual(rCptMod.valid, true);
  assert.strictEqual(rCptMod.code_type, 'cpt');
  assert.strictEqual(rCptMod.modifier, '25');
  assert.strictEqual(rCptMod.normalized, '99213-25');

  // test_valid_hcpcs_l2
  const rHcpcs = extraction.validateCode('A4649');
  assert.strictEqual(rHcpcs.valid, true);
  assert.strictEqual(rHcpcs.code_type, 'hcpcs_l2');
  assert.strictEqual(rHcpcs.normalized, 'A4649');

  // test_ssmc_supply_form
  const rSsmc = extraction.validateCode('A4649-19500-04');
  assert.strictEqual(rSsmc.valid, true);
  assert.strictEqual(rSsmc.code_type, 'ssmc_supply');
  assert.strictEqual(rSsmc.base_code, 'A4649');
  assert.strictEqual(rSsmc.item_number, '19500');
  assert.strictEqual(rSsmc.sub_item, '04');
  assert.strictEqual(rSsmc.normalized, 'A4649-19500-04');

  // test_invalid_prefix
  const rInvalidPrefix = extraction.validateCode('Z9999');
  assert.strictEqual(rInvalidPrefix.valid, false);
  assert.strictEqual(rInvalidPrefix.rule, 'unrecognized_code_format');

  // test_out_of_range
  const rOutOfRange = extraction.validateCode('M9999');
  assert.strictEqual(rOutOfRange.valid, false);
  assert.strictEqual(rOutOfRange.rule, 'hcpcs_out_of_range');
  assert.ok(rOutOfRange.reason.includes('outside valid range'));

  // test_cpt_out_of_range
  const rCptOutOfRange = extraction.validateCode('99500');
  assert.strictEqual(rCptOutOfRange.valid, false);
  assert.strictEqual(rCptOutOfRange.rule, 'cpt_out_of_range');

  // test_empty_code
  const rEmpty = extraction.validateCode('');
  assert.strictEqual(rEmpty.valid, false);
  assert.strictEqual(rEmpty.rule, 'empty_code');
  assert.strictEqual(rEmpty.reason, 'Empty code');

  // test_unrecognized_format
  const rUnrecognized = extraction.validateCode('ABC');
  assert.strictEqual(rUnrecognized.valid, false);
  assert.strictEqual(rUnrecognized.rule, 'unrecognized_code_format');
  assert.ok(rUnrecognized.reason.includes('Unrecognized'));
});

test('additional hcpcs_validator edge cases and batch helper work deterministically', () => {
  // Unknown prefix inside [A-V] (F, I, N, O, U are not in HCPCS_L2_RANGES)
  for (const code of ['F1234', 'I0001', 'N0100', 'O0200', 'U0001', 'F1234-19500']) {
    const res = extraction.validateCode(code);
    assert.strictEqual(res.valid, false, code);
    assert.strictEqual(res.rule, 'unknown_hcpcs_prefix', code);
  }

  // Space-separated modifier normalizes with hyphen and case-folds cleanly
  const rSpace = extraction.validateCode('  g0008 25  ');
  assert.strictEqual(rSpace.valid, true);
  assert.strictEqual(rSpace.code_type, 'hcpcs_l2');
  assert.strictEqual(rSpace.base_code, 'G0008');
  assert.strictEqual(rSpace.modifier, '25');
  assert.strictEqual(rSpace.normalized, 'G0008-25');

  // Range boundaries
  assert.strictEqual(extraction.validateCode('00100').valid, true);
  assert.strictEqual(extraction.validateCode('00099').valid, false);
  assert.strictEqual(extraction.validateCode('99499').valid, true);
  assert.strictEqual(extraction.validateCode('B4000').valid, true);
  assert.strictEqual(extraction.validateCode('B3999').valid, false);
  assert.strictEqual(extraction.validateCode('M0399').valid, true);
  assert.strictEqual(extraction.validateCode('M0400').valid, false);

  // validateBatch partitions cleanly
  const batch = extraction.validateBatch(['99213', 'A4649', 'M9999', '']);
  assert.strictEqual(batch.valid.length, 2);
  assert.strictEqual(batch.invalid.length, 2);
});

test('pass path: valid_rows fixture accepts all rows and writes clean receipt', () => {
  const input = loadFixture('valid_rows.json');
  const { receipt, output } = extraction.run(input, { now: NOW });

  assert.strictEqual(receipt.stage, 'extraction');
  assert.strictEqual(receipt.agent, 'cycle/agents/extraction');
  assert.strictEqual(receipt.decision, 'rows_valid');
  assert.strictEqual(receipt.action, 'validated_extracted_rows');
  assert.strictEqual(receipt.performed, true);
  assert.strictEqual(receipt.wall, null);
  assert.strictEqual(receipt.escalation, null);
  assert.deepStrictEqual(receipt.verify, { check: 'all_rows_evaluated', pass: true });

  assert.strictEqual(receipt.detail.rows_total, 7);
  assert.strictEqual(receipt.detail.rows_evaluated, 7);
  assert.strictEqual(receipt.detail.rows_valid, 7);
  assert.strictEqual(receipt.detail.rows_flagged, 0);
  assert.strictEqual(receipt.detail.escalated_count, 0);
  assert.deepStrictEqual(receipt.detail.failing_rules, {});
  assert.deepStrictEqual(receipt.detail.by_code_type, {
    cpt: 2,
    hcpcs_l2: 3,
    ssmc_supply: 2,
  });
  assert.strictEqual(receipt.detail.code_table_size, 3);
  assert.strictEqual(receipt.detail.descriptions_matched, 5);

  assert.strictEqual(output.accepted_rows.length, 7);
  assert.deepStrictEqual(
    output.accepted_rows.map((r) => r.code),
    ['99213', '99213-25', 'A4649', 'A4649-19500-04', 'A4649-19500', 'J1100', 'G0008-25']
  );

  // codeTable lookup behavior matches code_descriptions.py:
  // - CPT not in public table returns '' and is NOT an error
  assert.strictEqual(output.accepted_rows[0].reference_description, '');
  // - A4649 prefers long_description over short_description (also matched via base_code on SSMC rows)
  assert.strictEqual(
    output.accepted_rows[2].reference_description,
    'Surgical supply; miscellaneous (synthetic public HCPCS Level II entry)'
  );
  assert.strictEqual(
    output.accepted_rows[3].reference_description,
    'Surgical supply; miscellaneous (synthetic public HCPCS Level II entry)'
  );
  // - J1100 falls back to short_description
  assert.strictEqual(
    output.accepted_rows[5].reference_description,
    'Injection, dexamethasone sodium phosphate, 1 mg'
  );
  // - G0008 25 matches flat string entry via base_code G0008
  assert.strictEqual(
    output.accepted_rows[6].reference_description,
    'Administration of influenza virus vaccine'
  );
});

test('escalation path: mixed_batch accepts valid rows, keeps failing rows out of output, and raises one escalation', () => {
  const input = loadFixture('mixed_batch.json');
  const { receipt, output } = extraction.run(input, { now: NOW });

  assert.strictEqual(receipt.stage, 'extraction');
  assert.strictEqual(receipt.agent, 'cycle/agents/extraction');
  assert.strictEqual(receipt.decision, 'rows_flagged');
  assert.strictEqual(receipt.action, 'validated_extracted_rows');
  assert.strictEqual(receipt.performed, true);
  assert.strictEqual(receipt.wall, null);
  assert.deepStrictEqual(receipt.verify, { check: 'all_rows_evaluated', pass: true });

  // One escalation to document-reread with reason failed_validation
  assert.deepStrictEqual(receipt.escalation, {
    to_agent: 'document-reread',
    reason: 'failed_validation',
  });

  // Counts and failing rule breakdown in receipt.detail
  assert.strictEqual(receipt.detail.rows_total, 9);
  assert.strictEqual(receipt.detail.rows_evaluated, 9);
  assert.strictEqual(receipt.detail.rows_valid, 4);
  assert.strictEqual(receipt.detail.rows_flagged, 5);
  assert.strictEqual(receipt.detail.escalated_count, 5);
  assert.deepStrictEqual(receipt.detail.failing_rules, {
    cpt_out_of_range: 1,
    empty_code: 1,
    hcpcs_out_of_range: 1,
    unrecognized_code_format: 2,
  });

  // Valid rows accepted; failing rows stay completely out of output
  assert.strictEqual(output.accepted_rows.length, 4);
  assert.deepStrictEqual(
    output.accepted_rows.map((r) => r.code),
    ['99213', '99213-25', 'A4649', 'A4649-19500-04']
  );

  const serialisedOutput = JSON.stringify(output);
  for (const badCode of ['Z9999', 'M9999', '99500', 'ABC']) {
    assert.ok(!serialisedOutput.includes(badCode), `failing code ${badCode} leaked into output`);
  }
});

test('escalation path: invalid_rows fixture flags every invalid row and accepts none', () => {
  const input = loadFixture('invalid_rows.json');
  const { receipt, output } = extraction.run(input, { now: NOW });

  assert.strictEqual(receipt.decision, 'rows_flagged');
  assert.strictEqual(receipt.action, 'validated_extracted_rows');
  assert.strictEqual(receipt.performed, true);
  assert.strictEqual(receipt.wall, null);
  assert.deepStrictEqual(receipt.escalation, {
    to_agent: 'document-reread',
    reason: 'failed_validation',
  });

  assert.strictEqual(receipt.detail.rows_total, 9);
  assert.strictEqual(receipt.detail.rows_evaluated, 9);
  assert.strictEqual(receipt.detail.rows_valid, 0);
  assert.strictEqual(receipt.detail.rows_flagged, 9);
  assert.strictEqual(receipt.detail.escalated_count, 9);
  assert.deepStrictEqual(receipt.detail.failing_rules, {
    cpt_out_of_range: 2,
    empty_code: 1,
    hcpcs_out_of_range: 1,
    invalid_amount: 1,
    invalid_units: 1,
    unknown_hcpcs_prefix: 1,
    unrecognized_code_format: 2,
  });
  assert.deepStrictEqual(output.accepted_rows, []);
});

test('output carries document_read as an unperformed action behind the Tickmark wiring wall', () => {
  for (const fixture of listFixtures()) {
    const { output } = extraction.run(fixture.data, { now: NOW });
    assert.deepStrictEqual(
      output.document_read,
      {
        action: 'document_read',
        performed: false,
        wall: 'needs_wiring: Tickmark extraction service',
      },
      fixture.name
    );
  }
});

test('missing extractedRows returns performed false with a non-null wall', () => {
  const { receipt, output } = extraction.run({}, { now: NOW });
  assert.strictEqual(receipt.decision, 'no_input');
  assert.strictEqual(receipt.action, 'validated_extracted_rows');
  assert.strictEqual(receipt.performed, false);
  assert.strictEqual(receipt.verify.pass, false);
  assert.strictEqual(receipt.wall, 'no_extracted_rows_in_input');
  assert.strictEqual(receipt.escalation, null);
  assert.deepStrictEqual(output.accepted_rows, []);
  assert.strictEqual(output.document_read.performed, false);
});

test('code description lookup works with object entries, flat maps, and absent tables', () => {
  const table = {
    a4649: { short_description: 'Short', long_description: 'Long' },
    J1100: { short_description: 'Short only' },
    G0008: 'Flat description',
  };
  assert.strictEqual(extraction.lookupCodeDescription('A4649', table), 'Long');
  assert.strictEqual(extraction.lookupCodeDescription('j1100', table), 'Short only');
  assert.strictEqual(extraction.lookupCodeDescription('G0008', table), 'Flat description');
  assert.strictEqual(extraction.lookupCodeDescription('99213', table), '');
  assert.strictEqual(extraction.lookupCodeDescription('D0120', table), '');
  assert.strictEqual(extraction.lookupCodeDescription('A4649', null), '');
  assert.deepStrictEqual(extraction.buildDescriptionReference(table), {
    A4649: 'Long',
    G0008: 'Flat description',
    J1100: 'Short only',
  });
});

test('input_sha256 is the sha256 of canonical JSON with sorted object keys', () => {
  const inputA = {
    extractedRows: [{ code: '99213', units: 1, amount: 100 }],
    codeTable: { J1100: 'Drug', A4649: 'Supply' },
  };
  const inputB = {
    codeTable: { A4649: 'Supply', J1100: 'Drug' },
    extractedRows: [{ amount: 100, code: '99213', units: 1 }],
  };
  const resA = extraction.run(inputA, { now: NOW });
  const resB = extraction.run(inputB, { now: NOW });

  assert.strictEqual(resA.receipt.input_sha256, resB.receipt.input_sha256);
  assert.strictEqual(resA.receipt.input_sha256, sha256(extraction.canonicalJson(inputA)));
  assert.match(resA.receipt.input_sha256, /^[0-9a-f]{64}$/);
});

test('determinism: two runs on the same input give byte-identical JSON', () => {
  for (const fixture of listFixtures()) {
    const first = extraction.run(fixture.data, { now: NOW });
    const second = extraction.run(fixture.data, { now: NOW });
    assert.strictEqual(JSON.stringify(first.receipt), JSON.stringify(second.receipt), fixture.name);
    assert.strictEqual(JSON.stringify(first.output), JSON.stringify(second.output), fixture.name);
  }
});

test('receipt is unchanged when the caller supplies a different opts.now', () => {
  const input = loadFixture('mixed_batch.json');
  const first = extraction.run(input, { now: NOW });
  const second = extraction.run(input, { now: '2026-12-31T23:59:59.000Z' });
  assert.strictEqual(JSON.stringify(first.receipt), JSON.stringify(second.receipt));
});

test('serialised receipt carries no forbidden words (human, reviewer, biller, approval)', () => {
  for (const fixture of listFixtures()) {
    const { receipt } = extraction.run(fixture.data, { now: NOW });
    const serialised = JSON.stringify(receipt);
    assert.ok(!FORBIDDEN.test(serialised), `${fixture.name}: forbidden word found in receipt`);
  }
  const emptyRun = extraction.run({}, { now: NOW });
  assert.ok(!FORBIDDEN.test(JSON.stringify(emptyRun.receipt)));
});

test('no patient, member or claim identifier leaks into receipt or output', () => {
  const input = {
    extractedRows: [
      {
        code: '99213',
        description: 'Established office visit',
        units: 1,
        amount: 120,
        patientName: 'SYNTH-PATIENT-ALPHA',
        memberId: 'MEM-99887766',
        claimId: 'CLM-55443322',
      },
      {
        code: 'MEM-11223344',
        description: 'Malformed row carrying an identifier in code field',
        units: 1,
        amount: 50,
        patientId: 'PAT-77665544',
      },
    ],
  };

  const { receipt, output } = extraction.run(input, { now: NOW });
  const serialisedReceipt = JSON.stringify(receipt);
  const serialisedOutput = JSON.stringify(output);

  for (const identifier of [
    'SYNTH-PATIENT-ALPHA',
    'MEM-99887766',
    'CLM-55443322',
    'MEM-11223344',
    'PAT-77665544',
  ]) {
    assert.ok(!serialisedReceipt.includes(identifier), `${identifier} leaked into receipt`);
    assert.ok(!serialisedOutput.includes(identifier), `${identifier} leaked into output`);
  }
});
