#!/usr/bin/env node
// cycle/cli.js — node cycle/cli.js <835 file> [claim lines file] [--271 <271 file>] [--authorisation <json file>] [--charge-capture <json file>] [--coding <json file>] [--overlap <overlap json file>] [--submission <json file>] [--extraction <json file>]
// Prints the receipts of one cycle run as JSON. Fixed `now` so output is
// byte-for-byte reproducible.

'use strict';

const fs = require('fs');
const path = require('path');
const { runCycle } = require('./run.js');

const USAGE = 'usage: node cycle/cli.js <835 file> [claim lines file] [--271 <271 file>] [--authorisation <json file>] [--charge-capture <json file>] [--coding <json file>] [--overlap <overlap json file>] [--submission <json file>] [--extraction <json file>]';
const rawArgs = process.argv.slice(2);
const positional = [];
let eligibilityFile;
let authorisationFile;
let chargeCaptureFile;
let codingFile;
let overlapFile;
let submissionFile;
let extractionFile;

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if ((arg === '--271' || arg === '--eligibility') && i + 1 < rawArgs.length) {
    eligibilityFile = rawArgs[++i];
  } else if ((arg === '--278' || arg === '--authorisation') && i + 1 < rawArgs.length) {
    authorisationFile = rawArgs[++i];
  } else if (arg === '--charge-capture' && i + 1 < rawArgs.length) {
    chargeCaptureFile = rawArgs[++i];
  } else if (arg === '--coding' && i + 1 < rawArgs.length) {
    codingFile = rawArgs[++i];
  } else if (arg === '--overlap' && i + 1 < rawArgs.length) {
    overlapFile = rawArgs[++i];
  } else if ((arg === '--837p' || arg === '--submission') && i + 1 < rawArgs.length) {
    submissionFile = rawArgs[++i];
  } else if (arg === '--extraction' && i + 1 < rawArgs.length) {
    extractionFile = rawArgs[++i];
  } else if (arg.startsWith('--')) {
    console.error(USAGE);
    process.exit(2);
  } else {
    positional.push(arg);
  }
}

if (positional.length < 1 || positional.length > 2) {
  console.error(USAGE);
  process.exit(2);
}

const root = path.join(__dirname, '..');
const remit835Text = fs.readFileSync(path.resolve(root, positional[0]), 'utf8');
const claimLinesText = positional[1] ? fs.readFileSync(path.resolve(root, positional[1]), 'utf8') : undefined;
const eligibility271Text = eligibilityFile ? fs.readFileSync(path.resolve(root, eligibilityFile), 'utf8') : undefined;

let authorisationInput;
if (authorisationFile) {
  const raw = fs.readFileSync(path.resolve(root, authorisationFile), 'utf8');
  if (raw.trimStart().startsWith('{')) {
    const parsed = JSON.parse(raw);
    const hasDirect =
      parsed.responseText !== undefined ||
      parsed.response278Text !== undefined ||
      parsed.requestedServices !== undefined;
    authorisationInput = !hasDirect && parsed.input && typeof parsed.input === 'object'
      ? parsed.input
      : parsed;
  } else {
    authorisationInput = raw;
  }
}

let chargeCaptureInput;
if (chargeCaptureFile) {
  const parsed = JSON.parse(fs.readFileSync(path.resolve(root, chargeCaptureFile), 'utf8'));
  const src = parsed.bulkText === undefined && parsed.input && typeof parsed.input === 'object' ? parsed.input : parsed;
  chargeCaptureInput = {
    bulkText: src.bulkText,
    chargeMaster: src.chargeMaster
  };
}

let codingInput;
if (codingFile) {
  const parsed = JSON.parse(fs.readFileSync(path.resolve(root, codingFile), 'utf8'));
  const src = parsed.claimLines === undefined && parsed.input && typeof parsed.input === 'object' ? parsed.input : parsed;
  codingInput = src.pairs !== undefined
    ? { claimLines: src.claimLines, pairs: src.pairs }
    : { claimLines: src.claimLines };
}

let overlapInput;
if (overlapFile) {
  const parsedOverlap = JSON.parse(fs.readFileSync(path.resolve(root, overlapFile), 'utf8'));
  overlapInput = {
    rows: parsedOverlap.rows,
    cfg: parsedOverlap.cfg,
    mode: parsedOverlap.mode
  };
}

let submissionInput;
if (submissionFile) {
  const parsed = JSON.parse(fs.readFileSync(path.resolve(root, submissionFile), 'utf8'));
  submissionInput = parsed.claim === undefined && parsed.input && typeof parsed.input === 'object'
    ? parsed.input
    : parsed;
}

let extractionInput;
if (extractionFile) {
  const parsed = JSON.parse(fs.readFileSync(path.resolve(root, extractionFile), 'utf8'));
  const src = parsed.extractedRows === undefined && parsed.input && typeof parsed.input === 'object' ? parsed.input : parsed;
  extractionInput = src.codeTable !== undefined
    ? { extractedRows: src.extractedRows, codeTable: src.codeTable }
    : { extractedRows: src.extractedRows };
}

const codes = require('../appeals/codes.json');
const ptpTable = (claimLinesText || chargeCaptureInput) ? require('../data/ptp-table.json') : undefined;

const result = runCycle({
  eligibility271Text,
  authorisationInput,
  chargeCaptureInput,
  codingInput,
  claimLinesText,
  overlapInput,
  submissionInput,
  remit835Text,
  extractionInput,
  codes,
  ptpTable,
  sourceId: 'CLI',
  now: '2026-01-01T00:00:00.000Z'
});

process.stdout.write(JSON.stringify(result, null, 2) + '\n');
