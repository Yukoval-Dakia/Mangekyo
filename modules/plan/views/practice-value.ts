import { DAY_MS, integer } from './validation.ts';

export type PracticeEvidence = { correct: number; total: number; lastAtMs: number };

export function binaryEntropy(p: number) {
  if (p <= 0 || p >= 1) return 0;
  return -(p * Math.log(p) + (1 - p) * Math.log1p(-p)) / Math.LN2;
}

// Integer Beta parameters give ψ(n+1) = H_n - γ. Only differences enter the entropy.
function harmonic(n: number) {
  // Euler–Maclaurin keeps the work bounded even for long-lived histories.
  if (n >= 32) {
    const square = 1 / (n * n);
    return Math.log(n) + 0.5772156649015329 + 0.5 / n - square * (1 / 12 - square * (1 / 120 - square / 252));
  }
  let sum = 0;
  for (let i = 1; i <= n; i++) sum += 1 / i;
  return sum;
}

// Independent binary observations with the same Beta(1,1) prior as exam mastery.
// I(θ; next answer) = H(E[θ]) - E[H(θ)], in bits.
export function practicePosterior({ correct, total }: PracticeEvidence) {
  const a = integer(correct, 0, total) + 1;
  const b = integer(total, correct, Number.MAX_SAFE_INTEGER - 2) - correct + 1;
  const mean = a / (a + b);
  const expected = harmonic(a + b) - mean * harmonic(a) - (1 - mean) * harmonic(b);
  const gain = Math.max(0, binaryEntropy(mean) - expected / Math.LN2);
  return { mean, variance: mean * (1 - mean) / (a + b + 1), gain };
}

export function practiceValue(
  candidate: { retention?: number; information?: number },
  evidence: PracticeEvidence | undefined,
  nowMs: number,
) {
  const { retention } = candidate;
  // No verified outcomes: use predictive entropy only when a forecast exists.
  const info = candidate.information ?? (evidence ? practicePosterior(evidence).gain
    : retention === undefined ? 0 : binaryEntropy(retention));
  const risk = retention === undefined ? 0 : 1 - retention;
  const days = evidence && Number.isFinite(evidence.lastAtMs) ? Math.max(0, nowMs - evidence.lastAtMs) / DAY_MS : 0;
  const spacing = days / (days + 7);
  return { info, risk, spacing, score: 30 * info + 12 * risk + 6 * spacing };
}
