'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const coding = require('./coding.js');
const {
  id,
  run,
  DEFAULT_PAIRS,
  pairKey,
  buildPairIndex,
  loadPairIndex,
  findCodePair,
  isValidProcedureCode,
  normaliseDate,
} = coding;

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'coding');
const NOW = '2026-12-11T00:00:00.000Z';
const FORBIDDEN = /human|reviewer|biller|approval/i;

const FIXTURES = [
  'clean_claim',
  'resolved_by_modifier',
  'indicator_zero_conflict',
  'missing_modifier_conflict',
  'different_dos_clean',
  'invalid_code_escalation',
  'caller_supplied_pairs',
];

function loadFixture(name) {
  const file = path.join(FIXTURE_DIR, `${name}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ---------------------------------------------------------------------------
// Module identity and embedded synthetic baseline table
// ---------------------------------------------------------------------------

test('module exports stage id coding and a 10-pair synthetic baseline table', () => {
  assert.equal(id, 'coding');
  assert.equal(typeof run, 'function');
  assert.equal(DEFAULT_PAIRS.length, 10);
  assert.ok(Object.isFrozen(DEFAULT_PAIRS));

  const index = buildPairIndex(DEFAULT_PAIRS);
  assert.equal(index.size, 10);
  assert.equal(findCodePair('11042', '97597', index).modifierIndicator, 1);
  assert.equal(findCodePair('97597', '11042', index).column1, '11042');
  assert.equal(findCodePair('45380', '45378', index).modifierIndicator, 0);
  assert.equal(findCodePair('99213', '93000', index), undefined);
});

test('pairKey, buildPairIndex, loadPairIndex, isValidProcedureCode, normaliseDate', () => {
  assert.equal(pairKey('97597', '11042'), '11042|97597');
  assert.equal(pairKey(' g0101 ', 'q0091'), 'G0101|Q0091');

  const merged = loadPairIndex([
    { column1: '45380', column2: '45378', modifierIndicator: 1, note: 'override test', source: 'override' },
    { column1: 'G0101', column2: 'Q0091', modifier_indicator: 0, rationale: 'snake case test' },
  ]);
  assert.equal(findCodePair('45380', '45378', merged).modifierIndicator, 1);
  assert.equal(findCodePair('45380', '45378', merged).source, 'override');
  assert.equal(findCodePair('G0101', 'Q0091', merged).modifierIndicator, 0);

  assert.equal(isValidProcedureCode('99213'), true);
  assert.equal(isValidProcedureCode('G0101'), true);
  assert.equal(isValidProcedureCode('0001F'), true);
  assert.equal(isValidProcedureCode('0042T'), true);
  assert.equal(isValidProcedureCode('9921'), false);
  assert.equal(isValidProcedureCode('992130'), false);
  assert.equal(isValidProcedureCode('ABCDE'), false);
  assert.equal(isValidProcedureCode('99-13'), false);
  assert.equal(isValidProcedureCode(''), false);

  assert.equal(normaliseDate('2026-03-10'), '2026-03-10');
  assert.equal(normaliseDate('2026-3-5'), '2026-03-05');
  assert.equal(normaliseDate('03/10/2026'), '2026-03-10');
  assert.equal(normaliseDate('2026-03-10T14:30:00Z'), '2026-03-10');
  assert.equal(normaliseDate('not-a-date'), null);
});

// ---------------------------------------------------------------------------
// Synthetic fixtures
// ---------------------------------------------------------------------------

for (const name of FIXTURES) {
  test(`synthetic fixture: ${name}`, () => {
    const fixture = loadFixture(name);
    const { receipt, output } = run(fixture.input, { now: NOW });
    const expect = fixture.expect;

    assert.deepEqual(Object.keys(receipt).sort(), [
      'action', 'agent', 'decision', 'detail', 'escalation', 'input_sha256',
      'performed', 'stage', 'verify', 'wall',
    ]);
    assert.equal(receipt.stage, 'coding');
    assert.equal(receipt.agent, 'cycle/agents/coding');
    assert.equal(receipt.action, 'checked_code_pairs');
    assert.equal(receipt.decision, expect.decision);
    assert.equal(receipt.performed, expect.performed);
    assert.equal(receipt.verify.check, 'all_line_pairs_evaluated');
    assert.equal(receipt.verify.pass, expect.performed);
    assert.equal(receipt.wall, null);
    assert.match(receipt.input_sha256, /^[0-9a-f]{64}$/);

    assert.equal(receipt.detail.pairs_evaluated, expect.pairs_evaluated);
    assert.equal(receipt.detail.pairs_matched, expect.pairs_matched);
    assert.equal(receipt.detail.conflicts_found, expect.conflicts_found);
    assert.equal(receipt.detail.resolved_by_modifier, expect.resolved_by_modifier);
    assert.equal(receipt.detail.column_two_not_payable, expect.column_two_not_payable);
    assert.equal(receipt.detail.modifier_required, expect.modifier_required);
    assert.equal(receipt.detail.invalid_code_format_count, expect.invalid_code_format_count);

    assert.equal(output.resolved_by_modifier.length, expect.resolved_by_modifier);
    assert.equal(output.column_two_not_payable.length, expect.column_two_not_payable);
    assert.equal(output.modifier_required.length, expect.modifier_required);
    assert.equal(output.invalid_lines.length, expect.invalid_code_format_count);

    if (expect.escalation) {
      assert.deepEqual(receipt.escalation, expect.escalation);
    } else {
      assert.equal(receipt.escalation, null);
    }
  });
}

// ---------------------------------------------------------------------------
// Pass path, modifier indicator rules, and settlements
// ---------------------------------------------------------------------------

test('pass path: clean claim decides coded_clean with performed true and no escalation', () => {
  const fixture = loadFixture('clean_claim');
  const { receipt, output } = run(fixture.input, { now: NOW });

  assert.equal(receipt.decision, 'coded_clean');
  assert.equal(receipt.action, 'checked_code_pairs');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.verify.pass, true);
  assert.equal(receipt.wall, null);
  assert.equal(receipt.escalation, null);
  assert.equal(output.findings.length, 0);
  assert.equal(output.evaluated_at, NOW);
});

test('modifier indicator 1: every listed bypass modifier resolves and lists as resolved_by_modifier', () => {
  for (const mod of ['59', 'XE', 'XS', 'XP', 'XU', '25']) {
    const { receipt, output } = run(
      {
        claimLines: [
          { procedureCode: '11042', modifiers: [], dateOfService: '2026-04-01', units: 1 },
          { procedureCode: '97597', modifiers: [mod], dateOfService: '2026-04-01', units: 1 },
        ],
      },
      { now: NOW }
    );

    assert.equal(receipt.decision, 'coded_clean', `modifier ${mod} should resolve conflict`);
    assert.equal(receipt.performed, true);
    assert.equal(output.resolved_by_modifier.length, 1);
    assert.equal(output.resolved_by_modifier[0].settlement, 'resolved_by_modifier');
    assert.equal(output.resolved_by_modifier[0].settled, true);
    assert.deepEqual(output.resolved_by_modifier[0].resolving_modifiers, [mod]);
  }
});

test('modifier indicator 0: settled as column_two_not_payable and never overridden by modifiers', () => {
  const { receipt, output } = run(
    {
      claimLines: [
        { procedureCode: '45378', modifiers: ['59', 'XS'], dateOfService: '2026-04-02', units: 1 },
        { procedureCode: '45380', modifiers: ['XE'], dateOfService: '2026-04-02', units: 1 },
      ],
    },
    { now: NOW }
  );

  assert.equal(receipt.decision, 'pair_conflicts_found');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.escalation, null);
  assert.equal(output.column_two_not_payable.length, 1);
  assert.equal(output.column_two_not_payable[0].settlement, 'column_two_not_payable');
  assert.equal(output.column_two_not_payable[0].settled, true);
  assert.equal(output.column_two_not_payable[0].column1, '45380');
  assert.equal(output.column_two_not_payable[0].column2, '45378');
  assert.equal(output.resolved_by_modifier.length, 0);
});

test('caller-supplied input.pairs overrides the embedded synthetic table', () => {
  // With empty production table, a pair from the synthetic baseline produces no conflict.
  const emptyTable = run(
    {
      claimLines: [
        { procedureCode: '45380', modifiers: [], dateOfService: '2026-04-05', units: 1 },
        { procedureCode: '45378', modifiers: [], dateOfService: '2026-04-05', units: 1 },
      ],
      pairs: [],
    },
    { now: NOW }
  );
  assert.equal(emptyTable.receipt.decision, 'coded_clean');
  assert.equal(emptyTable.receipt.detail.pair_table_source, 'caller');
  assert.equal(emptyTable.receipt.detail.pair_table_size, 0);
  assert.equal(emptyTable.output.findings.length, 0);
});

// ---------------------------------------------------------------------------
// Escalation path and receipt privacy
// ---------------------------------------------------------------------------

test('escalation path: invalid five-character procedure codes escalate once to code-research', () => {
  const { receipt, output } = run(
    {
      claimLines: [
        { procedureCode: '45380', modifiers: [], dateOfService: '2026-04-10', units: 1 },
        { procedureCode: '45378', modifiers: [], dateOfService: '2026-04-10', units: 1 },
        { procedureCode: '123', modifiers: [], dateOfService: '2026-04-10', units: 1 },
        { procedureCode: 'PATIENT-LEAK-ID', modifiers: [], dateOfService: '2026-04-10', units: 1 },
        { procedureCode: '', modifiers: [], dateOfService: '2026-04-10', units: 1 },
      ],
    },
    { now: NOW }
  );

  // Valid pairs on the claim are still evaluated, while invalid lines trigger one escalation.
  assert.equal(receipt.decision, 'pair_conflicts_found');
  assert.equal(receipt.detail.column_two_not_payable, 1);
  assert.equal(receipt.detail.invalid_code_format_count, 3);
  assert.equal(receipt.detail.pairs_total, 10);
  assert.equal(receipt.detail.pairs_evaluated, 1);
  assert.equal(receipt.performed, false);
  assert.equal(receipt.verify.pass, false);
  assert.equal(receipt.wall, null);
  assert.deepEqual(receipt.escalation, {
    to_agent: 'code-research',
    reason: 'invalid_code_format',
  });
  assert.equal(output.invalid_lines.length, 3);

  // Raw invalid strings never leak into the receipt.
  const serialisedReceipt = JSON.stringify(receipt);
  assert.equal(serialisedReceipt.includes('PATIENT-LEAK-ID'), false);
  assert.equal(serialisedReceipt.includes('123'), false);
});

test('same-claim scoping and no patient, member or claim identifier in receipt', () => {
  const { receipt, output } = run(
    {
      claimLines: [
        { claimId: 'SYNTH-CLM-001', procedureCode: '45380', modifiers: [], dateOfService: '2026-04-11', units: 1 },
        { claimId: 'SYNTH-CLM-002', procedureCode: '45378', modifiers: [], dateOfService: '2026-04-11', units: 1 },
      ],
    },
    { now: NOW }
  );

  assert.equal(receipt.decision, 'coded_clean');
  assert.equal(receipt.performed, true);
  assert.equal(output.findings.length, 0);

  const serialised = JSON.stringify(receipt);
  assert.equal(serialised.includes('SYNTH-CLM-001'), false);
  assert.equal(serialised.includes('SYNTH-CLM-002'), false);
});

// ---------------------------------------------------------------------------
// Determinism, forbidden words, and charter invariants
// ---------------------------------------------------------------------------

test('determinism: two runs on the same input give byte-identical JSON', () => {
  const fixture = loadFixture('caller_supplied_pairs');
  const first = run(fixture.input, { now: NOW });
  const second = run(fixture.input, { now: NOW });

  assert.equal(JSON.stringify(first.receipt), JSON.stringify(second.receipt));
  assert.equal(JSON.stringify(first.output), JSON.stringify(second.output));
  assert.equal(first.receipt.input_sha256, second.receipt.input_sha256);

  // Key order in input does not change input_sha256.
  const reordered = { pairs: fixture.input.pairs, claimLines: fixture.input.claimLines };
  const third = run(reordered, { now: NOW });
  assert.equal(third.receipt.input_sha256, first.receipt.input_sha256);
  assert.equal(JSON.stringify(third.receipt), JSON.stringify(first.receipt));

  // Receipt does not depend on opts.now.
  const differentClock = run(fixture.input, { now: '2027-06-30T23:59:59.999Z' });
  assert.equal(JSON.stringify(differentClock.receipt), JSON.stringify(first.receipt));
});

test('forbidden words never appear in any serialised receipt and charter invariants hold', () => {
  for (const name of FIXTURES) {
    const fixture = loadFixture(name);
    const { receipt } = run(fixture.input, { now: NOW });
    const serialised = JSON.stringify(receipt);

    assert.doesNotMatch(serialised, FORBIDDEN, `fixture ${name} receipt carries a forbidden word`);
    assert.ok(!(receipt.performed && receipt.wall !== null), `${name}: performed true with non-null wall`);
    assert.ok(!(receipt.performed && !receipt.verify.pass), `${name}: performed true while verify.pass is false`);
  }
});
