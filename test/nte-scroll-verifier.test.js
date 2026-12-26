import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { nteSlots, reconcileNteScroll } from '../src/nte-scroll-verifier.js';

const hash = value => createHash('sha256').update(value).digest('hex');
const confirmed = slot => ({ verified: true, confirmed: true, candidates: [slot], selected: slot });

async function fixture(rows, { pink = [], fadedRows = [], incompleteRows = [], selection = confirmed(nteSlots[0]), panelStable = true, panelColour } = {}) {
  const canvas = sharp({ create: { width: 1280, height: 720, channels: 3, background: '#151515' } });
  const shapes = rows.flatMap((value, row) => Array.from({ length: 7 }, (_, column) => {
    const slot = nteSlots[row * 7 + column];
    const colour = (value * 31 + column * 17) % 240 + 8;
    return `<rect x="${slot.left + 7}" y="${slot.top + 7}" width="91" height="91" fill="rgb(${colour},${colour},${colour})"/>`;
  })).concat(pink.map(index => { const slot = nteSlots[index]; return `<rect x="${slot.left}" y="${slot.top}" width="105" height="105" fill="none" stroke="#f32c9b" stroke-width="4"/>`; })).concat(panelColour ? [`<rect x="869" y="113" width="348" height="496" fill="${panelColour}"/>`] : []).join('');
  const buffer = await canvas.composite([{ input: Buffer.from(`<svg width="1280" height="720">${shapes}</svg>`) }]).png().toBuffer();
  return { buffer, source: { sha256: hash(buffer) }, fadedRows, incompleteRows, selection, panelStable };
}

test('reconciles one complete-row overlap with hashes and ignores the pink outline', async () => {
  const before = await fixture([1, 2, 3, 4], { pink: [0] });
  const after = await fixture([2, 3, 4, 5], { pink: [14], fadedRows: [0] });
  const result = await reconcileNteScroll(before, after, { confirmedObservations: [{ position: 0, status: 'review-required' }] });
  assert.equal(result.status, 'reconciled'); assert.deepEqual(result.match, { offset: 1, rows: [1, 2] });
  assert.equal(result.newViewportPositions.length, 7); assert.equal(result.inputFrames[0], hash(before.buffer));
  assert.equal(result.confirmedObservations.length, 1); assert.equal(result.copyIdentity, 'unconfirmed');
  assert.equal(result.coverageConfirmed, false);
});

test('preserves prior observations and stops on a skipped row', async () => {
  const result = await reconcileNteScroll(await fixture([1, 2, 3, 4]), await fixture([3, 4, 5, 6]), { confirmedObservations: [{ position: 0 }] });
  assert.equal(result.status, 'partial'); assert.equal(result.reason, 'scroll-gap-detected');
  assert.deepEqual(result.confirmedObservations, [{ position: 0 }]); assert.equal(result.coverageConfirmed, false);
});

test('stops partial for ambiguous transitions, selection/panel loss, and degraded edges', async () => {
  const duplicate = await fixture([1, 1, 1, 1]);
  assert.equal((await reconcileNteScroll(duplicate, duplicate)).reason, 'scroll-unconfirmed');
  const multiple = { verified: false, confirmed: false, candidates: [nteSlots[0], nteSlots[1]], selected: null };
  assert.equal((await reconcileNteScroll(await fixture([1, 2, 3, 4], { selection: multiple }), await fixture([2, 3, 4, 5]))).reason, 'selection-ambiguous');
  assert.equal((await reconcileNteScroll(await fixture([1, 2, 3, 4], { selection: null }), await fixture([2, 3, 4, 5]))).reason, 'selection-or-panel-unconfirmed');
  assert.equal((await reconcileNteScroll(await fixture([1, 2, 3, 4], { panelStable: false }), await fixture([2, 3, 4, 5]))).reason, 'selection-or-panel-unconfirmed');
  assert.equal((await reconcileNteScroll(await fixture([1, 2, 3, 4]), await fixture([2, 3, 4, 5], { panelColour: '#222222' }))).reason, 'selection-or-panel-unconfirmed');
  assert.equal((await reconcileNteScroll(await fixture([1, 2, 3, 4], { fadedRows: [2, 3] }), await fixture([2, 3, 4, 5]))).reason, 'edge-row-degraded');
});

test('rejects a declared frame hash that does not match the input buffer', async () => {
  const before = await fixture([1, 2, 3, 4]); before.source.sha256 = '0'.repeat(64);
  await assert.rejects(reconcileNteScroll(before, await fixture([2, 3, 4, 5])), /nte-scroll-frame-sha256-mismatch/);
});
