import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import {
  WUWA_MINIMUM_ANCHOR_ROWS,
  evaluateWuwaScopeAndCutoff,
  reconcileWuwaScroll,
  wuwaScrollGeometry,
  wuwaSlots,
} from '../src/wuwa-scroll-verifier.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const confirmed = slot => ({ verified: true, confirmed: true, candidates: [slot], selected: slot });

async function fixture(
  rows,
  {
    yellow = [],
    fadedRows = [],
    incompleteRows = [],
    partialRowHighlight = false,
    selection = confirmed(wuwaSlots[0]),
    panelStable = true,
    panelColour = '#2b2b2b',
    identicalColumns = false,
  } = {},
) {
  const canvas = sharp({ create: { width: 1280, height: 720, channels: 3, background: '#141414' } });
  const shapes = rows
    .flatMap((value, row) =>
      Array.from({ length: 6 }, (_, column) => {
        const slot = wuwaSlots[row * 6 + column];
        const colour = ((value * 37 + (identicalColumns ? 0 : column * 19)) % 220) + 16;
        return `<rect x="${slot.left + 7}" y="${slot.top + 7}" width="81" height="104" fill="rgb(${colour},${colour},${colour})"/>`;
      }),
    )
    .concat(
      // Row 3 is always partial (top=518, height=76) in 1280x720 and must never be treated as complete.
      Array.from({ length: 6 }, (_, column) => {
        const left = 119 + 118 * column;
        const stroke = partialRowHighlight ? ' stroke="#f5c73d" stroke-width="4"' : '';
        return `<rect x="${left}" y="518" width="95" height="76" fill="#202020"${stroke}/>`;
      }),
    )
    .concat(
      yellow.map(index => {
        const slot = wuwaSlots[index];
        return `<rect x="${slot.left}" y="${slot.top}" width="95" height="118" fill="none" stroke="#f5c73d" stroke-width="4"/>`;
      }),
    )
    .concat([`<rect x="883" y="80" width="345" height="330" fill="${panelColour}"/>`])
    .join('');

  const buffer = await canvas
    .composite([{ input: Buffer.from(`<svg width="1280" height="720">${shapes}</svg>`) }])
    .png()
    .toBuffer();

  return {
    buffer,
    source: { sha256: hash(buffer) },
    fadedRows,
    incompleteRows,
    selection,
    panelStable,
  };
}

function makeObs(position, level, { status = 'recognized', rarity = 5 } = {}) {
  return {
    position,
    fields: {
      name: { status: 'recognized', value: `Weapon ${position}` },
      type: { status: 'recognized', value: 'sword' },
      level: status === 'recognized' ? { status: 'recognized', value: { current: level, max: 90 } } : { status: 'uncertain', value: null },
      rank: { status: 'recognized', value: 1 },
      rarity: { status: 'recognized', value: rarity },
    },
  };
}

test('WuWa geometry matches 1280x720 6x3 complete cards plus excluded 4th partial row', () => {
  assert.equal(wuwaSlots.length, 18);
  assert.equal(wuwaScrollGeometry.grid.columns, 6);
  assert.equal(wuwaScrollGeometry.grid.fullRows, 3);
  assert.equal(wuwaScrollGeometry.grid.partialRow, 3);
  assert.equal(WUWA_MINIMUM_ANCHOR_ROWS, 2);
});

test('Scenario 1 (Overlap): reconciles 2-row overlap, ignores yellow outline, excludes partial 4th row, and keeps copy identity unconfirmed', async () => {
  const before = await fixture([1, 2, 3], { yellow: [0], identicalColumns: true });
  const after = await fixture([2, 3, 4], { yellow: [12], identicalColumns: true, partialRowHighlight: true });
  const prior = [{ position: 0, status: 'read' }];

  const result = await reconcileWuwaScroll(before, after, { confirmedObservations: prior });

  assert.equal(result.status, 'reconciled');
  assert.equal(result.reason, 'two-row-overlap-confirmed');
  assert.equal(result.coverageConfirmed, false);
  assert.equal(result.partialRowExcluded, true);
  assert.deepEqual(result.match, { offset: 1, rows: [0, 1] });
  assert.deepEqual(result.anchoring, { minimumRows: 2, matchedRows: [0, 1], matchedCardCount: 12 });
  assert.equal(result.alreadyVisitedSlots.length, 12);
  assert.equal(result.newViewportPositions.length, 6);
  assert.ok(result.newViewportPositions.every(slot => slot.row === 2));
  assert.deepEqual(result.inputFrames, [hash(before.buffer), hash(after.buffer)]);
  assert.deepEqual(result.confirmedObservations, prior);
  assert.equal(result.copyIdentity, 'unconfirmed');
  assert.equal(result.globalOrdering, 'unconfirmed');
});

test('Scenario 2 (Skipped row / gap): stops partial on intermediate omitted row or unanchored jump while preserving observations', async () => {
  const prior = [{ position: 0, status: 'read' }, { position: 6, status: 'read' }];

  const gapResult = await reconcileWuwaScroll(
    await fixture([1, 2, 3]),
    await fixture([3, 4, 5]),
    { confirmedObservations: prior },
  );
  assert.equal(gapResult.status, 'partial');
  assert.equal(gapResult.reason, 'scroll-gap-detected');
  assert.equal(gapResult.missingCount, 'unknown');
  assert.equal(gapResult.coverageConfirmed, false);
  assert.deepEqual(gapResult.confirmedObservations, prior);

  const jumpResult = await reconcileWuwaScroll(
    await fixture([1, 2, 3]),
    await fixture([4, 5, 6]),
    { confirmedObservations: prior },
  );
  assert.equal(jumpResult.status, 'partial');
  assert.equal(jumpResult.reason, 'insufficient-anchoring');
  assert.equal(jumpResult.missingCount, 'unknown');
  assert.equal(jumpResult.coverageConfirmed, false);
  assert.deepEqual(jumpResult.confirmedObservations, prior);
});

test('Scenario 3 (Ambiguity & yellow contour/panel loss): stops partial without unsafe visits and rejects partial 4th row candidates', async () => {
  const prior = [{ position: 0, status: 'read' }];

  const duplicate = await fixture([1, 1, 1]);
  const ambiguousScroll = await reconcileWuwaScroll(duplicate, duplicate, { confirmedObservations: prior });
  assert.equal(ambiguousScroll.status, 'partial');
  assert.equal(ambiguousScroll.reason, 'scroll-ambiguous');
  assert.equal(ambiguousScroll.coverageConfirmed, false);
  assert.deepEqual(ambiguousScroll.confirmedObservations, prior);

  const multipleContours = { verified: false, confirmed: false, candidates: [wuwaSlots[0], wuwaSlots[1]], selected: null };
  const multiResult = await reconcileWuwaScroll(
    await fixture([1, 2, 3], { selection: multipleContours }),
    await fixture([2, 3, 4]),
    { confirmedObservations: prior },
  );
  assert.equal(multiResult.status, 'partial');
  assert.equal(multiResult.reason, 'selection-ambiguous');
  assert.equal(multiResult.coverageConfirmed, false);

  const partialCandidate = { verified: false, confirmed: false, candidates: [wuwaSlots[0]], selected: wuwaSlots[0], partialHasCandidate: true };
  const partialRowResult = await reconcileWuwaScroll(
    await fixture([1, 2, 3], { selection: partialCandidate }),
    await fixture([2, 3, 4]),
    { confirmedObservations: prior },
  );
  assert.equal(partialRowResult.status, 'partial');
  assert.equal(partialRowResult.reason, 'selection-ambiguous');
  assert.equal(partialRowResult.coverageConfirmed, false);

  const missingContour = await reconcileWuwaScroll(
    await fixture([1, 2, 3], { selection: null }),
    await fixture([2, 3, 4]),
  );
  assert.equal(missingContour.status, 'partial');
  assert.equal(missingContour.reason, 'selection-or-panel-unconfirmed');
  assert.equal(missingContour.coverageConfirmed, false);

  const unstableFlag = await reconcileWuwaScroll(
    await fixture([1, 2, 3], { panelStable: false }),
    await fixture([2, 3, 4]),
  );
  assert.equal(unstableFlag.status, 'partial');
  assert.equal(unstableFlag.reason, 'selection-or-panel-unconfirmed');

  const unstablePixels = await reconcileWuwaScroll(
    await fixture([1, 2, 3], { panelColour: '#2b2b2b' }),
    await fixture([2, 3, 4], { panelColour: '#3d3d3d' }),
  );
  assert.equal(unstablePixels.status, 'partial');
  assert.equal(unstablePixels.reason, 'selection-or-panel-unconfirmed');

  const degradedEdges = await reconcileWuwaScroll(
    await fixture([1, 2, 3], { fadedRows: [1, 2] }),
    await fixture([2, 3, 4]),
    { confirmedObservations: prior },
  );
  assert.equal(degradedEdges.status, 'partial');
  assert.equal(degradedEdges.reason, 'edge-row-degraded');
  assert.equal(degradedEdges.coverageConfirmed, false);
  assert.deepEqual(degradedEdges.confirmedObservations, prior);
});

test('Rejects declared frame SHA-256 mismatch', async () => {
  const before = await fixture([1, 2, 3]);
  before.source.sha256 = '0'.repeat(64);
  await assert.rejects(reconcileWuwaScroll(before, await fixture([2, 3, 4])), /wuwa-scroll-frame-sha256-mismatch/);
});

test('Scenario 4 (Filter, order, conservative cutoff): cuts off only when criterion and order are demonstrated without unreadable values or contradictions, and ignores rarity', () => {
  const demonstratedScope = {
    hypothetical: true,
    order: { field: 'level', direction: 'desc', demonstrated: true },
    filter: { minLevel: 20, demonstrated: true },
  };

  // Eligible items include 3-star and 5-star; rarity must never exclude or trigger cutoff.
  const cleanCut = evaluateWuwaScopeAndCutoff(
    [makeObs(0, 90, { rarity: 5 }), makeObs(1, 20, { rarity: 3 }), makeObs(2, 10, { rarity: 5 }), makeObs(3, 5, { rarity: 4 })],
    demonstratedScope,
  );
  assert.equal(cleanCut.status, 'cutoff-reached');
  assert.equal(cleanCut.earlyCutoff, true);
  assert.equal(cleanCut.coverageConfirmed, false);
  assert.equal(cleanCut.rarityPolicy, 'ignored-unqualified');
  assert.equal(cleanCut.eligible.length, 2);
  assert.equal(cleanCut.ineligible.length, 1);
  assert.equal(cleanCut.processedCount, 3);

  // Unreadable level prevents early cutoff and preserves pending item.
  const withUnreadable = evaluateWuwaScopeAndCutoff(
    [makeObs(0, 90), makeObs(1, null, { status: 'uncertain' }), makeObs(2, 10)],
    demonstratedScope,
  );
  assert.equal(withUnreadable.status, 'partial');
  assert.equal(withUnreadable.earlyCutoff, false);
  assert.equal(withUnreadable.reason, 'unreadable-values-present');
  assert.equal(withUnreadable.coverageConfirmed, false);
  assert.equal(withUnreadable.pending.length, 1);
  assert.equal(withUnreadable.pending[0].pendingReason, 'level-unreadable');

  // Ordering break prevents early cutoff and records contradiction.
  const withContradiction = evaluateWuwaScopeAndCutoff(
    [makeObs(0, 50), makeObs(1, 70), makeObs(2, 10)],
    demonstratedScope,
  );
  assert.equal(withContradiction.status, 'partial');
  assert.equal(withContradiction.earlyCutoff, false);
  assert.equal(withContradiction.reason, 'order-contradiction');
  assert.equal(withContradiction.coverageConfirmed, false);
  assert.equal(withContradiction.contradictions.length, 1);

  // Undemonstrated order or filter never triggers early cutoff.
  const undemonstratedOrder = evaluateWuwaScopeAndCutoff(
    [makeObs(0, 90), makeObs(1, 10), makeObs(2, 5)],
    { ...demonstratedScope, order: { field: 'level', direction: 'desc', demonstrated: false } },
  );
  assert.equal(undemonstratedOrder.earlyCutoff, false);
  assert.equal(undemonstratedOrder.reason, 'ordering-not-demonstrated');
  assert.equal(undemonstratedOrder.coverageConfirmed, false);

  const noFilterCriterion = evaluateWuwaScopeAndCutoff(
    [makeObs(0, 90), makeObs(1, 10)],
    { hypothetical: true, order: { field: 'level', direction: 'desc', demonstrated: true }, filter: { minLevel: null, demonstrated: false } },
  );
  assert.equal(noFilterCriterion.earlyCutoff, false);
  assert.equal(noFilterCriterion.reason, 'filter-criterion-not-demonstrated');
  assert.equal(noFilterCriterion.pending.length, 2);
});

test('Hardening: guards selection metadata, displacement edge cases, non-finite minLevel, and separates output fields', async () => {
  // Invalid/empty/partial-row selection metadata must never reconcile.
  const emptySlotSelection = { verified: true, confirmed: true, candidates: [{}], selected: {} };
  const emptySlotResult = await reconcileWuwaScroll(
    await fixture([1, 2, 3], { selection: emptySlotSelection }),
    await fixture([2, 3, 4]),
  );
  assert.equal(emptySlotResult.status, 'partial');
  assert.equal(emptySlotResult.reason, 'selection-or-panel-unconfirmed');
  assert.equal(emptySlotResult.coverageConfirmed, false);

  const partialSlotSelection = {
    verified: true,
    confirmed: true,
    candidates: [{ row: 3, column: 0 }],
    selected: { row: 3, column: 0 },
  };
  const partialSlotResult = await reconcileWuwaScroll(
    await fixture([1, 2, 3], { selection: partialSlotSelection }),
    await fixture([2, 3, 4]),
  );
  assert.equal(partialSlotResult.status, 'partial');
  assert.equal(partialSlotResult.reason, 'selection-ambiguous');
  assert.equal(partialSlotResult.coverageConfirmed, false);

  const noCandidatesSelection = { verified: true, confirmed: true, candidates: [], selected: wuwaSlots[0] };
  const noCandidatesResult = await reconcileWuwaScroll(
    await fixture([1, 2, 3], { selection: noCandidatesSelection }),
    await fixture([2, 3, 4]),
  );
  assert.equal(noCandidatesResult.status, 'partial');
  assert.equal(noCandidatesResult.reason, 'selection-or-panel-unconfirmed');

  // Zero-displacement (no scroll) and reverse-scroll stay partial conservatively.
  const noScroll = await reconcileWuwaScroll(await fixture([1, 2, 3]), await fixture([1, 2, 3]));
  assert.equal(noScroll.status, 'partial');
  assert.equal(noScroll.reason, 'scroll-unconfirmed');
  assert.equal(noScroll.coverageConfirmed, false);
  assert.equal(noScroll.partialRowExcluded, true);
  assert.equal(noScroll.copyIdentity, 'unconfirmed');
  assert.equal(noScroll.globalOrdering, 'unconfirmed');
  assert.equal('rarityPolicy' in noScroll, false);

  const reverseScroll = await reconcileWuwaScroll(await fixture([2, 3, 4]), await fixture([1, 2, 3]));
  assert.equal(reverseScroll.status, 'partial');
  assert.equal(reverseScroll.reason, 'insufficient-anchoring');
  assert.equal(reverseScroll.missingCount, 'unknown');

  // Newly exposed row 2 degraded during 1-row scroll stays partial.
  const fadedNewRow = await reconcileWuwaScroll(
    await fixture([1, 2, 3]),
    await fixture([2, 3, 4], { fadedRows: [2] }),
  );
  assert.equal(fadedNewRow.status, 'partial');
  assert.equal(fadedNewRow.reason, 'edge-row-degraded');

  // Non-finite minLevel and unsupported order never trigger early cutoff.
  const nanFilter = evaluateWuwaScopeAndCutoff(
    [makeObs(0, 90), makeObs(1, 10)],
    { hypothetical: true, order: { field: 'level', direction: 'desc', demonstrated: true }, filter: { minLevel: Number.NaN, demonstrated: true } },
  );
  assert.equal(nanFilter.status, 'partial');
  assert.equal(nanFilter.earlyCutoff, false);
  assert.equal(nanFilter.reason, 'filter-criterion-not-demonstrated');
  assert.equal(nanFilter.rarityPolicy, 'ignored-unqualified');
  assert.equal('copyIdentity' in nanFilter, false);
  assert.equal('globalOrdering' in nanFilter, false);
  assert.equal('partialRowExcluded' in nanFilter, false);

  const unsupportedOrder = evaluateWuwaScopeAndCutoff(
    [makeObs(0, 90), makeObs(1, 10)],
    { hypothetical: true, order: { field: 'rarity', direction: 'desc', demonstrated: true }, filter: { minLevel: 20, demonstrated: true } },
  );
  assert.equal(unsupportedOrder.status, 'partial');
  assert.equal(unsupportedOrder.earlyCutoff, false);
  assert.equal(unsupportedOrder.reason, 'ordering-not-demonstrated');

  assert.throws(() => evaluateWuwaScopeAndCutoff(null), /wuwa-observations-array-required/);
});
