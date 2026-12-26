import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyFailure, summarizeRates, compareEvaluationReports } from '../scripts/evaluation-analysis.js';
import { interpretRegion } from '../src/parse-regions.js';

function reading(texts, layout = true) {
  return interpretRegion('level', { rectangle: {}, attempts: texts.map((rawText, id) => ({ id, rawText })) }, layout);
}

test('classifies failures from actual region evidence without inventing causes', () => {
  const expected = { current: 20, max: 40 };
  assert.equal(classifyFailure('level', reading(['Lv. 20/40'], false), expected, false), 'layout-unverified');
  assert.equal(classifyFailure('level', reading(['', '  ']), expected, true), 'ocr-empty');
  assert.equal(classifyFailure('level', reading(['Lv. xx']), expected, true), 'parser-rejected');
  assert.equal(classifyFailure('level', reading(['Lv. 20/40', 'Lv. 30/40']), expected, true), 'conflicting-candidates');
  assert.equal(classifyFailure('level', reading(['Lv. 20/40']), expected, true), null);
  assert.equal(classifyFailure('level', reading(['Lv. 20/40', 'Lv. 20/40']), expected, true), null);
  assert.equal(classifyFailure('level', reading(['Lv. 30/40', 'Lv. 30/40']), expected, true), null);
  assert.equal(classifyFailure('level', reading(['']), null, true), null);
  assert.equal(classifyFailure('level', { status: 'uncertain', candidates: [] }, expected, true), null);
});

test('summarizes accepted precision and abstentions including empty denominators', () => {
  const rows = ['correct', 'wrong-accepted', 'candidate-only', 'uncertain', 'absent', 'correct-absence']
    .map((score) => ({ scores: { level: score } }));
  assert.deepEqual(summarizeRates(rows, ['level']), { level: { precisionOnAccepted: 0.5, abstentionRate: 0.5 } });
  assert.deepEqual(summarizeRates([], ['level']), { level: { precisionOnAccepted: null, abstentionRate: null } });
  assert.deepEqual(summarizeRates([{ scores: { level: 'uncertain' } }], ['level']),
    { level: { precisionOnAccepted: null, abstentionRate: 1 } });
});

test('compares report rows by ID and field regardless of row order', () => {
  const baseline = { rows: [{ id: 'a', scores: { name: 'correct', level: 'correct' } },
    { id: 'b', scores: { name: 'uncertain', level: 'wrong-accepted' } }] };
  const candidate = { rows: [{ id: 'b', scores: { name: 'wrong-accepted', level: 'correct' } },
    { id: 'a', scores: { name: 'wrong-accepted', level: 'uncertain' } }] };
  assert.deepEqual(compareEvaluationReports(baseline, candidate), [
    { id: 'a', field: 'name', from: 'correct', to: 'wrong-accepted' },
    { id: 'a', field: 'level', from: 'correct', to: 'uncertain' },
    { id: 'b', field: 'name', from: 'uncertain', to: 'wrong-accepted' },
  ]);
  assert.deepEqual(compareEvaluationReports(baseline, baseline), []);
  assert.throws(() => compareEvaluationReports(baseline, { rows: [] }), /different sample IDs/u);
  assert.throws(() => compareEvaluationReports(baseline, { rows: [baseline.rows[0], baseline.rows[0]] }), /unique IDs/u);
  assert.throws(() => compareEvaluationReports({ rows: [baseline.rows[0]] }, { rows: [{ id: 'a', scores: { name: 'correct' } }] }), /different fields/u);
});
