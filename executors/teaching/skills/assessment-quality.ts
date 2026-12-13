import { isRecord } from '@mangekyo/kernel';

export type QuestionQualityIssue = {
  readonly kind: 'missing-given' | 'conflicting-criterion';
  readonly detail: string;
};

export function assessmentQualityIssues(value: unknown): QuestionQualityIssue[] | undefined {
  if (!Array.isArray(value) || value.length > 4) return;
  const issues: QuestionQualityIssue[] = [];
  for (const row of value) {
    if (!isRecord(row) || (row.kind !== 'missing-given' && row.kind !== 'conflicting-criterion') ||
        typeof row.detail !== 'string' || !row.detail.trim() || row.detail.length > 500) return;
    issues.push({ kind: row.kind, detail: row.detail });
  }
  return issues;
}
