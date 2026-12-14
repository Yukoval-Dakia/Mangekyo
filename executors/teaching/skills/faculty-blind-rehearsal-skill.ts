import type { BackgroundSkill } from '../authoring-shared.ts';
import { teachingSkillBody } from '../skill-content.ts';
import { cleanText, isRecord } from '@mangekyo/executor-agent-platform';

/** Context-clean blind rehearsal reviewer (no companion persona layer — C5 B1 strip). */
export type BlindRehearsalSkillInput = Readonly<{
  targetArtifactId: string;
  targetKind: 'textbook_page' | 'cheatsheet';
  artifactTitle: string;
  artifactBody: string;
  sources?: readonly Readonly<{ id: string; title: string; excerpt: string }>[];
  antiPatterns: readonly Readonly<{ id: string; summary: string }>[];
  localRubricOverlays: readonly Readonly<{ id: string; disciplineId: string; rule: string }>[];
  representationPlan?: Readonly<{ cognitiveBottleneck: string; visualInteractiveDesign: string }>;
}>;
export type BlindRehearsalFinding = Readonly<{
  severity: 'blocker' | 'warning';
  category: 'step_skip' | 'ambiguity' | 'anti_pattern' | 'rubric_violation' | 'factual' | 'presentation_clarity';
  detail: string;
  evidenceQuote?: string;
}>;
export type BlindRehearsalVerdict = Readonly<{ verdict: 'pass' | 'rework'; findings: readonly BlindRehearsalFinding[]; summary: string }>;

const FINDING_CATEGORIES = new Set([
  'step_skip', 'ambiguity', 'anti_pattern', 'rubric_violation', 'factual', 'presentation_clarity',
]);
const sysPrompt = teachingSkillBody('faculty-blind-rehearsal-skill');

function parseFinding(raw: unknown): BlindRehearsalFinding | null {
  if (!isRecord(raw)) return null;
  const detail = cleanText(raw.detail, 400);
  const evidenceQuote =
    typeof raw.evidenceQuote === 'string' && raw.evidenceQuote.trim() && Array.from(raw.evidenceQuote).length <= 80
      ? raw.evidenceQuote
      : undefined;
  if (!detail || !evidenceQuote || !FINDING_CATEGORIES.has(String(raw.category))) return null;
  return {
    severity: raw.severity === 'warning' ? 'warning' : 'blocker',
    category: raw.category as BlindRehearsalFinding['category'],
    detail,
    evidenceQuote,
  };
}

export const facultyBlindRehearsalSkill: BackgroundSkill<BlindRehearsalSkillInput, BlindRehearsalVerdict> = {
  id: 'faculty-blind-rehearsal-v1',
  mode: 'background_deep',
  cacheTtl: '5m',
  recipe: 'faculty-blind-rehearsal-skill',
  autoRepairRounds: 0,
  buildPrompt: input => [
    { role: 'system', content: sysPrompt },
    {
      role: 'user',
      content:
        '请盲审以下稿件并输出 JSON：\n' +
        JSON.stringify({
          targetKind: input.targetKind,
          artifactTitle: input.artifactTitle,
          artifactBody: input.artifactBody.slice(0, 24_000),
          sources: input.sources,
          antiPatterns: input.antiPatterns.slice(0, 24),
          localRubricOverlays: input.localRubricOverlays.slice(0, 24),
          ...(input.representationPlan ? { representationPlan: input.representationPlan } : {}),
        }),
    },
  ],
  parse(extracted, _raw, input) {
    if (!Array.isArray(extracted.findings) || extracted.findings.length > 8) throw new Error('盲审发现数无效。');
    const findings: BlindRehearsalFinding[] = [];
    for (const raw of extracted.findings) {
      const finding = parseFinding(raw);
      if (
        !finding?.evidenceQuote ||
        !input ||
        (!input.artifactBody.includes(finding.evidenceQuote) && !input.artifactTitle.includes(finding.evidenceQuote))
      ) {
        throw new Error('盲审发现缺少可核对的稿件引文。');
      }
      findings.push(finding);
    }
    const checked = extracted.checkedSources;
    const sourcesCovered =
      input.sources === undefined ||
      Boolean(
        input.sources.length &&
          Array.isArray(checked) &&
          input.sources.every(s =>
            checked.some(
              i =>
                isRecord(i) &&
                i.id === s.id &&
                typeof i.quote === 'string' &&
                i.quote.trim().length >= 4 &&
                i.quote.length <= 120 &&
                s.excerpt.includes(i.quote),
            ),
          ),
      );
    const verdict: BlindRehearsalVerdict['verdict'] =
      extracted.verdict === 'pass' && !findings.some(f => f.severity === 'blocker') && sourcesCovered ? 'pass' : 'rework';
    return {
      verdict,
      findings,
      summary: cleanText(extracted.summary, 400) || (verdict === 'pass' ? '未发现阻碍交付的问题。' : '盲审发现需要返工的问题。'),
    };
  },
};
