// cycle/agents/posting.test.js
// node:test coverage for the payment posting stage agent.
//
// Every file in x12/fixtures is run through the agent, plus two synthetic fixtures that
// live beside this file under cycle/agents/fixtures/posting/ (an unbalanced line and a
// line carrying two adjustment group codes). All data is synthetic.

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { parse835 } = require('../../x12/parse835.js');
const posting = require('./posting.js');

const FIXTURE_DIR = path.join(__dirname, '..', '..', 'x12', 'fixtures');
const AGENT_FIXTURE_DIR = path.join(__dirname, 'fixtures', 'posting');
const NOW = '2026-12-11T00:00:00.000Z';

const FORBIDDEN = /human|reviewer|biller|approval/i;

function x12Fixtures() {
  return fs
    .readdirSync(FIXTURE_DIR)
    .filter((name) => name.endsWith('.835'))
    .sort()
    .map((name) => ({ name, path: path.join(FIXTURE_DIR, name) }));
}

function agentFixtures() {
  return fs
    .readdirSync(AGENT_FIXTURE_DIR)
    .filter((name) => name.endsWith('.835'))
    .sort()
    .map((name) => ({ name, path: path.join(AGENT_FIXTURE_DIR, name) }));
}

function read835(file) {
  return fs.readFileSync(file, 'utf8');
}

// The canonical JSON the agent hashes: object keys sorted, arrays kept in order.
function canonicalJson(value) {
  if (value === undefined || value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

test('the agent exports the shape cycle/run.js expects', () => {
  assert.strictEqual(posting.id, 'posting');
  assert.strictEqual(typeof posting.run, 'function');
});

test('every x12 fixture runs and posts balanced service lines', () => {
  const fixtures = x12Fixtures();
  assert.ok(fixtures.length >= 8, 'expected the shipped x12 fixtures to be present');
  for (const fixture of fixtures) {
    const input = parse835(read835(fixture.path));
    const { receipt, output } = posting.run(input, { now: NOW });

    assert.strictEqual(receipt.stage, 'posting', fixture.name);
    assert.strictEqual(receipt.agent, 'cycle/agents/posting', fixture.name);
    assert.strictEqual(receipt.action, 'built_posting_entries', fixture.name);
    assert.strictEqual(receipt.performed, true, fixture.name);
    assert.strictEqual(receipt.wall, null, fixture.name);
    assert.strictEqual(receipt.escalation, null, fixture.name);
    assert.strictEqual(receipt.verify.check, 'posting_entries_balance_to_the_cent', fixture.name);
    assert.strictEqual(receipt.verify.pass, true, fixture.name);
    assert.strictEqual(receipt.decision, 'posted', fixture.name);
    assert.ok(receipt.detail.service_lines > 0, fixture.name);
    assert.strictEqual(receipt.detail.lines_posted, receipt.detail.service_lines, fixture.name);
    assert.strictEqual(receipt.detail.lines_out_of_balance, 0, fixture.name);
    assert.strictEqual(receipt.detail.posting_entries, output.posting_entries.length, fixture.name);

    // Every entry reconciles: charge == paid + the adjustments in its group.
    for (const entry of output.posting_entries) {
      assert.strictEqual(
        Math.round((entry.paid + entry.adjustment_amount) * 100),
        Math.round(entry.charge * 100),
        `${fixture.name}: entry does not balance`
      );
    }
  }
});

test('a paid line with no adjustment posts one entry of the paid amount', () => {
  const fixture = x12Fixtures().find((f) => f.name === 'synthetic-cardio-paid-eval.835');
  const { receipt, output } = posting.run(parse835(read835(fixture.path)), { now: NOW });

  assert.strictEqual(receipt.detail.service_lines, 1);
  assert.strictEqual(output.posting_entries.length, 1);
  const entry = output.posting_entries[0];
  assert.strictEqual(entry.procedure_code, '99214');
  assert.strictEqual(entry.group_code, null);
  assert.strictEqual(entry.charge, 150);
  assert.strictEqual(entry.paid, 150);
  assert.strictEqual(entry.adjustment_amount, 0);
  assert.strictEqual(entry.adjustment_count, 0);
  assert.strictEqual(entry.line_charge, 150);
});

test('a contractual write-off posts one entry per adjustment group code', () => {
  const fixture = x12Fixtures().find((f) => f.name === 'synthetic-cardio-partial-payment.835');
  const { receipt, output } = posting.run(parse835(read835(fixture.path)), { now: NOW });

  assert.strictEqual(output.posting_entries.length, 1);
  const entry = output.posting_entries[0];
  assert.strictEqual(entry.procedure_code, '93017');
  assert.strictEqual(entry.group_code, 'CO');
  assert.strictEqual(entry.charge, 220); // paid 150 + the CO-45 write-off 70
  assert.strictEqual(entry.paid, 150);
  assert.strictEqual(entry.adjustment_amount, 70);
  assert.strictEqual(entry.adjustment_count, 1);
  assert.deepStrictEqual(entry.reason_codes, ['45']);
  assert.strictEqual(entry.line_charge, 220);
  assert.deepStrictEqual(receipt.detail.adjustment_group_codes, ['CO']);
});

test('a line carrying two adjustment group codes posts one entry per group', () => {
  const fixture = agentFixtures().find((f) => f.name === 'synthetic-posting-multi-group.835');
  const { receipt, output } = posting.run(parse835(read835(fixture.path)), { now: NOW });

  assert.strictEqual(receipt.decision, 'posted');
  assert.strictEqual(receipt.detail.lines_out_of_balance, 0);
  assert.strictEqual(output.posting_entries.length, 2);

  const co = output.posting_entries.find((e) => e.group_code === 'CO');
  const pr = output.posting_entries.find((e) => e.group_code === 'PR');
  assert.strictEqual(co.charge, 200); // paid 150 + the CO-45 write-off 50
  assert.strictEqual(pr.charge, 170); // paid 150 + the PR-1 deductible 20
  assert.strictEqual(co.adjustment_amount, 50);
  assert.strictEqual(pr.adjustment_amount, 20);

  // The line's charge stays the sum of the cash and every adjustment on the line.
  const adjustments = output.posting_entries.reduce((sum, e) => sum + e.adjustment_amount, 0);
  assert.strictEqual(Math.round((150 + adjustments) * 100), Math.round(220 * 100));
  for (const entry of output.posting_entries) assert.strictEqual(entry.line_charge, 220);
});

test('a line that does not balance escalates to remit-reconcile and is not posted', () => {
  const fixture = agentFixtures().find((f) => f.name === 'synthetic-posting-unbalanced.835');
  const { receipt, output } = posting.run(parse835(read835(fixture.path)), { now: NOW });

  assert.strictEqual(receipt.decision, 'escalated');
  assert.deepStrictEqual(receipt.escalation, { to_agent: 'remit-reconcile', reason: 'line_out_of_balance' });
  assert.strictEqual(receipt.detail.lines_out_of_balance, 1);
  assert.strictEqual(receipt.detail.lines_posted, 1);

  // The unbalanced line is not in the posted array; the balanced one is.
  assert.strictEqual(output.posting_entries.length, 1);
  assert.strictEqual(output.posting_entries[0].procedure_code, '99214');
  assert.ok(!output.posting_entries.some((e) => e.procedure_code === '93017'));

  assert.strictEqual(output.escalations.length, 1);
  const escalation = output.escalations[0];
  assert.strictEqual(escalation.to_agent, 'remit-reconcile');
  assert.strictEqual(escalation.reason, 'line_out_of_balance');
  assert.strictEqual(escalation.procedure_code, '93017');
  assert.strictEqual(escalation.charge, 100);
  assert.strictEqual(escalation.paid, 60);
  assert.strictEqual(escalation.adjustment_amount, 30);
});

test('the output carries the ledger write as an action this module does not perform', () => {
  const fixture = x12Fixtures()[0];
  const { output } = posting.run(parse835(read835(fixture.path)), { now: NOW });

  assert.strictEqual(output.ledger_write.performed, false);
  assert.strictEqual(output.ledger_write.action, 'ledger_write');
  assert.strictEqual(output.ledger_write.wall, 'needs_feed: ledger write access');
  assert.strictEqual(output.ledger_write.entries_written, 0);
  assert.strictEqual(output.ledger_write.entries_pending, output.posting_entries.length);
});

test('input_sha256 is the sha256 of the canonical input JSON', () => {
  const fixture = x12Fixtures()[0];
  const input = parse835(read835(fixture.path));
  const { receipt } = posting.run(input, { now: NOW });

  assert.strictEqual(receipt.input_sha256, sha256(canonicalJson(input)));
  assert.match(receipt.input_sha256, /^[0-9a-f]{64}$/);
});

test('two runs on the same input give identical JSON', () => {
  for (const fixture of x12Fixtures().concat(agentFixtures())) {
    const input = parse835(read835(fixture.path));
    const first = posting.run(input, { now: NOW });
    const second = posting.run(input, { now: NOW });
    assert.strictEqual(JSON.stringify(first.receipt), JSON.stringify(second.receipt), fixture.name);
    assert.strictEqual(JSON.stringify(first.output), JSON.stringify(second.output), fixture.name);
  }
});

test('the receipt does not change when the caller passes a different clock', () => {
  const fixture = x12Fixtures()[0];
  const input = parse835(read835(fixture.path));
  const first = posting.run(input, { now: NOW });
  const second = posting.run(input, { now: '2026-12-31T23:59:59.000Z' });
  assert.strictEqual(JSON.stringify(first.receipt), JSON.stringify(second.receipt));
});

test('the serialised receipt carries no forbidden word', () => {
  for (const fixture of x12Fixtures().concat(agentFixtures())) {
    const { receipt } = posting.run(parse835(read835(fixture.path)), { now: NOW });
    const serialised = JSON.stringify(receipt);
    assert.ok(!FORBIDDEN.test(serialised), `${fixture.name}: forbidden word in receipt`);
    assert.ok(!FORBIDDEN.test(JSON.stringify(receipt.detail)), `${fixture.name}: forbidden word in detail`);
  }
});

test('no receipt or output carries a patient, member or claim identifier', () => {
  for (const fixture of x12Fixtures().concat(agentFixtures())) {
    const { receipt, output } = posting.run(parse835(read835(fixture.path)), { now: NOW });
    const serialised = JSON.stringify({ receipt, output });
    const input = parse835(read835(fixture.path));
    const identifiers = [];
    for (const group of input.functionalGroups) {
      for (const tx of group.transactions) {
        for (const claim of tx.claims) {
          if (claim.patientControlNumber) identifiers.push(claim.patientControlNumber);
          if (claim.payerClaimControlNumber) identifiers.push(claim.payerClaimControlNumber);
          if (claim.patient && claim.patient.id) identifiers.push(claim.patient.id);
          if (claim.patient && claim.patient.lastOrOrgName) identifiers.push(claim.patient.lastOrOrgName);
        }
      }
    }
    assert.ok(identifiers.length > 0, `${fixture.name}: expected identifiers to check against`);
    for (const identifier of identifiers) {
      assert.ok(!serialised.includes(identifier), `${fixture.name}: identifier ${identifier} leaked`);
    }
  }
});
