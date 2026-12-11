'use strict';

const crypto = require('node:crypto');

const STAGE_ID = 'eligibility';
const AGENT_NAME = 'cycle/agents/eligibility';
const PAYER_FEED_WALL = 'needs_feed: payer eligibility feed';

const ACTIVE_EB_CODES = new Set(['1', '2', '3', '4']);
const INACTIVE_EB_CODES = new Set(['6', '7', '8']);

const HL_TO_LOOP_2100 = {
  '20': '2100A',
  '21': '2100B',
  '22': '2100C',
  '23': '2100D',
};

const HL_TO_LOOP_2110 = {
  '22': '2110C',
  '23': '2110D',
};

function canonicalJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const items = value.map((item) => (item === undefined ? 'null' : canonicalJson(item)));
    return '[' + items.join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  const pairs = [];
  for (const key of keys) {
    if (value[key] === undefined) continue;
    pairs.push(JSON.stringify(key) + ':' + canonicalJson(value[key]));
  }
  return '{' + pairs.join(',') + '}';
}

function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function toAmount(value) {
  if (value === undefined || value === null || value === '') return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : null;
}

function toExactInt(value) {
  if (value === undefined || value === null) return null;
  const trimmed = String(value).trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

function splitRepetition(value, repetitionSep, elementSep) {
  if (value === undefined || value === null || value === '') return [];
  const raw = String(value);
  if (repetitionSep && repetitionSep !== elementSep && repetitionSep !== 'U') {
    return raw.split(repetitionSep).map((s) => s.trim()).filter(Boolean);
  }
  const trimmed = raw.trim();
  return trimmed ? [trimmed] : [];
}

function sortedUnique(list) {
  return Array.from(new Set(list)).sort();
}

function uniqueInOrder(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function extractRawText(input) {
  if (typeof input === 'string') return input;
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    for (const key of ['rawText', 'x12Text', 'eligibility271Text', 'response271Text', 'text', 'raw']) {
      if (typeof input[key] === 'string') return input[key];
    }
  }
  return null;
}

function parseISA(rawText) {
  const text = String(rawText).replace(/^\uFEFF/, '').replace(/^[\r\n]+/, '');
  if (text.length < 20 || text.slice(0, 3) !== 'ISA') {
    return { ok: false, error: 'missing_isa_segment' };
  }
  const elementSep = text[3];
  if (!elementSep) {
    return { ok: false, error: 'missing_element_separator' };
  }
  let pos = 4;
  const isaElements = ['ISA'];
  for (let i = 0; i < 15; i++) {
    const next = text.indexOf(elementSep, pos);
    if (next === -1) {
      return { ok: false, error: 'malformed_isa_segment' };
    }
    isaElements.push(text.slice(pos, next));
    pos = next + 1;
  }
  const componentSep = text[pos];
  const segmentTerm = text[pos + 1];
  if (!componentSep || !segmentTerm) {
    return { ok: false, error: 'malformed_isa_delimiters' };
  }
  isaElements.push(componentSep);
  return {
    ok: true,
    isaElements,
    elementSep,
    componentSep,
    repetitionSep: isaElements[11] || null,
    segmentTerm,
    body: text.slice(pos + 2),
  };
}

function parse271(rawText) {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return {
      parsed: false,
      error: 'empty_input',
      isa: null,
      functionalGroups: [],
      transactions: [],
      seCountMatched: false,
      warnings: [],
    };
  }

  const isaParsed = parseISA(rawText);
  if (!isaParsed.ok) {
    return {
      parsed: false,
      error: isaParsed.error,
      isa: null,
      functionalGroups: [],
      transactions: [],
      seCountMatched: false,
      warnings: [],
    };
  }

  const { isaElements, elementSep, componentSep, repetitionSep, segmentTerm, body } = isaParsed;
  const isa = {
    senderIdQualifier: isaElements[5] || null,
    senderId: isaElements[6] ? isaElements[6].trim() : null,
    receiverIdQualifier: isaElements[7] || null,
    receiverId: isaElements[8] ? isaElements[8].trim() : null,
    date: isaElements[9] || null,
    time: isaElements[10] || null,
    repetitionSeparator: repetitionSep,
    versionNumber: isaElements[12] || null,
    controlNumber: isaElements[13] || null,
    usageIndicator: isaElements[15] || null,
    elementSeparator: elementSep,
    componentSeparator: componentSep,
    segmentTerminator: segmentTerm,
  };

  const segments = [isaElements];
  for (const rawSeg of body.split(segmentTerm)) {
    const trimmed = rawSeg.replace(/^[\r\n]+/, '').replace(/[\r\n]+$/, '');
    if (!trimmed) continue;
    segments.push(trimmed.split(elementSep));
  }

  const warnings = [];
  const functionalGroups = [];
  const transactions = [];

  let currentGroup = null;
  let currentTx = null;
  let currentSegmentCount = 0;
  let currentHlLevel = null;
  let currentLoop2100 = null;
  let currentLoop2110 = null;
  let inLoop2120 = false;
  let skippingNon271 = false;

  for (let i = 1; i < segments.length; i++) {
    const seg = segments[i];
    const segId = seg[0];

    if (skippingNon271) {
      if (segId === 'SE') {
        skippingNon271 = false;
      }
      continue;
    }

    if (currentTx && segId !== 'SE') {
      currentSegmentCount += 1;
    }

    switch (segId) {
      case 'GS': {
        currentGroup = {
          functionalIdCode: seg[1] || null,
          senderCode: seg[2] || null,
          receiverCode: seg[3] || null,
          date: seg[4] || null,
          time: seg[5] || null,
          controlNumber: seg[6] || null,
          agencyCode: seg[7] || null,
          versionCode: seg[8] || null,
        };
        functionalGroups.push(currentGroup);
        break;
      }
      case 'GE': {
        currentGroup = null;
        break;
      }
      case 'ST': {
        if (seg[1] !== '271') {
          warnings.push(`skipped_non_271_transaction:${seg[1] || 'unknown'}`);
          skippingNon271 = true;
          break;
        }
        currentSegmentCount = 1;
        currentHlLevel = null;
        currentLoop2100 = null;
        currentLoop2110 = null;
        inLoop2120 = false;
        currentTx = {
          st: {
            transactionSetId: seg[1],
            controlNumber: seg[2] || null,
            implementationRef: seg[3] || null,
          },
          gs: currentGroup,
          bht: null,
          se: {
            declaredSegmentCount: null,
            actualSegmentCount: 1,
            controlNumber: null,
            controlNumberMatched: false,
            countMatched: false,
          },
          loops2100: [],
          loops2110: [],
          ebSegments: [],
          aaaSegments: [],
        };
        transactions.push(currentTx);
        break;
      }
      case 'SE': {
        if (!currentTx) break;
        currentSegmentCount += 1;
        const declaredCount = toExactInt(seg[1]);
        const seControl = seg[2] || null;
        currentTx.se = {
          declaredSegmentCount: declaredCount,
          actualSegmentCount: currentSegmentCount,
          controlNumber: seControl,
          controlNumberMatched: Boolean(currentTx.st.controlNumber) && seControl === currentTx.st.controlNumber,
          countMatched: declaredCount !== null && declaredCount === currentSegmentCount,
        };
        currentTx = null;
        currentSegmentCount = 0;
        currentHlLevel = null;
        currentLoop2100 = null;
        currentLoop2110 = null;
        inLoop2120 = false;
        break;
      }
      case 'BHT': {
        if (!currentTx) break;
        currentTx.bht = {
          hierarchicalStructureCode: seg[1] || null,
          transactionSetPurposeCode: seg[2] || null,
          referenceId: seg[3] || null,
          date: seg[4] || null,
          time: seg[5] || null,
          transactionTypeCode: seg[6] || null,
        };
        break;
      }
      case 'HL': {
        if (!currentTx) break;
        currentHlLevel = seg[3] || null;
        currentLoop2100 = null;
        currentLoop2110 = null;
        inLoop2120 = false;
        break;
      }
      case 'LS': {
        if (!currentTx) break;
        if (seg[1] === '2120') {
          inLoop2120 = true;
        }
        break;
      }
      case 'LE': {
        if (!currentTx) break;
        inLoop2120 = false;
        break;
      }
      case 'NM1': {
        if (!currentTx) break;
        const party = {
          entityIdentifierCode: seg[1] || null,
          entityTypeQualifier: seg[2] || null,
          lastOrOrgName: seg[3] || null,
          firstName: seg[4] || null,
          middleName: seg[5] || null,
          idCodeQualifier: seg[8] || null,
          idCode: seg[9] || null,
        };
        if (inLoop2120 && currentLoop2110) {
          currentLoop2110.relatedEntities.push(party);
          break;
        }
        const loopId = HL_TO_LOOP_2100[currentHlLevel] || '2100';
        currentLoop2100 = {
          loopId,
          hlLevelCode: currentHlLevel,
          ...party,
          refs: [],
          dates: [],
          demographics: null,
          address: null,
          aaa: [],
        };
        currentTx.loops2100.push(currentLoop2100);
        currentLoop2110 = null;
        break;
      }
      case 'EB': {
        if (!currentTx) break;
        inLoop2120 = false;
        const eb = {
          benefitInformationCode: seg[1] || null,
          coverageLevelCode: seg[2] || null,
          serviceTypeCodes: splitRepetition(seg[3], repetitionSep, elementSep),
          insuranceTypeCode: seg[4] || null,
          planCoverageDescription: seg[5] || null,
          timePeriodQualifier: seg[6] || null,
          monetaryAmount: toAmount(seg[7]),
          percentage: toAmount(seg[8]),
          quantityQualifier: seg[9] || null,
          quantity: toAmount(seg[10]),
          authorizationIndicator: seg[11] || null,
          inPlanNetworkIndicator: seg[12] || null,
          procedureIdentifier: seg[13] || null,
        };
        const loopId = HL_TO_LOOP_2110[currentHlLevel] || '2110C';
        currentLoop2110 = {
          loopId,
          hlLevelCode: currentHlLevel,
          eb,
          dates: [],
          refs: [],
          messages: [],
          hsd: [],
          aaa: [],
          relatedEntities: [],
        };
        currentTx.loops2110.push(currentLoop2110);
        currentTx.ebSegments.push(eb);
        break;
      }
      case 'AAA': {
        if (!currentTx) break;
        const loopContext = currentLoop2110
          ? currentLoop2110.loopId
          : currentLoop2100
            ? currentLoop2100.loopId
            : currentHlLevel
              ? `2000_${currentHlLevel}`
              : 'header';
        const aaa = {
          loopId: loopContext,
          validRequestIndicator: seg[1] || null,
          agencyQualifierCode: seg[2] || null,
          rejectReasonCode: seg[3] || null,
          followUpActionCode: seg[4] || null,
        };
        currentTx.aaaSegments.push(aaa);
        if (currentLoop2110) {
          currentLoop2110.aaa.push(aaa);
        } else if (currentLoop2100) {
          currentLoop2100.aaa.push(aaa);
        }
        break;
      }
      case 'DTP': {
        if (!currentTx) break;
        const dtp = {
          qualifier: seg[1] || null,
          formatQualifier: seg[2] || null,
          value: seg[3] || null,
        };
        if (currentLoop2110) currentLoop2110.dates.push(dtp);
        else if (currentLoop2100) currentLoop2100.dates.push(dtp);
        break;
      }
      case 'REF': {
        if (!currentTx) break;
        const ref = {
          qualifier: seg[1] || null,
          id: seg[2] || null,
          description: seg[3] || null,
        };
        if (currentLoop2110) currentLoop2110.refs.push(ref);
        else if (currentLoop2100) currentLoop2100.refs.push(ref);
        break;
      }
      case 'MSG': {
        if (!currentTx) break;
        if (currentLoop2110 && seg[1]) {
          currentLoop2110.messages.push(seg[1]);
        }
        break;
      }
      case 'HSD': {
        if (!currentTx) break;
        if (currentLoop2110) {
          currentLoop2110.hsd.push({
            quantityQualifier: seg[1] || null,
            quantity: toAmount(seg[2]),
            unitCode: seg[3] || null,
            timePeriodQualifier: seg[5] || null,
            numberOfPeriods: toAmount(seg[6]),
          });
        }
        break;
      }
      case 'DMG': {
        if (!currentTx || !currentLoop2100) break;
        currentLoop2100.demographics = {
          dateFormat: seg[1] || null,
          birthDate: seg[2] || null,
          genderCode: seg[3] || null,
        };
        break;
      }
      case 'N3': {
        if (!currentTx || !currentLoop2100 || inLoop2120) break;
        currentLoop2100.address = currentLoop2100.address || {};
        currentLoop2100.address.line1 = seg[1] || null;
        if (seg[2]) currentLoop2100.address.line2 = seg[2];
        break;
      }
      case 'N4': {
        if (!currentTx || !currentLoop2100 || inLoop2120) break;
        currentLoop2100.address = currentLoop2100.address || {};
        currentLoop2100.address.city = seg[1] || null;
        currentLoop2100.address.state = seg[2] || null;
        currentLoop2100.address.postalCode = seg[3] || null;
        break;
      }
      case 'IEA':
      case 'TRN':
      case 'PER':
      case 'PRV':
      case 'INS':
      case 'HI':
      case 'MPI':
      case 'III':
        break;
      default:
        warnings.push(`unhandled_segment:${segId}`);
    }
  }

  if (currentTx) {
    // Reached EOF without closing SE segment.
    currentTx.se.actualSegmentCount = currentSegmentCount;
    currentTx.se.countMatched = false;
    currentTx.se.controlNumberMatched = false;
  }

  const parsed = functionalGroups.length > 0 && transactions.length > 0;
  const seCountMatched =
    parsed &&
    transactions.every((tx) => tx.se && tx.se.countMatched && tx.se.controlNumberMatched);

  return {
    parsed,
    error: parsed ? null : (functionalGroups.length === 0 ? 'missing_gs_segment' : 'missing_st_271_segment'),
    isa,
    functionalGroups,
    transactions,
    seCountMatched,
    warnings,
  };
}

function decideCoverage(parsedResult) {
  const allLoops2100 = [];
  const allLoops2110 = [];
  const allEb = [];
  const allAaa = [];

  for (const tx of parsedResult.transactions) {
    allLoops2100.push(...tx.loops2100);
    allLoops2110.push(...tx.loops2110);
    allEb.push(...tx.ebSegments);
    allAaa.push(...tx.aaaSegments);
  }

  const aaaRejections = allAaa.filter(
    (aaa) => aaa.validRequestIndicator === 'N' || Boolean(aaa.rejectReasonCode)
  );
  const rejectReasonCodes = uniqueInOrder(
    aaaRejections.map((a) => a.rejectReasonCode).filter(Boolean)
  );

  let decision = 'coverage_unclear';
  let escalation = null;

  if (!parsedResult.parsed) {
    decision = 'coverage_unclear';
    escalation = {
      to_agent: 'payer-requery',
      reason: 'parse_failed',
    };
  } else if (aaaRejections.length > 0) {
    decision = 'coverage_unclear';
    escalation = {
      to_agent: 'payer-requery',
      reason: rejectReasonCodes.length > 0 ? rejectReasonCodes.join(',') : 'aaa_rejection',
    };
  } else if (allEb.length === 0) {
    decision = 'coverage_unclear';
    escalation = {
      to_agent: 'payer-requery',
      reason: 'no_benefit_segment',
    };
  } else if (!parsedResult.seCountMatched) {
    decision = 'coverage_unclear';
    escalation = {
      to_agent: 'payer-requery',
      reason: 'se_segment_count_mismatch',
    };
  } else {
    const hasActive = allEb.some((eb) => ACTIVE_EB_CODES.has(eb.benefitInformationCode));
    const hasInactive = allEb.some((eb) => INACTIVE_EB_CODES.has(eb.benefitInformationCode));
    const hasActivePlan30 = allEb.some(
      (eb) => ACTIVE_EB_CODES.has(eb.benefitInformationCode) && eb.serviceTypeCodes.includes('30')
    );
    const hasInactivePlan30 = allEb.some(
      (eb) => INACTIVE_EB_CODES.has(eb.benefitInformationCode) && eb.serviceTypeCodes.includes('30')
    );

    if (hasActivePlan30 && hasInactivePlan30) {
      decision = 'coverage_unclear';
      escalation = {
        to_agent: 'payer-requery',
        reason: 'conflicting_coverage_status',
      };
    } else if ((hasActive && !hasInactive) || (hasActivePlan30 && !hasInactivePlan30)) {
      decision = 'active_coverage';
      escalation = null;
    } else if (hasInactive && !hasActive) {
      decision = 'inactive_coverage';
      escalation = null;
    } else {
      decision = 'coverage_unclear';
      escalation = {
        to_agent: 'payer-requery',
        reason: 'coverage_unclear',
      };
    }
  }

  const benefits = [];
  const deductibles = [];
  const copays = [];

  if (decision === 'active_coverage') {
    for (const eb of allEb) {
      for (const serviceTypeCode of eb.serviceTypeCodes) {
        benefits.push({
          service_type_code: serviceTypeCode,
          benefit_information_code: eb.benefitInformationCode,
          coverage_level_code: eb.coverageLevelCode,
          time_period_qualifier: eb.timePeriodQualifier,
          amount: eb.monetaryAmount,
          percent: eb.percentage,
          in_plan_network: eb.inPlanNetworkIndicator,
        });
      }
      if (eb.benefitInformationCode === 'C' && eb.monetaryAmount !== null) {
        deductibles.push({
          amount: eb.monetaryAmount,
          service_type_codes: eb.serviceTypeCodes.slice(),
          coverage_level_code: eb.coverageLevelCode,
          time_period_qualifier: eb.timePeriodQualifier,
          in_plan_network: eb.inPlanNetworkIndicator,
        });
      }
      if (eb.benefitInformationCode === 'B' && eb.monetaryAmount !== null) {
        copays.push({
          amount: eb.monetaryAmount,
          service_type_codes: eb.serviceTypeCodes.slice(),
          coverage_level_code: eb.coverageLevelCode,
          time_period_qualifier: eb.timePeriodQualifier,
          in_plan_network: eb.inPlanNetworkIndicator,
        });
      }
    }
  }

  return {
    decision,
    escalation,
    allLoops2100,
    allLoops2110,
    allEb,
    aaaRejections,
    rejectReasonCodes,
    benefits,
    deductibles,
    copays,
  };
}

function run(input, opts) {
  const inputSha256 = sha256Hex(canonicalJson(input === undefined ? null : input));
  const rawText = extractRawText(input);
  const now = opts && typeof opts.now === 'string' ? opts.now : null;

  const parsedResult = parse271(rawText);
  const evaluated = decideCoverage(parsedResult);

  const performed = Boolean(parsedResult.parsed && parsedResult.seCountMatched);
  const seDeclaredCounts = parsedResult.transactions.map((tx) => tx.se.declaredSegmentCount);
  const seDeclaredTotal =
    seDeclaredCounts.length > 0 && seDeclaredCounts.every((c) => c !== null)
      ? seDeclaredCounts.reduce((acc, n) => acc + n, 0)
      : null;
  const actualSegmentTotal = parsedResult.transactions.reduce(
    (acc, tx) => acc + (tx.se ? tx.se.actualSegmentCount : 0),
    0
  );

  const receipt = {
    stage: STAGE_ID,
    agent: AGENT_NAME,
    input_sha256: inputSha256,
    decision: evaluated.decision,
    detail: {
      parsed: parsedResult.parsed,
      se_count_matched: parsedResult.seCountMatched,
      se_declared_count: seDeclaredTotal,
      actual_segment_count: actualSegmentTotal,
      loop_2100_count: evaluated.allLoops2100.length,
      loop_2110_count: evaluated.allLoops2110.length,
      eb_count: evaluated.allEb.length,
      aaa_count: evaluated.aaaRejections.length,
      benefit_information_codes: sortedUnique(
        evaluated.allEb.map((e) => e.benefitInformationCode).filter(Boolean)
      ),
      service_type_codes: sortedUnique(
        evaluated.allEb.flatMap((e) => e.serviceTypeCodes).filter(Boolean)
      ),
      aaa_reject_reason_codes: evaluated.rejectReasonCodes,
      deductible_count: evaluated.deductibles.length,
      copay_count: evaluated.copays.length,
    },
    action: 'read_eligibility_response',
    performed,
    verify: {
      check: 'se_segment_count_match',
      pass: performed,
    },
    wall: performed ? null : (!parsedResult.parsed ? 'parse_failed' : 'se_segment_count_mismatch'),
    escalation: evaluated.escalation,
  };

  const primaryTx = parsedResult.transactions[0] || null;
  const output = {
    decision: evaluated.decision,
    evaluated_at: now,
    envelope: {
      isa: parsedResult.isa,
      gs: parsedResult.functionalGroups[0] || null,
      st: primaryTx ? primaryTx.st : null,
      se: primaryTx ? primaryTx.se : null,
      transaction_count: parsedResult.transactions.length,
    },
    loops: {
      loop2100: evaluated.allLoops2100,
      loop2110: evaluated.allLoops2110,
    },
    eb_segments: evaluated.allEb,
    aaa_rejections: evaluated.aaaRejections,
    benefits: evaluated.benefits,
    deductibles: evaluated.deductibles,
    copays: evaluated.copays,
    payer_inquiry: {
      action: 'payer_inquiry',
      performed: false,
      wall: PAYER_FEED_WALL,
    },
  };

  return { receipt, output };
}

module.exports = {
  id: STAGE_ID,
  run,
  parse271,
  canonicalJson,
};
