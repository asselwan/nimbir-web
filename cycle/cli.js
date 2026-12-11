#!/usr/bin/env node
// cycle/cli.js — node cycle/cli.js <835 file> [claim lines file]
// Prints the receipts of one cycle run as JSON. Fixed `now` so output is
// byte-for-byte reproducible.

'use strict';

const fs = require('fs');
const path = require('path');
const { runCycle } = require('./run.js');

const args = process.argv.slice(2);
if (args.length < 1 || args.length > 2) {
  console.error('usage: node cycle/cli.js <835 file> [claim lines file]');
  process.exit(2);
}

const root = path.join(__dirname, '..');
const remit835Text = fs.readFileSync(path.resolve(root, args[0]), 'utf8');
const claimLinesText = args[1] ? fs.readFileSync(path.resolve(root, args[1]), 'utf8') : undefined;
const codes = require('../appeals/codes.json');
const ptpTable = claimLinesText ? require('../data/ptp-table.json') : undefined;

const result = runCycle({
  claimLinesText,
  remit835Text,
  codes,
  ptpTable,
  sourceId: 'CLI',
  now: '2026-01-01T00:00:00.000Z'
});

process.stdout.write(JSON.stringify(result, null, 2) + '\n');
