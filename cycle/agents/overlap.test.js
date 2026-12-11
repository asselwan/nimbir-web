'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { run, id } = require('./overlap.js');

const FIXTURE_DIR = path.join(__dirname, 'fixtures', 'overlap');
const NOW = '2026-12-11T00:00:00.000Z';
const FORBIDDEN = /human|reviewer|biller|approval/i;

function loadFixture(name) {
  const file = path.join(FIXTURE_DIR, `${name}.json`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function stageInput(fixture) {
  return { rows: fixture.rows, cfg: fixture.cfg, mode: fixture.mode };
}

const FIXTURES = [
  'pf_provider_exclusion',
  'op_ed_pair',
  'lone_encounter',
  'ip_with_outpatient',
  'multi_day_stay',
  'row_not_evaluable',
];

// ---------------------------------------------------------------------------
// The ported cases from the api-server overlap-rules.test.ts
// ---------------------------------------------------------------------------

for (const name of FIXTURES) {
  test(`ported fixture: ${name}`, () => {
    const fixture = loadFixture(name);
    const { receipt, output } = run(stageInput(fixture), { now: NOW });
    const expect = fixture.expect;

    assert.equal(receipt.stage, 'overlap');
    assert.equal(receipt.agent, 'cycle/agents/overlap');
    assert.equal(receipt.decision, expect.decision);
    assert.equal(output.includedEncounters, expect.includedEncounters);
    assert.deepEqual(output.includedDecisions, expect.includedDecisions);
    assert.equal(output.overlaps.length, expect.overlaps);

    if (expect.count !== undefined) assert.equal(output.overlaps[0].count, expect.count);
    if (expect.ruleHit !== undefined) assert.equal(output.overlaps[0].ruleHit, expect.ruleHit);
    if (expect.risk !== undefined) assert.equal(output.overlaps[0].risk, expect.risk);
    if (expect.totalAmount !== undefined) assert.equal(output.overlaps[0].totalAmount, expect.totalAmount);
    if (expect.atRiskAmount !== undefined) assert.equal(output.overlaps[0].atRiskAmount, expect.atRiskAmount);

    assert.equal(receipt.detail.overlaps_found, expect.overlaps);
    assert.equal(receipt.detail.rows, fixture.rows.length);
    assert.equal(receipt.detail.rows_not_evaluable, expect.rowsNotEvaluable || 0);

    if (expect.escalation) {
      assert.deepEqual(receipt.escalation, expect.escalation);
    } else {
      assert.equal(receipt.escalation, null);
    }
  });
}

// ---------------------------------------------------------------------------
// Receipt shape and the pass path
// ---------------------------------------------------------------------------

test('pass path: a clean case settles with no_overlap and no escalation', () => {
  const fixture = loadFixture('lone_encounter');
  const { receipt } = run(stageInput(fixture), { now: NOW });

  assert.deepEqual(Object.keys(receipt).sort(), [
    'action', 'agent', 'decision', 'detail', 'escalation', 'input_sha256', 'performed',
    'stage', 'verify', 'wall',
  ]);
  assert.equal(receipt.stage, 'overlap');
  assert.equal(receipt.agent, 'cycle/agents/overlap');
  assert.equal(receipt.decision, 'no_overlap');
  assert.equal(receipt.action, 'evaluated_encounter_overlap');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.wall, null);
  assert.equal(receipt.escalation, null);
  assert.equal(receipt.verify.check, 'overlap_rules_evaluated');
  assert.equal(receipt.verify.pass, true);
  assert.match(receipt.input_sha256, /^[0-9a-f]{64}$/);
  assert.equal(receipt.detail.overlaps_found, 0);
  assert.equal(receipt.detail.encounters_included, 1);
  assert.equal(receipt.detail.rows_excluded_by_rule, 0);
});

test('overlap path: every overlap found is settled by a rule and listed in the output', () => {
  const fixture = loadFixture('op_ed_pair');
  const { receipt, output } = run(stageInput(fixture), { now: NOW });

  assert.equal(receipt.decision, 'overlaps_found');
  assert.equal(receipt.detail.overlaps_found, 1);
  assert.deepEqual(receipt.detail.by_rule, { OP_with_ED: 1 });
  assert.deepEqual(receipt.detail.by_risk, { High: 1 });
  assert.equal(receipt.detail.encounters_in_overlaps, 2);
  assert.match(receipt.detail.overlaps_sha256, /^[0-9a-f]{64}$/);

  // Each overlap carries the rule that settled it.
  assert.equal(output.overlaps.length, 1);
  for (const overlap of output.overlaps) {
    assert.ok(overlap.ruleHit, 'an overlap must carry the rule that settled it');
    assert.ok(overlap.risk, 'an overlap must carry a risk code');
    assert.ok(overlap.count >= 2, 'an overlap must hold at least two encounters');
  }
});

test('the receipt carries counts, codes and hashes only', () => {
  const fixture = loadFixture('op_ed_pair');
  const { receipt } = run(stageInput(fixture), { now: NOW });
  const serialised = JSON.stringify(receipt);

  for (const row of fixture.rows) {
    for (const value of Object.values(row)) {
      assert.equal(serialised.includes(String(value)), false, `receipt leaks a row value: ${value}`);
    }
  }
  assert.equal(serialised.includes('SYNTH'), false, 'receipt leaks a synthetic identifier');
});

// ---------------------------------------------------------------------------
// The escalation path
// ---------------------------------------------------------------------------

test('escalation path: a row the rules cannot evaluate goes to agent encounter-merge', () => {
  const fixture = loadFixture('row_not_evaluable');
  const { receipt } = run(stageInput(fixture), { now: NOW });

  assert.deepEqual(receipt.escalation, { to_agent: 'encounter-merge', reason: 'row_not_evaluable' });
  assert.equal(receipt.detail.rows_not_evaluable, 2);
  assert.equal(receipt.detail.encounters_included, 1);
  assert.equal(receipt.decision, 'no_overlap');
  assert.equal(receipt.performed, true);
  assert.equal(receipt.wall, null);
});

test('escalation path: a row with no patient id is not evaluable either', () => {
  const fixture = loadFixture('op_ed_pair');
  const rows = fixture.rows.concat([{ patient: '', date: '2026-01-03', type: 'Outpatient', encounter: 'SYNTH-E99' }]);
  const { receipt, output } = run({ rows, cfg: fixture.cfg, mode: fixture.mode }, { now: NOW });

  assert.deepEqual(receipt.escalation, { to_agent: 'encounter-merge', reason: 'row_not_evaluable' });
  assert.equal(receipt.detail.rows_not_evaluable, 1);
  assert.equal(output.includedDecisions.length, 3);
  assert.deepEqual(output.includedDecisions, [true, true, false]);
});

// ---------------------------------------------------------------------------
// Determinism and the forbidden word check
// ---------------------------------------------------------------------------

test('determinism: two runs on the same input give identical JSON', () => {
  const fixture = loadFixture('multi_day_stay');
  const input = stageInput(fixture);
  const first = run(input, { now: NOW });
  const second = run(input, { now: NOW });

  assert.equal(JSON.stringify(first.receipt), JSON.stringify(second.receipt));
  assert.equal(JSON.stringify(first.output), JSON.stringify(second.output));
  assert.equal(first.receipt.input_sha256, second.receipt.input_sha256);
});

test('determinism: the receipt does not depend on the caller clock', () => {
  const fixture = loadFixture('ip_with_outpatient');
  const input = stageInput(fixture);
  const a = run(input, { now: '2026-01-01T00:00:00.000Z' });
  const b = run(input, { now: '2027-06-30T23:59:59.999Z' });
  assert.equal(JSON.stringify(a.receipt), JSON.stringify(b.receipt));
});

test('the serialised receipt never names a person or an approval', () => {
  for (const name of FIXTURES) {
    const fixture = loadFixture(name);
    const { receipt } = run(stageInput(fixture), { now: NOW });
    assert.doesNotMatch(JSON.stringify(receipt), FORBIDDEN, `fixture ${name} receipt carries a forbidden word`);
  }
});

test('the module reports its stage id', () => {
  assert.equal(id, 'overlap');
});
