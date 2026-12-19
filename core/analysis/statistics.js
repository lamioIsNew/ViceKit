import { ViceKitError, ERROR_CODES } from '../errors.js';

/** Percentile with linear interpolation on a sorted copy. */
export function percentile(values, p) {
  if (!Array.isArray(values) || values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const rank = (p / 100) * (sorted.length - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
}

export function summarize(values) {
  const nums = (values ?? []).filter((v) => typeof v === 'number' && Number.isFinite(v));
  if (nums.length === 0) {
    return { count: 0, sum: 0, avg: null, min: null, max: null, p50: null, p90: null, p95: null, p99: null };
  }
  const sum = nums.reduce((a, b) => a + b, 0);
  return {
    count: nums.length,
    sum,
    avg: sum / nums.length,
    min: Math.min(...nums),
    max: Math.max(...nums),
    p50: percentile(nums, 50),
    p90: percentile(nums, 90),
    p95: percentile(nums, 95),
    p99: percentile(nums, 99),
  };
}

/**
 * Compare a candidate metric measurement against a baseline.
 * Regression means the metric increased by more than thresholdPct (lower is
 * better for latency/frame-time metrics). Use `higherIsBetter` for throughput.
 */
export function compareMetrics(baseline, candidate, { metric = 'frame_ms', regressionThresholdPct = 10, higherIsBetter = false } = {}) {
  if (!baseline || baseline.count === 0 || baseline.avg === null) throw new ViceKitError(ERROR_CODES.METRIC, 'baseline has no samples');
  if (!candidate || candidate.count === 0 || candidate.avg === null) throw new ViceKitError(ERROR_CODES.METRIC, 'candidate has no samples');
  const b = baseline.p95 ?? baseline.avg;
  const c = candidate.p95 ?? candidate.avg;
  const delta = c - b;
  const deltaPct = b === 0 ? (c === 0 ? 0 : Infinity) : (delta / Math.abs(b)) * 100;
  const regressed = higherIsBetter ? deltaPct < -regressionThresholdPct : deltaPct > regressionThresholdPct;
  const improved = higherIsBetter ? deltaPct > regressionThresholdPct : deltaPct < -regressionThresholdPct;
  return {
    metric,
    baseline,
    candidate,
    delta,
    delta_pct: Number.isFinite(deltaPct) ? Number(deltaPct.toFixed(4)) : deltaPct,
    regression_threshold_pct: regressionThresholdPct,
    regressed,
    improved,
    verdict: regressed ? 'regressed' : improved ? 'improved' : 'neutral',
  };
}

/** Structural diff between two JSON-compatible values. */
export function diffValues(before, after, path = '') {
  const changes = [];
  if (before === after) return changes;
  const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (isObj(before) && isObj(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of keys) {
      const p = path ? `${path}.${key}` : key;
      if (!(key in before)) changes.push({ path: p, kind: 'added', after: after[key] });
      else if (!(key in after)) changes.push({ path: p, kind: 'removed', before: before[key] });
      else changes.push(...diffValues(before[key], after[key], p));
    }
    return changes;
  }
  if (Array.isArray(before) && Array.isArray(after) && before.length === after.length) {
    for (let i = 0; i < before.length; i++) changes.push(...diffValues(before[i], after[i], path ? `${path}[${i}]` : `[${i}]`));
    return changes;
  }
  changes.push({ path: path || '$', kind: 'changed', before, after });
  return changes;
}
