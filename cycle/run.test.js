// cycle/run.test.js — slice 1 tests from cycle/CHARTER.md.

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runCycle, registry } = require('./run.js');
const codes = require('../appeals/codes.json');
const ptpTable = require('../data/ptp-table.json');

const FIXTURES_DIR = path.join(__dirname, '..', 'x12', 'fixtures');
const fixtures = fs.readdirSync(FIXTURES_DIR).filter(name => name.endsWith('.835'));
const NOW = '2026-01-01T00:00:00.000Z';

function runFixture(name) {
  const text = fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
  return runCycle({ remit835Text: text, codes, ptpTable, sourceId: 'TEST', now: NOW });
}

const stageIds = registry.map(entry => entry.id);

test('every fixture yields exactly fourteen receipts in registry order', () => {
  assert.ok(fixtures.length >= 1);
  for (const name of fixtures) {
    const { receipts } = runFixture(name);
    assert.equal(receipts.length, 14, name);
    assert.deepEqual(receipts.map(r => r.stage), stageIds, name);
    for (const receipt of receipts) {
      assert.equal(typeof receipt.input_sha256, 'string', name);
      assert.match(receipt.input_sha256, /^[0-9a-f]{64}$/, name);
    }
  }
});

test('no receipt, serialised, mentions a forbidden queue word', () => {
  const pattern = /human|reviewer|biller|approval/i;
  for (const name of fixtures) {
    for (const receipt of runFixture(name).receipts) {
      const serialised = JSON.stringify(receipt);
      assert.doesNotMatch(serialised, pattern, `${name}: ${receipt.stage}`);
    }
  }
});

test('determinism: same manifest in-process twice and in a fresh child process', () => {
  const text = fs.readFileSync(path.join(FIXTURES_DIR, 'synthetic-cardio-bundling-co97.835'), 'utf8');
  const first = runCycle({ remit835Text: text, codes, sourceId: 'CLI', now: NOW });
  const second = runCycle({ remit835Text: text, codes, sourceId: 'CLI', now: NOW });
  assert.equal(first.manifest_sha256, second.manifest_sha256);
  assert.deepEqual(first.receipts, second.receipts);

  const cli = path.join(__dirname, 'cli.js');
  const stdout = execFileSync(process.execPath, [cli, path.join('x12', 'fixtures', 'synthetic-cardio-bundling-co97.835')], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8'
  });
  const child = JSON.parse(stdout);
  assert.equal(child.manifest_sha256, first.manifest_sha256);
});

test('a live stage never has performed true together with a non-null wall', () => {
  const liveIds = new Set(registry.filter(e => e.state === 'live').map(e => e.id));
  for (const name of fixtures) {
    for (const receipt of runFixture(name).receipts) {
      if (liveIds.has(receipt.stage)) {
        assert.ok(!(receipt.performed && receipt.wall !== null), `${name}: ${receipt.stage}`);
      } else {
        assert.equal(receipt.performed, false, name);
        assert.equal(receipt.decision, 'not_run', name);
        assert.notEqual(receipt.wall, null, name);
      }
    }
  }
});

test('CO-97 drafts a resolution; an unknown CARC escalates to rules-research', () => {
  const co97 = runFixture('synthetic-cardio-bundling-co97.835');
  const resolution = co97.receipts.find(r => r.stage === 'resolution');
  assert.equal(resolution.action, 'drafted');
  assert.ok(resolution.detail.drafts >= 1);

  const knownText = fs.readFileSync(path.join(FIXTURES_DIR, 'synthetic-cardio-bundling-co97.835'), 'utf8');
  const unknownText = knownText.replace(/CAS\*CO\*97\*/g, 'CAS*CO*204*');
  assert.notEqual(unknownText, knownText);
  const unknown = runCycle({ remit835Text: unknownText, codes, ptpTable, sourceId: 'TEST', now: NOW });
  const triage = unknown.receipts.find(r => r.stage === 'denial_triage');
  assert.ok(triage.escalation, 'expected an escalation on denial_triage');
  assert.equal(triage.escalation.to_agent, 'rules-research');
  assert.equal(triage.escalation.reason, 'no_verified_rule_for_carc');
});
