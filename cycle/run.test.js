// cycle/run.test.js — slice 1 tests from cycle/CHARTER.md.

'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { runCycle, registry } = require('./run.js');
const eligibilityAgent = require('./agents/eligibility.js');
const authorisationAgent = require('./agents/authorisation.js');
const chargeCaptureAgent = require('./agents/charge_capture.js');
const codingAgent = require('./agents/coding.js');
const overlapAgent = require('./agents/overlap.js');
const submissionAgent = require('./agents/submission.js');
const postingAgent = require('./agents/posting.js');
const extractionAgent = require('./agents/extraction.js');
const { parse835 } = require('../x12/parse835.js');
const codes = require('../appeals/codes.json');
const ptpTable = require('../data/ptp-table.json');

const FIXTURES_DIR = path.join(__dirname, '..', 'x12', 'fixtures');
const AGENT_FIXTURES_DIR = path.join(__dirname, 'agents', 'fixtures');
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

test('no receipt has performed true while verify pass is false', () => {
  const active271 = fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'eligibility', 'synthetic-active-coverage.271'), 'utf8');
  const overlapFixture = JSON.parse(fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'overlap', 'ip_with_outpatient.json'), 'utf8'));
  const overlapInput = { rows: overlapFixture.rows, cfg: overlapFixture.cfg, mode: overlapFixture.mode };
  const unbalanced835 = fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'posting', 'synthetic-posting-unbalanced.835'), 'utf8');

  const runs = [
    ...fixtures.map(name => ({ label: name, result: runFixture(name) })),
    { label: 'empty', result: runCycle({ now: NOW }) },
    {
      label: 'all-wired-inputs',
      result: runCycle({
        eligibility271Text: active271,
        overlapInput,
        remit835Text: fs.readFileSync(path.join(FIXTURES_DIR, 'synthetic-cardio-bundling-co97.835'), 'utf8'),
        codes,
        ptpTable,
        sourceId: 'TEST',
        now: NOW
      })
    },
    {
      label: 'unbalanced-and-bad-271',
      result: runCycle({
        eligibility271Text: 'NOT AN X12 FILE',
        remit835Text: unbalanced835,
        codes,
        sourceId: 'TEST',
        now: NOW
      })
    }
  ];

  for (const { label, result } of runs) {
    for (const receipt of result.receipts) {
      assert.ok(
        !(receipt.performed === true && receipt.verify.pass === false),
        `${label}: ${receipt.stage} had performed true while verify.pass was false`
      );
    }
  }
});

test('wired stage eligibility: uses agent receipt unchanged when supplied, no_input when absent', () => {
  const regEntry = registry.find(e => e.id === 'eligibility');
  assert.equal(regEntry.state, 'live');

  const absent = runCycle({ now: NOW });
  const absentReceipt = absent.receipts.find(r => r.stage === 'eligibility');
  assert.equal(absentReceipt.decision, 'no_input');
  assert.equal(absentReceipt.performed, false);

  const raw271 = fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'eligibility', 'synthetic-active-coverage.271'), 'utf8');
  const expected = eligibilityAgent.run(raw271, { now: NOW }).receipt;
  const present = runCycle({ eligibility271Text: raw271, now: NOW });
  const actual = present.receipts.find(r => r.stage === 'eligibility');
  assert.deepEqual(actual, expected);
  assert.equal(actual.decision, 'active_coverage');
  assert.equal(actual.performed, true);

  const rejected271 = fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'eligibility', 'synthetic-rejected-aaa.271'), 'utf8');
  const rejectedExpected = eligibilityAgent.run(rejected271, { now: NOW }).receipt;
  const rejectedActual = runCycle({ eligibility271Text: rejected271, now: NOW }).receipts.find(r => r.stage === 'eligibility');
  assert.deepEqual(rejectedActual, rejectedExpected);
  assert.equal(rejectedActual.escalation.to_agent, 'payer-requery');
});

test('wired stage overlap: uses agent receipt unchanged when supplied, no_input when absent', () => {
  const regEntry = registry.find(e => e.id === 'overlap');
  assert.equal(regEntry.state, 'live');

  const absent = runCycle({ now: NOW });
  const absentReceipt = absent.receipts.find(r => r.stage === 'overlap');
  assert.equal(absentReceipt.decision, 'no_input');
  assert.equal(absentReceipt.performed, false);

  const incomplete = runCycle({ overlapInput: { rows: [] }, now: NOW }).receipts.find(r => r.stage === 'overlap');
  assert.equal(incomplete.decision, 'no_input');
  assert.equal(incomplete.performed, false);

  const fixture = JSON.parse(fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'overlap', 'ip_with_outpatient.json'), 'utf8'));
  const overlapInput = { rows: fixture.rows, cfg: fixture.cfg, mode: fixture.mode };
  const expected = overlapAgent.run(overlapInput, { now: NOW }).receipt;
  const actual = runCycle({ overlapInput, now: NOW }).receipts.find(r => r.stage === 'overlap');
  assert.deepEqual(actual, expected);
  assert.equal(actual.decision, 'overlaps_found');
  assert.equal(actual.performed, true);
});

test('wired stage posting: runs on parsed 835 unchanged when supplied, no_input when absent', () => {
  const regEntry = registry.find(e => e.id === 'posting');
  assert.equal(regEntry.state, 'live');

  const absent = runCycle({ now: NOW });
  const absentReceipt = absent.receipts.find(r => r.stage === 'posting');
  assert.equal(absentReceipt.decision, 'no_input');
  assert.equal(absentReceipt.performed, false);

  const co97Text = fs.readFileSync(path.join(FIXTURES_DIR, 'synthetic-cardio-bundling-co97.835'), 'utf8');
  const expected = postingAgent.run(parse835(co97Text), { now: NOW }).receipt;
  const actual = runCycle({ remit835Text: co97Text, codes, now: NOW }).receipts.find(r => r.stage === 'posting');
  assert.deepEqual(actual, expected);
  assert.equal(actual.decision, 'posted');
  assert.equal(actual.performed, true);

  const unbalancedText = fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'posting', 'synthetic-posting-unbalanced.835'), 'utf8');
  const unbalancedExpected = postingAgent.run(parse835(unbalancedText), { now: NOW }).receipt;
  const unbalancedActual = runCycle({ remit835Text: unbalancedText, codes, now: NOW }).receipts.find(r => r.stage === 'posting');
  assert.deepEqual(unbalancedActual, unbalancedExpected);
  assert.equal(unbalancedActual.decision, 'escalated');
  assert.deepEqual(unbalancedActual.escalation, { to_agent: 'remit-reconcile', reason: 'line_out_of_balance' });
});

test('defect 1 fix: resolution sets performed false and escalates uncited sentences when verify fails', () => {
  const co97 = runFixture('synthetic-cardio-bundling-co97.835');
  const resolution = co97.receipts.find(r => r.stage === 'resolution');
  assert.equal(resolution.verify.check, 'all_sentences_cited');
  assert.equal(resolution.verify.pass, false);
  assert.equal(resolution.performed, false);
  assert.deepEqual(resolution.escalation, {
    to_agent: 'evidence-gather',
    reason: 'uncited_sentences:12'
  });

  const co4 = runFixture('synthetic-cardio-modifier-co4.835');
  const co4Res = co4.receipts.find(r => r.stage === 'resolution');
  assert.equal(co4Res.verify.pass, false);
  assert.equal(co4Res.performed, false);
  assert.deepEqual(co4Res.escalation, {
    to_agent: 'evidence-gather',
    reason: 'uncited_sentences:2'
  });

  const partial = runFixture('synthetic-cardio-partial-payment.835');
  const partialRes = partial.receipts.find(r => r.stage === 'resolution');
  assert.equal(partialRes.decision, 'no_drafts');
  assert.equal(partialRes.performed, false);
  assert.equal(partialRes.verify.pass, false);
  assert.equal(partialRes.escalation, null);
});

test('defect 2 fix: reporting counts walls across all 14 receipts and reports stages_performed', () => {
  const nonLiveCount = registry.filter(e => e.state !== 'live').length;
  assert.ok(nonLiveCount > 0);

  for (const name of fixtures) {
    const { receipts, summary } = runFixture(name);
    const reporting = receipts.find(r => r.stage === 'reporting');
    const expectedWalls = receipts.filter(r => r.wall !== null).length;
    const expectedPerformed = receipts.filter(r => r.performed).length;

    assert.equal(reporting.detail.walls, expectedWalls, name);
    assert.ok(reporting.detail.walls >= nonLiveCount, name);
    assert.equal(reporting.detail.stages_performed, expectedPerformed, name);
    assert.equal(summary.walls, expectedWalls, name);
    assert.equal(summary.stages_performed, expectedPerformed, name);
  }

  const active271 = fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'eligibility', 'synthetic-active-coverage.271'), 'utf8');
  const overlapFixture = JSON.parse(fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'overlap', 'ip_with_outpatient.json'), 'utf8'));
  const overlapInput = { rows: overlapFixture.rows, cfg: overlapFixture.cfg, mode: overlapFixture.mode };
  const co97Text = fs.readFileSync(path.join(FIXTURES_DIR, 'synthetic-cardio-bundling-co97.835'), 'utf8');

  const full = runCycle({
    eligibility271Text: active271,
    overlapInput,
    remit835Text: co97Text,
    codes,
    ptpTable,
    sourceId: 'CLI',
    now: NOW
  });
  const fullReporting = full.receipts.find(r => r.stage === 'reporting');
  assert.equal(fullReporting.detail.walls, full.receipts.filter(r => r.wall !== null).length);
  assert.equal(fullReporting.detail.stages_performed, full.receipts.filter(r => r.performed).length);
  assert.equal(fullReporting.detail.walls, nonLiveCount);

  // Live stage carrying a wall is counted in addition to non-live stage walls.
  const bad271 = runCycle({ eligibility271Text: 'NOT AN X12 FILE', now: NOW });
  const bad271Reporting = bad271.receipts.find(r => r.stage === 'reporting');
  assert.equal(bad271Reporting.detail.walls, nonLiveCount + 1);
  assert.equal(bad271Reporting.detail.stages_performed, bad271.receipts.filter(r => r.performed).length);

  // CLI supports --271 and --overlap flags deterministically.
  const cli = path.join(__dirname, 'cli.js');
  const stdout = execFileSync(
    process.execPath,
    [
      cli,
      path.join('x12', 'fixtures', 'synthetic-cardio-bundling-co97.835'),
      '--271',
      path.join('cycle', 'agents', 'fixtures', 'eligibility', 'synthetic-active-coverage.271'),
      '--overlap',
      path.join('cycle', 'agents', 'fixtures', 'overlap', 'ip_with_outpatient.json')
    ],
    { cwd: path.join(__dirname, '..'), encoding: 'utf8' }
  );
  const child = JSON.parse(stdout);
  assert.equal(child.manifest_sha256, full.manifest_sha256);
});

test('wired stage charge_capture: uses agent receipt unchanged when supplied, no_input when absent', () => {
  const regEntry = registry.find(e => e.id === 'charge_capture');
  assert.equal(regEntry.state, 'live');

  const absent = runCycle({ now: NOW }).receipts.find(r => r.stage === 'charge_capture');
  assert.equal(absent.decision, 'no_input');
  assert.equal(absent.performed, false);
  assert.equal(absent.wall, null);

  const chargeCaptureInput = {
    bulkText: [
      '99213 | Office visit established | 1 | 2026-03-10',
      '93000 | Electrocardiogram complete | 1 | 2026-03-10'
    ].join('\n'),
    chargeMaster: [
      { code: '99213', description: 'Office visit established' },
      { code: '93000', description: 'Electrocardiogram complete' }
    ]
  };
  const expected = chargeCaptureAgent.run(chargeCaptureInput, { now: NOW }).receipt;
  const actual = runCycle({ chargeCaptureInput, now: NOW }).receipts.find(r => r.stage === 'charge_capture');
  assert.deepEqual(actual, expected);
  assert.equal(actual.decision, 'captured');
  assert.equal(actual.performed, true);
});

test('wired stage coding: uses agent receipt unchanged when supplied, no_input when absent', () => {
  const regEntry = registry.find(e => e.id === 'coding');
  assert.equal(regEntry.state, 'live');

  const absent = runCycle({ now: NOW }).receipts.find(r => r.stage === 'coding');
  assert.equal(absent.decision, 'no_input');
  assert.equal(absent.performed, false);
  assert.equal(absent.wall, null);

  const resolvedFixture = JSON.parse(fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'coding', 'resolved_by_modifier.json'), 'utf8'));
  const expected = codingAgent.run(resolvedFixture.input, { now: NOW }).receipt;
  const actual = runCycle({ codingInput: resolvedFixture.input, now: NOW }).receipts.find(r => r.stage === 'coding');
  assert.deepEqual(actual, expected);
  assert.equal(actual.decision, 'coded_clean');
  assert.equal(actual.performed, true);

  const invalidFixture = JSON.parse(fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'coding', 'invalid_code_escalation.json'), 'utf8'));
  const invalidExpected = codingAgent.run(invalidFixture.input, { now: NOW }).receipt;
  const invalidActual = runCycle({ codingInput: invalidFixture.input, now: NOW }).receipts.find(r => r.stage === 'coding');
  assert.deepEqual(invalidActual, invalidExpected);
  assert.equal(invalidActual.escalation.to_agent, 'code-research');
});

test('wired stage extraction: uses agent receipt unchanged when supplied, no_input when absent', () => {
  const regEntry = registry.find(e => e.id === 'extraction');
  assert.equal(regEntry.state, 'live');

  const absent = runCycle({ now: NOW }).receipts.find(r => r.stage === 'extraction');
  assert.equal(absent.decision, 'no_input');
  assert.equal(absent.performed, false);
  assert.equal(absent.wall, null);

  const validInput = JSON.parse(fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'extraction', 'valid_rows.json'), 'utf8'));
  const expected = extractionAgent.run(validInput, { now: NOW }).receipt;
  const actual = runCycle({ extractionInput: validInput, now: NOW }).receipts.find(r => r.stage === 'extraction');
  assert.deepEqual(actual, expected);
  assert.equal(actual.decision, 'rows_valid');
  assert.equal(actual.performed, true);

  const mixedInput = JSON.parse(fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'extraction', 'mixed_batch.json'), 'utf8'));
  const mixedExpected = extractionAgent.run(mixedInput, { now: NOW }).receipt;
  const mixedActual = runCycle({ extractionInput: mixedInput, now: NOW }).receipts.find(r => r.stage === 'extraction');
  assert.deepEqual(mixedActual, mixedExpected);
  assert.equal(mixedActual.escalation.to_agent, 'document-reread');
});

test('one flow: charge_capture feeds coding and scrub when codingInput and claimLinesText are absent', () => {
  const chargeCaptureInput = {
    bulkText: [
      '20610 | Major joint injection | 1 | 2026-03-10',
      '99213 | Office visit established | 1 | 2026-03-10',
      '93000 | Electrocardiogram complete | 1 | 2026-03-10'
    ].join('\n'),
    chargeMaster: [
      { code: '20610', description: 'Major joint injection' },
      { code: '99213', description: 'Office visit established' },
      { code: '93000', description: 'Electrocardiogram complete' }
    ]
  };

  const flowed = runCycle({ chargeCaptureInput, ptpTable, now: NOW });
  const captureReceipt = flowed.receipts.find(r => r.stage === 'charge_capture');
  const codingReceipt = flowed.receipts.find(r => r.stage === 'coding');
  const scrubReceipt = flowed.receipts.find(r => r.stage === 'scrub');

  assert.equal(captureReceipt.performed, true);
  assert.equal(captureReceipt.detail.charges_captured, 3);

  assert.equal(codingReceipt.performed, true);
  assert.equal(codingReceipt.decision, 'pair_conflicts_found');
  assert.equal(codingReceipt.detail.claim_lines, 3);
  assert.equal(codingReceipt.detail.pairs_matched, 1);

  assert.equal(scrubReceipt.performed, true);
  assert.equal(scrubReceipt.detail.lines_parsed, 3);
  assert.equal(scrubReceipt.detail.lines_rejected, 0);

  // Explicit codingInput and claimLinesText take precedence over captured charges.
  const cleanFixture = JSON.parse(fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'coding', 'clean_claim.json'), 'utf8'));
  const explicit = runCycle({
    chargeCaptureInput,
    codingInput: cleanFixture.input,
    claimLinesText: '93306\n93320',
    ptpTable,
    now: NOW
  });
  assert.deepEqual(
    explicit.receipts.find(r => r.stage === 'coding'),
    codingAgent.run(cleanFixture.input, { now: NOW }).receipt
  );
  assert.equal(explicit.receipts.find(r => r.stage === 'scrub').detail.lines_parsed, 2);

  // When charge_capture captures zero charges, coding and scrub stay no_input with wall null.
  const emptyCapture = runCycle({
    chargeCaptureInput: {
      bulkText: '99213 | Office visit | 1 | 2026-03-10',
      chargeMaster: [{ code: '93000', description: 'Electrocardiogram complete' }]
    },
    ptpTable,
    now: NOW
  });
  const noFlowCoding = emptyCapture.receipts.find(r => r.stage === 'coding');
  const noFlowScrub = emptyCapture.receipts.find(r => r.stage === 'scrub');
  assert.equal(noFlowCoding.decision, 'no_input');
  assert.equal(noFlowCoding.performed, false);
  assert.equal(noFlowCoding.wall, null);
  assert.equal(noFlowScrub.decision, 'no_input');
  assert.equal(noFlowScrub.performed, false);
  assert.equal(noFlowScrub.wall, null);

  // CLI supports --coding and --extraction flags deterministically.
  const co97Text = fs.readFileSync(path.join(FIXTURES_DIR, 'synthetic-cardio-bundling-co97.835'), 'utf8');
  const extractionInput = JSON.parse(fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'extraction', 'valid_rows.json'), 'utf8'));
  const directCliMatch = runCycle({
    codingInput: cleanFixture.input,
    extractionInput,
    remit835Text: co97Text,
    codes,
    sourceId: 'CLI',
    now: NOW
  });
  const cli = path.join(__dirname, 'cli.js');
  const stdout = execFileSync(
    process.execPath,
    [
      cli,
      path.join('x12', 'fixtures', 'synthetic-cardio-bundling-co97.835'),
      '--coding',
      path.join('cycle', 'agents', 'fixtures', 'coding', 'clean_claim.json'),
      '--extraction',
      path.join('cycle', 'agents', 'fixtures', 'extraction', 'valid_rows.json')
    ],
    { cwd: path.join(__dirname, '..'), encoding: 'utf8' }
  );
  assert.equal(JSON.parse(stdout).manifest_sha256, directCliMatch.manifest_sha256);
});

test('one case through the cycle', () => {
  const eligibility271Text = fs.readFileSync(
    path.join(AGENT_FIXTURES_DIR, 'eligibility', 'synthetic-active-coverage.271'),
    'utf8'
  );
  const chargeCaptureInput = {
    bulkText: [
      '99213-25 | Office visit established | 1 | 2026-03-10',
      '20610 | Major joint injection | 1 | 2026-03-10',
      '93000 | Electrocardiogram complete | 1 | 2026-03-10',
      '10060 | Incision and drainage simple | 1 | 2026-03-10'
    ].join('\n'),
    chargeMaster: [
      { code: '99213-25', description: 'Office visit established' },
      { code: '20610', description: 'Major joint injection' },
      { code: '93000', description: 'Electrocardiogram complete' },
      { code: '10060', description: 'Incision and drainage simple' }
    ]
  };
  const extractionInput = JSON.parse(
    fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'extraction', 'valid_rows.json'), 'utf8')
  );
  const overlapFixture = JSON.parse(
    fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'overlap', 'ip_with_outpatient.json'), 'utf8')
  );
  const overlapInput = {
    rows: overlapFixture.rows,
    cfg: overlapFixture.cfg,
    mode: overlapFixture.mode
  };
  const remit835Text = fs.readFileSync(
    path.join(FIXTURES_DIR, 'synthetic-cardio-bundling-co97.835'),
    'utf8'
  );

  const cycleInput = {
    eligibility271Text,
    chargeCaptureInput,
    extractionInput,
    overlapInput,
    remit835Text,
    codes,
    ptpTable,
    sourceId: 'TEST',
    now: NOW
  };

  const first = runCycle(cycleInput);
  const second = runCycle(cycleInput);

  assert.equal(first.receipts.length, 14);
  assert.deepEqual(first.receipts.map(r => r.stage), stageIds);

  const performedCount = first.receipts.filter(r => r.performed === true).length;
  assert.ok(performedCount >= 9, `expected at least 9 performed receipts, got ${performedCount}`);

  // Charge capture flowed into coding and scrub without repeating codingInput or claimLinesText.
  assert.equal(first.receipts.find(r => r.stage === 'charge_capture').performed, true);
  assert.equal(first.receipts.find(r => r.stage === 'coding').performed, true);
  assert.equal(first.receipts.find(r => r.stage === 'scrub').performed, true);
  assert.equal(first.receipts.find(r => r.stage === 'extraction').performed, true);

  for (const r of first.receipts) {
    assert.ok(
      !(r.performed === true && r.verify.pass === false),
      `${r.stage} had performed true while verify.pass was false`
    );
    assert.doesNotMatch(JSON.stringify(r), /human|reviewer|biller|approval/i, r.stage);
  }

  assert.equal(first.manifest_sha256, second.manifest_sha256);
  assert.deepEqual(first.receipts, second.receipts);
});

test('wired stage authorisation: uses agent receipt unchanged when supplied, keeps not_run wall when absent', () => {
  const regEntry = registry.find(e => e.id === 'authorisation');
  assert.equal(regEntry.agent, 'cycle/agents/authorisation.js');
  assert.equal(regEntry.state, 'live_reads_supplied_278; needs_feed: payer authorisation feed');
  assert.equal(regEntry.needs_feed, 'payer authorisation feed');

  const absent = runCycle({ now: NOW }).receipts.find(r => r.stage === 'authorisation');
  assert.equal(absent.decision, 'not_run');
  assert.equal(absent.action, 'none');
  assert.equal(absent.performed, false);
  assert.deepEqual(absent.verify, { check: 'stage_not_run', pass: false });
  assert.equal(absent.wall, 'needs_feed: payer authorisation feed');
  assert.equal(absent.escalation, null);

  const certified278 = fs.readFileSync(
    path.join(AGENT_FIXTURES_DIR, 'authorisation', 'synthetic-all-certified.278'),
    'utf8'
  );
  const certifiedInput = {
    responseText: certified278,
    requestedServices: [
      { procedureCode: '99213', units: 2 },
      { procedureCode: '93000', units: 1 }
    ]
  };
  const expected = authorisationAgent.run(certifiedInput, { now: NOW }).receipt;
  const actual = runCycle({ authorisationInput: certifiedInput, now: NOW }).receipts.find(r => r.stage === 'authorisation');
  assert.deepEqual(actual, expected);
  assert.equal(actual.decision, 'all_certified');
  assert.equal(actual.performed, true);
  assert.equal(actual.verify.pass, true);
  assert.equal(actual.wall, null);

  const pended278 = fs.readFileSync(
    path.join(AGENT_FIXTURES_DIR, 'authorisation', 'synthetic-pended.278'),
    'utf8'
  );
  const pendedInput = {
    responseText: pended278,
    requestedServices: [{ procedureCode: '93000', units: 1 }]
  };
  const pendedExpected = authorisationAgent.run(pendedInput, { now: NOW }).receipt;
  const pendedActual = runCycle({ authorisationInput: pendedInput, now: NOW }).receipts.find(r => r.stage === 'authorisation');
  assert.deepEqual(pendedActual, pendedExpected);
  assert.equal(pendedActual.escalation.to_agent, 'follow_up');

  const rejected278 = fs.readFileSync(
    path.join(AGENT_FIXTURES_DIR, 'authorisation', 'synthetic-aaa-rejection.278'),
    'utf8'
  );
  const rejectedInput = {
    responseText: rejected278,
    requestedServices: [{ procedureCode: '93000', units: 1 }]
  };
  const rejectedExpected = authorisationAgent.run(rejectedInput, { now: NOW }).receipt;
  const rejectedActual = runCycle({ authorisationInput: rejectedInput, now: NOW }).receipts.find(r => r.stage === 'authorisation');
  assert.deepEqual(rejectedActual, rejectedExpected);
  assert.equal(rejectedActual.escalation.to_agent, 'resolution');
});

test('wired stage submission: uses agent receipt unchanged when supplied, keeps not_run wall when absent', () => {
  const regEntry = registry.find(e => e.id === 'submission');
  assert.equal(regEntry.agent, 'cycle/agents/submission.js');
  assert.equal(regEntry.state, 'live_builds_837p; needs_feed: clearing house or payer portal');
  assert.equal(regEntry.needs_feed, 'clearing house or payer portal');

  const absent = runCycle({ now: NOW }).receipts.find(r => r.stage === 'submission');
  assert.equal(absent.decision, 'not_run');
  assert.equal(absent.action, 'none');
  assert.equal(absent.performed, false);
  assert.deepEqual(absent.verify, { check: 'stage_not_run', pass: false });
  assert.equal(absent.wall, 'needs_feed: clearing house or payer portal');
  assert.equal(absent.escalation, null);

  const standardClaim = JSON.parse(
    fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'submission', 'synthetic-standard-claim.json'), 'utf8')
  );
  const expected = submissionAgent.run(standardClaim, { now: NOW }).receipt;
  const actual = runCycle({ submissionInput: standardClaim, now: NOW }).receipts.find(r => r.stage === 'submission');
  assert.deepEqual(actual, expected);
  assert.equal(actual.decision, 'file_built');
  assert.equal(actual.performed, true);
  assert.equal(actual.verify.pass, true);
  assert.equal(actual.wall, 'needs_feed: clearing house or payer portal');
  assert.equal(actual.detail.file_sent, false);

  const missingFieldClaim = JSON.parse(
    fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'submission', 'synthetic-missing-field.json'), 'utf8')
  );
  const missingExpected = submissionAgent.run(missingFieldClaim, { now: NOW }).receipt;
  const missingActual = runCycle({ submissionInput: missingFieldClaim, now: NOW }).receipts.find(r => r.stage === 'submission');
  assert.deepEqual(missingActual, missingExpected);
  assert.equal(missingActual.decision, 'build_blocked');
  assert.equal(missingActual.performed, false);
  assert.equal(missingActual.verify.pass, false);
  assert.equal(missingActual.escalation.to_agent, 'scrub');
});

test('wired stages authorisation and submission together in one runCycle call', () => {
  const certified278 = fs.readFileSync(
    path.join(AGENT_FIXTURES_DIR, 'authorisation', 'synthetic-all-certified.278'),
    'utf8'
  );
  const authorisationInput = {
    responseText: certified278,
    requestedServices: [
      { procedureCode: '99213', units: 2 },
      { procedureCode: '93000', units: 1 }
    ]
  };
  const submissionInput = JSON.parse(
    fs.readFileSync(path.join(AGENT_FIXTURES_DIR, 'submission', 'synthetic-standard-claim.json'), 'utf8')
  );
  const remit835Text = fs.readFileSync(
    path.join(FIXTURES_DIR, 'synthetic-cardio-bundling-co97.835'),
    'utf8'
  );

  const expectedAuth = authorisationAgent.run(authorisationInput, { now: NOW }).receipt;
  const expectedSub = submissionAgent.run(submissionInput, { now: NOW }).receipt;

  const cycleInput = {
    authorisationInput,
    submissionInput,
    remit835Text,
    codes,
    sourceId: 'CLI',
    now: NOW
  };

  const first = runCycle(cycleInput);
  const second = runCycle(cycleInput);

  assert.equal(first.receipts.length, 14);
  assert.deepEqual(first.receipts.map(r => r.stage), stageIds);
  assert.deepEqual(first.receipts.find(r => r.stage === 'authorisation'), expectedAuth);
  assert.deepEqual(first.receipts.find(r => r.stage === 'submission'), expectedSub);

  const reporting = first.receipts.find(r => r.stage === 'reporting');
  assert.equal(reporting.detail.walls, first.receipts.filter(r => r.wall !== null).length);
  assert.equal(reporting.detail.stages_performed, first.receipts.filter(r => r.performed).length);

  for (const r of first.receipts) {
    assert.ok(
      !(r.performed === true && r.verify.pass === false),
      `${r.stage} had performed true while verify.pass was false`
    );
    assert.doesNotMatch(JSON.stringify(r), /human|reviewer|biller|approval/i, r.stage);
  }

  assert.equal(first.manifest_sha256, second.manifest_sha256);
  assert.deepEqual(first.receipts, second.receipts);

  // CLI supports --authorisation and --submission flags deterministically.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nimbir-cycle-cli-'));
  const authJsonPath = path.join(tmpDir, 'authorisation-input.json');
  try {
    fs.writeFileSync(authJsonPath, JSON.stringify(authorisationInput), 'utf8');
    const cli = path.join(__dirname, 'cli.js');
    const stdout = execFileSync(
      process.execPath,
      [
        cli,
        path.join('x12', 'fixtures', 'synthetic-cardio-bundling-co97.835'),
        '--authorisation',
        authJsonPath,
        '--submission',
        path.join('cycle', 'agents', 'fixtures', 'submission', 'synthetic-standard-claim.json')
      ],
      { cwd: path.join(__dirname, '..'), encoding: 'utf8' }
    );
    assert.equal(JSON.parse(stdout).manifest_sha256, first.manifest_sha256);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
