#!/usr/bin/env node
// cycle/cli.js — node cycle/cli.js <835 file> [claim lines file] [--271 <271 file>] [--overlap <overlap json file>]
// Prints the receipts of one cycle run as JSON. Fixed `now` so output is
// byte-for-byte reproducible.

'use strict';

const fs = require('fs');
const path = require('path');
const { runCycle } = require('./run.js');

const USAGE = 'usage: node cycle/cli.js <835 file> [claim lines file] [--271 <271 file>] [--overlap <overlap json file>]';
const rawArgs = process.argv.slice(2);
const positional = [];
let eligibilityFile;
let overlapFile;

for (let i = 0; i < rawArgs.length; i++) {
  const arg = rawArgs[i];
  if ((arg === '--271' || arg === '--eligibility') && i + 1 < rawArgs.length) {
    eligibilityFile = rawArgs[++i];
  } else if (arg === '--overlap' && i + 1 < rawArgs.length) {
    overlapFile = rawArgs[++i];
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
let overlapInput;
if (overlapFile) {
  const parsedOverlap = JSON.parse(fs.readFileSync(path.resolve(root, overlapFile), 'utf8'));
  overlapInput = {
    rows: parsedOverlap.rows,
    cfg: parsedOverlap.cfg,
    mode: parsedOverlap.mode
  };
}
const codes = require('../appeals/codes.json');
const ptpTable = claimLinesText ? require('../data/ptp-table.json') : undefined;

const result = runCycle({
  eligibility271Text,
  claimLinesText,
  overlapInput,
  remit835Text,
  codes,
  ptpTable,
  sourceId: 'CLI',
  now: '2026-01-01T00:00:00.000Z'
});

process.stdout.write(JSON.stringify(result, null, 2) + '\n');
