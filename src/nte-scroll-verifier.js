import { createHash } from 'node:crypto';
import sharp from 'sharp';

export const nteScrollGeometry = Object.freeze({
  client: { width: 1280, height: 720 },
  grid: { columns: 7, rows: 4, width: 105, height: 105, left: 73, top: 107, columnStep: 110, rowStep: 130 },
  panel: { left: 869, top: 113, width: 348, height: 496 },
});

export const nteSlots = Object.freeze(Array.from({ length: 28 }, (_, index) => Object.freeze({
  row: Math.floor(index / 7), column: index % 7,
  left: 73 + 110 * (index % 7), top: 107 + 130 * Math.floor(index / 7), width: 105, height: 105,
})));

const sha256 = value => createHash('sha256').update(value).digest('hex');
const sameSlot = (a, b) => a && b && a.row === b.row && a.column === b.column;

function selectionIsConfirmed(selection, panelStable) {
  return selection?.verified === true && selection?.confirmed === true && panelStable === true &&
    Array.isArray(selection.candidates) && selection.candidates.length === 1 && sameSlot(selection.selected, selection.candidates[0]);
}

function selectionState(frame, panelStable) {
  const selection = frame.selection;
  if (!selection) return { state: 'absent', confirmed: false };
  if (!Array.isArray(selection.candidates) || selection.candidates.length !== 1) return { state: 'ambiguous', confirmed: false };
  if (!selectionIsConfirmed(selection, panelStable)) return { state: 'unconfirmed', confirmed: false };
  return { state: 'confirmed', confirmed: true, selected: selection.selected };
}

function fullRows(frame) {
  const faded = new Set(frame.fadedRows ?? []);
  const incomplete = new Set(frame.incompleteRows ?? []);
  return [0, 1, 2, 3].filter(row => !faded.has(row) && !incomplete.has(row));
}

async function fingerprintFrame(frame) {
  if (!Buffer.isBuffer(frame?.buffer)) throw new TypeError('nte-scroll-frame-buffer-required');
  const { data, info } = await sharp(frame.buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  if (info.width !== 1280 || info.height !== 720) throw new Error('nte-scroll-client-size-unverified');
  const frameSha256 = sha256(frame.buffer);
  if (frame.source?.sha256 !== undefined && frame.source.sha256 !== frameSha256) throw new Error('nte-scroll-frame-sha256-mismatch');
  const panelBytes = Buffer.allocUnsafe(nteScrollGeometry.panel.width * nteScrollGeometry.panel.height * info.channels);
  let panelTarget = 0;
  for (let y = nteScrollGeometry.panel.top; y < nteScrollGeometry.panel.top + nteScrollGeometry.panel.height; y += 1) {
    const start = (y * info.width + nteScrollGeometry.panel.left) * info.channels;
    data.copy(panelBytes, panelTarget, start, start + nteScrollGeometry.panel.width * info.channels);
    panelTarget += nteScrollGeometry.panel.width * info.channels;
  }
  const cards = nteSlots.map(slot => {
    // The 7px inset deliberately excludes the pink selection border. The result
    // is viewport evidence only; it is never promoted to a copy identity.
    const bytes = Buffer.allocUnsafe(91 * 91 * info.channels);
    let target = 0;
    for (let y = slot.top + 7; y < slot.top + 98; y += 1) {
      const start = (y * info.width + slot.left + 7) * info.channels;
      data.copy(bytes, target, start, start + 91 * info.channels);
      target += 91 * info.channels;
    }
    return sha256(bytes);
  });
  return { frameSha256, panelSha256: sha256(panelBytes), rows: Array.from({ length: 4 }, (_, row) => cards.slice(row * 7, row * 7 + 7)) };
}

function rowsMatch(before, after, beforeRow, afterRow) {
  return before.rows[beforeRow].every((card, column) => card === after.rows[afterRow][column]);
}

function partial(reason, before, after, details = {}) {
  return {
    status: 'partial', reason, coverageConfirmed: false,
    inputFrames: [before.frameSha256, after.frameSha256],
    copyIdentity: 'unconfirmed', globalOrdering: 'unconfirmed',
    ...details,
  };
}

// This reconciles viewport rows, not inventory copies. It is intentionally
// conservative: every non-one-row advance remains a partial session.
export async function reconcileNteScroll(beforeFrame, afterFrame, { confirmedObservations = [] } = {}) {
  const [before, after] = await Promise.all([fingerprintFrame(beforeFrame), fingerprintFrame(afterFrame)]);
  const trace = { confirmedObservations: [...confirmedObservations], inputFrames: [before.frameSha256, after.frameSha256] };
  // A caller may explicitly reject stability, but may not assert it over the
  // actual panel pixels. The same 348x496 detail region must match in both
  // supplied frames before either selection can support a transition.
  const panelStable = before.panelSha256 === after.panelSha256 && beforeFrame.panelStable !== false && afterFrame.panelStable !== false;
  const previousSelection = selectionState(beforeFrame, panelStable);
  const currentSelection = selectionState(afterFrame, panelStable);
  if (previousSelection.state === 'ambiguous' || currentSelection.state === 'ambiguous') {
    return partial('selection-ambiguous', before, after, { ...trace, selection: { previous: previousSelection.state, current: currentSelection.state } });
  }
  if (previousSelection.state === 'absent' || currentSelection.state === 'absent' || previousSelection.state === 'unconfirmed' || currentSelection.state === 'unconfirmed') {
    return partial('selection-or-panel-unconfirmed', before, after, { ...trace, selection: { previous: previousSelection.state, current: currentSelection.state } });
  }
  const previousRows = fullRows(beforeFrame);
  const currentRows = fullRows(afterFrame);
  if (previousRows.length < 2 || currentRows.length < 2) {
    return partial('edge-row-degraded', before, after, { ...trace, usableRows: { previous: previousRows, current: currentRows } });
  }
  const candidates = [];
  for (let offset = 0; offset < 4; offset += 1) {
    const matched = [];
    for (const row of currentRows) {
      const prior = row + offset;
      if (previousRows.includes(prior) && rowsMatch(before, after, prior, row)) matched.push(row);
    }
    if (matched.length >= 2) candidates.push({ offset, rows: matched });
  }
  if (candidates.length !== 1) {
    const degraded = previousRows.length < 3 || currentRows.length < 3;
    return partial(degraded ? 'edge-row-degraded' : 'scroll-unconfirmed', before, after, { ...trace, candidates });
  }
  const match = candidates[0];
  if (match.offset !== 1) {
    return partial(match.offset > 1 ? 'scroll-gap-detected' : 'scroll-unconfirmed', before, after, { ...trace, match });
  }
  const newRows = currentRows.filter(row => !match.rows.includes(row));
  if (newRows.length !== 1) return partial('scroll-unconfirmed', before, after, { ...trace, match, newRows });
  return {
    status: 'reconciled', reason: 'one-row-overlap-confirmed', coverageConfirmed: false,
    inputFrames: trace.inputFrames, match, newViewportPositions: nteSlots.filter(slot => newRows.includes(slot.row)),
    confirmedObservations: trace.confirmedObservations, copyIdentity: 'unconfirmed', globalOrdering: 'unconfirmed',
    selection: { previous: previousSelection.state, current: currentSelection.state },
  };
}
