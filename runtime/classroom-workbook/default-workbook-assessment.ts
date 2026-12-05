import { assessWithAgent } from '../../executors/teaching/skills/assessment-skill.ts';
import { isLocalZeroCostProvider } from '../../executors/teaching/authoring-shared.ts';
import type { Json } from '../../kernel/src/host-api.ts';
import { loadSettings } from '../host-core/settings.ts';
import type { WorkbookAssessmentHost, WorkbookAssessmentRoute } from './workbook-assessment.ts';

function routeKeyPattern(routeId: string): boolean {
  return /^[a-zA-Z0-9_./:@-]{1,128}$/.test(routeId);
}

/**
 * Built-in default workbook-text-rubric@1 assessment host backed by the learner's
 * configured assessment model route (no external MANGEKYO_WORKBOOK_ASSESSMENT_MODULE needed).
 */
export function createDefaultWorkbookAssessmentHost(): WorkbookAssessmentHost {
  return {
    async resolveAssessmentRoute(routeId: string): Promise<WorkbookAssessmentRoute | null> {
      if (!routeKeyPattern(routeId)) return null;
      const settings = await loadSettings('assessment').catch(() => undefined);
      if (!settings?.baseUrl) return null;
      const hasModel = Boolean(settings.apiKey.trim() || isLocalZeroCostProvider(settings));
      if (!hasModel) return null;

      return {
        id: routeId,
        async reserve(_tx, charge) {
          return charge.maxOutputTokens > 0 && charge.inputBytes <= 256 * 1024;
        },
        async score({ providerEffectId, prompt, rubric, maximum, answer, moduleScope, requiredActor, criterionRef, paragraphs }, dispatch): Promise<Json> {
          const rubricText = maximum !== null ? `总分 ${maximum} 分\n${rubric}` : rubric;
          const result = await assessWithAgent(
            { question: prompt, rubric: rubricText, answer,
              ...(moduleScope ? { moduleScope } : {}), ...(requiredActor ? { requiredActor } : {}),
              ...(criterionRef && paragraphs ? { criterionRef, paragraphs } : {}) },
            {
              provider: settings,
              runEffect: async (step, invoke) => invoke(`${providerEffectId}-${step.index}`, dispatch),
              requireDispatch: true,
              onProgress: async () => {},
            },
          );
          const reportedModel = result.reportedModel || settings.model || 'default-assessment';
          if (result.verdict === 'pending') {
            return { state: 'insufficient-evidence', reportedModel };
          }
          const earned = result.score?.earned
            ?? (maximum !== null
              ? (result.verdict === 'correct' ? maximum : result.verdict === 'partial' ? Math.round((maximum / 2) * 100) / 100 : 0)
              : null);
          const quote = result.evidence[0]?.trim() || answer.trim().slice(0, 160);
          return {
            state: maximum === null ? 'qualitative' : 'scored',
            reportedModel,
            feedback: result.feedback || '已按评分标准完成评阅。',
            ...(quote ? { quote } : {}),
            ...(result.materialEvidence ? { materialEvidence: result.materialEvidence.map(link => ({ ...link, charSpan: [...link.charSpan] })) } : {}),
            ...(earned !== null ? { earned } : {}),
            ...(result.errorStage ? { error_stage: result.errorStage } : {}),
          };
        },
      };
    },
  };
}
