import { createHash } from 'node:crypto';
import sharp from 'sharp';

export const wuwaScrollGeometry = Object.freeze({
  client: { width: 1280, height: 720 },
  grid: {
    columns: 6,
    fullRows: 3,
    partialRow: 3,
    width: 95,
    height: 118,
    partialHeight: 76,
    left: 119,
    top: 95,
    columnStep: 118,
    rowStep: 141,
    borderInset: 7,
  },
  // Bounding region covering the measured name, type, level, and rank boxes.
  panel: { left: 883, top: 80, width: 345, height: 330 },
});

export const wuwaSlots = Object.freeze(
  Array.from({ length: 18 }, (_, index) =>
    Object.freeze({
      index,
      row: Math.floor(index / 6),
      column: index % 6,
      left: 119 + 118 * (index % 6),
      top: 95 + 141 * Math.floor(index / 6),
      width: 95,
      height: 118,
    }),
  ),
);

export const WUWA_MINIMUM_ANCHOR_ROWS = 2;

const sha256 = value => createHash('sha256').update(value).digest('hex');

function isCompleteSlot(slot) {
  return (
    Boolean(slot) &&
    typeof slot === 'object' &&
    Number.isInteger(slot.row) &&
    slot.row >= 0 &&
    slot.row < wuwaScrollGeometry.grid.fullRows &&
    Number.isInteger(slot.column) &&
    slot.column >= 0 &&
    slot.column < wuwaScrollGeometry.grid.columns
  );
}

const sameSlot = (a, b) => isCompleteSlot(a) && isCompleteSlot(b) && a.row === b.row && a.column === b.column;

function selectionIsConfirmed(selection, panelStable) {
  return (
    selection?.verified === true &&
    selection?.confirmed === true &&
    panelStable === true &&
    selection?.ambiguous !== true &&
    selection?.partialHasCandidate !== true &&
    (!Array.isArray(selection?.uncertainComplete) || selection.uncertainComplete.length === 0) &&
    Array.isArray(selection.candidates) &&
    selection.candidates.length === 1 &&
    sameSlot(selection.selected, selection.candidates[0])
  );
}

function selectionState(frame, panelStable) {
  const selection = frame.selection;
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
    return { state: 'absent', confirmed: false };
  }
  const hasPartialCandidateSlot =
    selection.selected?.row === wuwaScrollGeometry.grid.partialRow ||
    (Array.isArray(selection.candidates) &&
      selection.candidates.some(candidate => candidate?.row === wuwaScrollGeometry.grid.partialRow));
  if (
    selection.ambiguous === true ||
    selection.partialHasCandidate === true ||
    hasPartialCandidateSlot ||
    (Array.isArray(selection.uncertainComplete) && selection.uncertainComplete.length > 0) ||
    (Array.isArray(selection.candidates) && selection.candidates.length > 1)
  ) {
    return { state: 'ambiguous', confirmed: false };
  }
  if (!Array.isArray(selection.candidates) || selection.candidates.length === 0) {
    return { state: 'unconfirmed', confirmed: false };
  }
  if (!selectionIsConfirmed(selection, panelStable)) {
    return { state: 'unconfirmed', confirmed: false };
  }
  return { state: 'confirmed', confirmed: true, selected: selection.selected };
}

function fullRows(frame) {
  const faded = new Set(Array.isArray(frame.fadedRows) ? frame.fadedRows : []);
  const incomplete = new Set(Array.isArray(frame.incompleteRows) ? frame.incompleteRows : []);
  // Row 3 is always partial/clipped in 1280x720 and is never eligible as a full row.
  return [0, 1, 2].filter(row => !faded.has(row) && !incomplete.has(row));
}

async function fingerprintFrame(frame) {
  if (!Buffer.isBuffer(frame?.buffer)) throw new TypeError('wuwa-scroll-frame-buffer-required');
  const { data, info } = await sharp(frame.buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.width !== 1280 || info.height !== 720) throw new Error('wuwa-scroll-client-size-unverified');
  const frameSha256 = sha256(frame.buffer);
  if (frame.source?.sha256 !== undefined && frame.source.sha256 !== frameSha256) {
    throw new Error('wuwa-scroll-frame-sha256-mismatch');
  }

  const { panel, grid } = wuwaScrollGeometry;
  const panelBytes = Buffer.allocUnsafe(panel.width * panel.height * info.channels);
  let panelTarget = 0;
  for (let y = panel.top; y < panel.top + panel.height; y += 1) {
    const start = (y * info.width + panel.left) * info.channels;
    data.copy(panelBytes, panelTarget, start, start + panel.width * info.channels);
    panelTarget += panel.width * info.channels;
  }

  const inset = grid.borderInset;
  const innerWidth = grid.width - inset * 2;
  const innerHeight = grid.height - inset * 2;
  const cards = wuwaSlots.map(slot => {
    // The 7px inset excludes the +/-5px yellow selection border band.
    // Viewport interior hashes are never promoted to copy identity.
    const bytes = Buffer.allocUnsafe(innerWidth * innerHeight * info.channels);
    let target = 0;
    for (let y = slot.top + inset; y < slot.top + grid.height - inset; y += 1) {
      const start = (y * info.width + slot.left + inset) * info.channels;
      data.copy(bytes, target, start, start + innerWidth * info.channels);
      target += innerWidth * info.channels;
    }
    return sha256(bytes);
  });

  return {
    frameSha256,
    panelSha256: sha256(panelBytes),
    rows: Array.from({ length: grid.fullRows }, (_, row) => cards.slice(row * grid.columns, (row + 1) * grid.columns)),
  };
}

function rowsMatch(before, after, beforeRow, afterRow) {
  return before.rows[beforeRow].every((card, column) => card === after.rows[afterRow][column]);
}

function partial(reason, before, after, details = {}) {
  return {
    status: 'partial',
    reason,
    coverageConfirmed: false,
    inputFrames: [before.frameSha256, after.frameSha256],
    copyIdentity: 'unconfirmed',
    globalOrdering: 'unconfirmed',
    partialRowExcluded: true,
    ...details,
  };
}

// Reconciles viewport rows conservatively; never promotes visual matches to copy identity or coverage.
export async function reconcileWuwaScroll(beforeFrame, afterFrame, { confirmedObservations = [] } = {}) {
  const [before, after] = await Promise.all([fingerprintFrame(beforeFrame), fingerprintFrame(afterFrame)]);
  const panelSha256Equal = before.panelSha256 === after.panelSha256;
  const panelStable =
    panelSha256Equal &&
    beforeFrame.panelStable !== false &&
    afterFrame.panelStable !== false;
  const previousSelection = selectionState(beforeFrame, panelStable);
  const currentSelection = selectionState(afterFrame, panelStable);
  const trace = {
    confirmedObservations: Array.isArray(confirmedObservations) ? [...confirmedObservations] : [],
    inputFrames: [before.frameSha256, after.frameSha256],
    selection: { previous: previousSelection.state, current: currentSelection.state },
    panel: { stable: panelStable, sha256Equal: panelSha256Equal },
  };

  if (previousSelection.state === 'ambiguous' || currentSelection.state === 'ambiguous') {
    return partial('selection-ambiguous', before, after, trace);
  }
  if (
    previousSelection.state === 'absent' ||
    currentSelection.state === 'absent' ||
    previousSelection.state === 'unconfirmed' ||
    currentSelection.state === 'unconfirmed'
  ) {
    return partial('selection-or-panel-unconfirmed', before, after, trace);
  }

  const previousRows = fullRows(beforeFrame);
  const currentRows = fullRows(afterFrame);
  if (previousRows.length < WUWA_MINIMUM_ANCHOR_ROWS || currentRows.length < WUWA_MINIMUM_ANCHOR_ROWS) {
    return partial('edge-row-degraded', before, after, {
      ...trace,
      usableRows: { previous: previousRows, current: currentRows },
      anchoring: { minimumRows: WUWA_MINIMUM_ANCHOR_ROWS, matchedRows: [] },
    });
  }

  const candidates = [];
  const weakMatches = [];
  for (let offset = 0; offset < wuwaScrollGeometry.grid.fullRows; offset += 1) {
    const matched = [];
    for (const row of currentRows) {
      const prior = row + offset;
      if (previousRows.includes(prior) && rowsMatch(before, after, prior, row)) {
        matched.push(row);
      }
    }
    if (matched.length >= WUWA_MINIMUM_ANCHOR_ROWS) {
      candidates.push({ offset, rows: matched });
    } else if (matched.length > 0) {
      weakMatches.push({ offset, rows: matched });
    }
  }

  if (candidates.length > 1) {
    return partial('scroll-ambiguous', before, after, {
      ...trace,
      candidates,
      anchoring: { minimumRows: WUWA_MINIMUM_ANCHOR_ROWS, matchedRows: [] },
    });
  }

  if (candidates.length === 0) {
    const gapMatch = weakMatches.find(m => m.offset > 1);
    if (gapMatch) {
      return partial('scroll-gap-detected', before, after, {
        ...trace,
        weakMatches,
        missingCount: 'unknown',
        anchoring: { minimumRows: WUWA_MINIMUM_ANCHOR_ROWS, matchedRows: gapMatch.rows },
      });
    }
    const degraded = previousRows.length < 3 || currentRows.length < 3;
    return partial(degraded ? 'edge-row-degraded' : 'insufficient-anchoring', before, after, {
      ...trace,
      weakMatches,
      missingCount: 'unknown',
      anchoring: { minimumRows: WUWA_MINIMUM_ANCHOR_ROWS, matchedRows: [] },
    });
  }

  const match = candidates[0];
  if (match.offset !== 1) {
    return partial(match.offset > 1 ? 'scroll-gap-detected' : 'scroll-unconfirmed', before, after, {
      ...trace,
      match,
      anchoring: { minimumRows: WUWA_MINIMUM_ANCHOR_ROWS, matchedRows: match.rows },
    });
  }

  const newRows = currentRows.filter(row => !match.rows.includes(row));
  if (newRows.length !== 1) {
    const degraded = currentRows.length < wuwaScrollGeometry.grid.fullRows;
    return partial(degraded ? 'edge-row-degraded' : 'scroll-unconfirmed', before, after, { ...trace, match, newRows });
  }

  const alreadyVisitedSlots = wuwaSlots.filter(slot => match.rows.includes(slot.row));
  const newViewportPositions = wuwaSlots.filter(slot => newRows.includes(slot.row));

  return {
    status: 'reconciled',
    reason: 'two-row-overlap-confirmed',
    coverageConfirmed: false,
    partialRowExcluded: true,
    inputFrames: trace.inputFrames,
    match,
    anchoring: {
      minimumRows: WUWA_MINIMUM_ANCHOR_ROWS,
      matchedRows: match.rows,
      matchedCardCount: alreadyVisitedSlots.length,
    },
    alreadyVisitedSlots,
    newViewportPositions,
    confirmedObservations: trace.confirmedObservations,
    copyIdentity: 'unconfirmed',
    globalOrdering: 'unconfirmed',
    selection: trace.selection,
    panel: trace.panel,
  };
}

// Evaluates hypothetical scope, ordering, and conservative early cutoff.
// WuWa rarity is never qualified and never drives inclusion, exclusion, or cutoff.
export function evaluateWuwaScopeAndCutoff(observations, scope = {}) {
  if (!Array.isArray(observations)) {
    throw new TypeError('wuwa-observations-array-required');
  }
  const hypothetical = scope.hypothetical !== false;
  const order = {
    field: scope.order?.field ?? null,
    direction: scope.order?.direction ?? null,
    demonstrated: scope.order?.demonstrated === true,
  };
  const filter = {
    minLevel: Number.isFinite(scope.filter?.minLevel) ? scope.filter.minLevel : null,
    demonstrated: scope.filter?.demonstrated === true,
  };

  const eligible = [];
  const ineligible = [];
  const pending = [];
  const contradictions = [];

  let previousReadableLevel = null;
  let hasUnreadable = false;
  let orderContradiction = false;

  const canEarlyCutoff = () =>
    filter.demonstrated === true &&
    typeof filter.minLevel === 'number' &&
    order.demonstrated === true &&
    order.field === 'level' &&
    order.direction === 'desc' &&
    !hasUnreadable &&
    !orderContradiction;

  for (const obs of observations) {
    const levelField = obs?.fields?.level;
    const currentLevel =
      levelField?.status === 'recognized' &&
      Number.isInteger(levelField.value?.current) &&
      levelField.value.current > 0
        ? levelField.value.current
        : null;

    if (currentLevel === null) {
      hasUnreadable = true;
      pending.push({ ...obs, pendingReason: 'level-unreadable' });
      continue;
    }

    if (order.field === 'level' && order.direction === 'desc' && previousReadableLevel !== null) {
      if (currentLevel > previousReadableLevel) {
        orderContradiction = true;
        contradictions.push({
          position: obs.position ?? null,
          previousLevel: previousReadableLevel,
          currentLevel,
          reason: 'level-order-contradiction',
        });
        pending.push({ ...obs, pendingReason: 'level-order-contradiction' });
        continue;
      }
    }
    previousReadableLevel = currentLevel;

    if (typeof filter.minLevel !== 'number') {
      pending.push({ ...obs, pendingReason: 'filter-criterion-not-established' });
      continue;
    }

    if (currentLevel >= filter.minLevel) {
      eligible.push(obs);
      continue;
    }

    ineligible.push(obs);
    if (canEarlyCutoff()) {
      return {
        status: 'cutoff-reached',
        reason: 'below-min-level-under-demonstrated-order',
        earlyCutoff: true,
        coverageConfirmed: false,
        hypothetical,
        rarityPolicy: 'ignored-unqualified',
        eligible,
        ineligible,
        pending,
        contradictions,
        processedCount: eligible.length + ineligible.length + pending.length,
      };
    }
  }

  let reason = 'scope-evaluated-without-cutoff';
  if (orderContradiction) reason = 'order-contradiction';
  else if (hasUnreadable) reason = 'unreadable-values-present';
  else if (!filter.demonstrated || filter.minLevel === null) reason = 'filter-criterion-not-demonstrated';
  else if (!order.demonstrated || order.field !== 'level' || order.direction !== 'desc') {
    reason = 'ordering-not-demonstrated';
  }

  return {
    status: 'partial',
    reason,
    earlyCutoff: false,
    coverageConfirmed: false,
    hypothetical,
    rarityPolicy: 'ignored-unqualified',
    eligible,
    ineligible,
    pending,
    contradictions,
    processedCount: eligible.length + ineligible.length + pending.length,
  };
}
