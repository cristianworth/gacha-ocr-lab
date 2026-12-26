import { equivalent, scoreField } from './evaluation-utils.js';

// Return null when the available evidence cannot establish a specific cause.
export function classifyFailure(field, output, expected, layoutVerified) {
  const score = scoreField(field, output, expected);
  if (score === 'correct' || score === 'correct-absence' || score === 'wrong-accepted') return null;
  if (layoutVerified === false) return 'layout-unverified';

  const candidates = output.candidates ?? [];
  const texts = candidates.flatMap((candidate) => (candidate.evidence ?? [])
    .filter((entry) => typeof entry.rawText === 'string').map((entry) => entry.rawText));
  if (texts.length && texts.every((text) => !text.trim())) return 'ocr-empty';
  const valid = candidates.filter((candidate) => candidate.valid);
  if (valid.some((candidate) => valid.some((other) => !equivalent(field, candidate.value, other.value)))) {
    return 'conflicting-candidates';
  }
  if (!valid.length && texts.some((text) => text.trim())) return 'parser-rejected';
  return null;
}

// Rates are null when their denominator is zero; correct absences are decisions, not abstentions.
export function summarizeRates(rows, fieldNames = ['name', 'level', 'refinement']) {
  return Object.fromEntries(fieldNames.map((field) => {
    const scores = rows.map((row) => row.scores[field]);
    const accepted = scores.filter((score) => score === 'correct' || score === 'wrong-accepted').length;
    const correct = scores.filter((score) => score === 'correct').length;
    const abstentions = scores.filter((score) => !['correct', 'wrong-accepted', 'correct-absence'].includes(score)).length;
    return [field, {
      precisionOnAccepted: accepted ? correct / accepted : null,
      abstentionRate: scores.length ? abstentions / scores.length : null,
    }];
  }));
}

// Reports must contain the same sample IDs and fields so missing results cannot hide regressions.
export function compareEvaluationReports(baselineReport, candidateReport) {
  function index(report) {
    if (!Array.isArray(report?.rows)) throw new Error('Report rows are required.');
    const result = new Map();
    for (const row of report.rows) {
      if (typeof row.id !== 'string' || !row.id || result.has(row.id) || !row.scores || typeof row.scores !== 'object') {
        throw new Error('Report rows require unique IDs and scores.');
      }
      result.set(row.id, row.scores);
    }
    return result;
  }
  const baseline = index(baselineReport);
  const candidate = index(candidateReport);
  if (baseline.size !== candidate.size) throw new Error('Reports have different sample IDs.');
  const regressions = [];
  for (const [id, scores] of baseline) {
    const next = candidate.get(id);
    if (!next) throw new Error('Reports have different sample IDs.');
    const fields = Object.keys(scores);
    if (fields.length !== Object.keys(next).length || fields.some((field) => !Object.hasOwn(next, field))) {
      throw new Error(`Reports have different fields for ${id}.`);
    }
    for (const field of fields) {
      const from = scores[field];
      const to = next[field];
      if ((from === 'correct' && (to === 'wrong-accepted' || to === 'uncertain')) ||
          (from === 'uncertain' && to === 'wrong-accepted')) regressions.push({ id, field, from, to });
    }
  }
  return regressions;
}
