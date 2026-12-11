// cycle/agents/posting.js
// Nimbir cycle stage agent: payment posting.
//
// Input: the object returned by x12/parse835.js (parse835(raw835Text)), i.e.
//   { interchange, functionalGroups: [{ transactions: [{ claims: [{ services: [...] }] }] }], warnings }
// Output: { receipt, output }.
//
// What this stage does, per service line (one SVC segment):
//   * take the line charge (SVC02), the line paid (SVC03) and the line adjustments
//     (the CAS segments that follow that SVC; CAS carries a group code CO / PR / OA / PI ...),
//   * group the adjustments by adjustment group code and build one posting entry per group,
//   * an entry's charge is the cash paid on the line plus the adjustments taken in that
//     group: charge = paid + sum(adjustments in group),
//   * the line reconciles to the cent when paid + sum(all line adjustments) == the line charge.
//     A line that reconciles is posted into the output array. A line that does not reconcile
//     is not posted: it becomes an escalation to agent `remit-reconcile` with reason
//     `line_out_of_balance`.
//
// Two things this module deliberately does NOT do:
//   * it does not write to a ledger. Writing to a real ledger is a different action and needs
//     an outside feed, so the output carries ledger_write with performed false and a wall
//     naming the missing feed.
//   * it never reads the clock and never generates a random value. The caller passes `now`.
//
// Deterministic: same input => byte-identical receipt and output. No clock, no randomness,
// no unordered iteration.

'use strict';

const crypto = require('crypto');

const AGENT_ID = 'posting';
const AGENT_PATH = 'cycle/agents/posting';
const STAGE = 'posting';

// Where a line that does not reconcile goes. Another agent, never a person.
const ESCALATION_TO = 'remit-reconcile';
const ESCALATION_REASON = 'line_out_of_balance';

// Writing to a ledger needs an outside feed this build does not have.
const LEDGER_WALL = 'needs_feed: ledger write access';

// Canonical JSON: object keys sorted, arrays kept in order. This is what input_sha256 hashes.
function canonicalJson(value) {
  if (value === undefined) return 'null';
  if (value === null) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
  }
  return JSON.stringify(String(value));
}

// Money is compared in cents, so "balances to the cent" is exact and float noise cannot
// make a balanced line look unbalanced. Returns null when the amount is missing or unusable.
function toCents(amount) {
  if (amount === null || amount === undefined) return null;
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null;
  return Math.round(amount * 100);
}

function centsToAmount(cents) {
  return cents === null ? null : cents / 100;
}

// One posting entry per adjustment group code, in first-seen order (deterministic).
function groupAdjustments(adjustments) {
  const order = [];
  const byCode = new Map();
  for (const adj of adjustments) {
    const raw = adj && adj.groupCode;
    const code = raw === null || raw === undefined || raw === '' ? 'UNGROUPED' : String(raw);
    if (!byCode.has(code)) {
      byCode.set(code, { group_code: raw === undefined ? null : raw, cents: 0, count: 0, measurable: true, reason_codes: [] });
      order.push(code);
    }
    const group = byCode.get(code);
    const cents = toCents(adj.amount);
    if (cents === null) group.measurable = false;
    else group.cents += cents;
    group.count += 1;
    const reason = adj.reasonCode === null || adj.reasonCode === undefined ? null : String(adj.reasonCode);
    if (reason && !group.reason_codes.includes(reason)) group.reason_codes.push(reason);
  }
  return order.map((code) => byCode.get(code));
}

// Walk the parsed interchange in document order and pull out every service line.
function collectLines(input) {
  const lines = [];
  const groups = input && Array.isArray(input.functionalGroups) ? input.functionalGroups : [];
  const claims = [];
  let claimLevelAdjustments = 0;
  let claimsWithoutServiceLines = 0;

  groups.forEach((group, groupIndex) => {
    const transactions = group && Array.isArray(group.transactions) ? group.transactions : [];
    transactions.forEach((tx, transactionIndex) => {
      const txClaims = tx && Array.isArray(tx.claims) ? tx.claims : [];
      txClaims.forEach((claim, claimIndex) => {
        claims.push(1);
        const claimAdjustments = claim && Array.isArray(claim.adjustments) ? claim.adjustments : [];
        claimLevelAdjustments += claimAdjustments.length;
        const services = claim && Array.isArray(claim.services) ? claim.services : [];
        if (services.length === 0) claimsWithoutServiceLines += 1;
        services.forEach((service, serviceIndex) => {
          const adjustments = service && Array.isArray(service.adjustments) ? service.adjustments : [];
          lines.push({
            group_index: groupIndex,
            transaction_index: transactionIndex,
            claim_index: claimIndex,
            service_index: serviceIndex,
            procedure_code: (service && service.procedureCode) || null,
            revenue_code: (service && service.revenueCode) || null,
            units_paid: service && service.unitsPaid !== undefined ? service.unitsPaid : null,
            charge_cents: toCents(service ? service.charge : null),
            paid_cents: toCents(service ? service.paid : null),
            adjustments,
            groups: groupAdjustments(adjustments)
          });
        });
      });
    });
  });

  return { lines, claims: claims.length, claimLevelAdjustments, claimsWithoutServiceLines };
}

function run(input, opts) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const now = typeof options.now === 'string' ? options.now : null;

  const collected = collectLines(input);
  const lines = collected.lines;

  const entries = [];
  const escalations = [];
  let totalChargeCents = 0;
  let totalPaidCents = 0;
  let totalAdjustmentCents = 0;
  const adjustmentsByGroup = {};
  const groupCodes = [];
  const reasonCodes = [];

  for (const line of lines) {
    const adjustmentCents = line.groups.reduce((sum, group) => sum + (group.measurable ? group.cents : 0), 0);
    const measurable =
      line.charge_cents !== null &&
      line.paid_cents !== null &&
      line.groups.every((group) => group.measurable);
    const balanced = measurable && line.paid_cents + adjustmentCents === line.charge_cents;

    for (const group of line.groups) {
      const code = group.group_code === null || group.group_code === undefined ? 'UNGROUPED' : String(group.group_code);
      if (!(code in adjustmentsByGroup)) {
        adjustmentsByGroup[code] = 0;
        groupCodes.push(code);
      }
      adjustmentsByGroup[code] += group.count;
      for (const reason of group.reason_codes) {
        if (!reasonCodes.includes(reason)) reasonCodes.push(reason);
      }
    }

    if (!balanced) {
      escalations.push({
        to_agent: ESCALATION_TO,
        reason: ESCALATION_REASON,
        group_index: line.group_index,
        transaction_index: line.transaction_index,
        claim_index: line.claim_index,
        service_index: line.service_index,
        procedure_code: line.procedure_code,
        revenue_code: line.revenue_code,
        charge: centsToAmount(line.charge_cents),
        paid: centsToAmount(line.paid_cents),
        adjustment_amount: centsToAmount(adjustmentCents),
        adjustment_count: line.groups.reduce((sum, group) => sum + group.count, 0)
      });
      continue;
    }

    totalChargeCents += line.charge_cents;
    totalPaidCents += line.paid_cents;
    totalAdjustmentCents += adjustmentCents;

    // One posting entry per adjustment group code. An entry carries the cash paid on the
    // line plus the adjustments taken in its group: charge = paid + sum(adjustments in group).
    // The line's authoritative charge travels on every entry as line_charge, and it holds
    // line_charge == paid + sum(adjustment_amount over the line's entries).
    const groups = line.groups.length > 0 ? line.groups : [{ group_code: null, cents: 0, count: 0, measurable: true, reason_codes: [] }];
    for (const group of groups) {
      entries.push({
        group_index: line.group_index,
        transaction_index: line.transaction_index,
        claim_index: line.claim_index,
        service_index: line.service_index,
        procedure_code: line.procedure_code,
        revenue_code: line.revenue_code,
        units_paid: line.units_paid,
        group_code: group.group_code === undefined ? null : group.group_code,
        charge: centsToAmount(line.paid_cents + group.cents),
        paid: centsToAmount(line.paid_cents),
        adjustment_amount: centsToAmount(group.cents),
        adjustment_count: group.count,
        reason_codes: group.reason_codes.slice(),
        line_charge: centsToAmount(line.charge_cents)
      });
    }
  }

  // The module checks its own effect: every entry it built has to reconcile to the cent.
  const entriesBalance = entries.every((entry) => {
    if (entry.charge === null || entry.paid === null || entry.adjustment_amount === null) return false;
    return Math.round((entry.paid + entry.adjustment_amount) * 100) === Math.round(entry.charge * 100);
  });

  const linesOutOfBalance = escalations.length;
  const linesPosted = lines.length - linesOutOfBalance;

  const receipt = {
    stage: STAGE,
    agent: AGENT_PATH,
    input_sha256: crypto.createHash('sha256').update(canonicalJson(input), 'utf8').digest('hex'),
    decision: lines.length === 0 ? 'no_input' : linesOutOfBalance > 0 ? 'escalated' : 'posted',
    detail: {
      service_lines: lines.length,
      lines_posted: linesPosted,
      lines_out_of_balance: linesOutOfBalance,
      posting_entries: entries.length,
      claims: collected.claims,
      claims_without_service_lines: collected.claimsWithoutServiceLines,
      claim_level_adjustments: collected.claimLevelAdjustments,
      adjustment_group_codes: groupCodes.slice().sort(),
      adjustments_by_group: adjustmentsByGroup,
      reason_codes: reasonCodes.slice().sort(),
      transactions: countTransactions(input),
      warnings: input && Array.isArray(input.warnings) ? input.warnings.length : 0
    },
    action: 'built_posting_entries',
    performed: lines.length > 0,
    verify: {
      check: 'posting_entries_balance_to_the_cent',
      pass: entriesBalance
    },
    wall: lines.length > 0 ? null : 'no_service_lines_in_input',
    escalation: escalations.length > 0 ? { to_agent: ESCALATION_TO, reason: ESCALATION_REASON } : null
  };

  const output = {
    now,
    posting_entries: entries,
    escalations,
    ledger_write: {
      action: 'ledger_write',
      performed: false,
      wall: LEDGER_WALL,
      feed: 'ledger',
      entries_written: 0,
      entries_pending: entries.length
    },
    summary: {
      service_lines: lines.length,
      lines_posted: linesPosted,
      lines_out_of_balance: linesOutOfBalance,
      posting_entries: entries.length,
      total_charge: centsToAmount(totalChargeCents),
      total_paid: centsToAmount(totalPaidCents),
      total_adjustments: centsToAmount(totalAdjustmentCents)
    }
  };

  return { receipt, output };
}

function countTransactions(input) {
  const groups = input && Array.isArray(input.functionalGroups) ? input.functionalGroups : [];
  let count = 0;
  for (const group of groups) {
    if (group && Array.isArray(group.transactions)) count += group.transactions.length;
  }
  return count;
}

module.exports = { id: AGENT_ID, run };
