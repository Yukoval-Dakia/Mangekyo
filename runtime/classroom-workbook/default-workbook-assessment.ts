import { assessWithAgent } from '../../executors/teaching/skills/assessment-skill.ts';
import { isLocalZeroCostProvider } from '../../executors/teaching/authoring-shared.ts';
import type { Json } from '../../kernel/src/host-api.ts';
import { runAuthorizedModelRoute } from '../host-core/endpoint-kit.ts';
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
          const { result, servedModelAudit } = await runAuthorizedModelRoute('assessment', async (route, audit) => {
            const hop = audit(undefined).fallbackHop;
            const result = await assessWithAgent(
              { question: prompt, rubric: rubricText, answer,
                ...(moduleScope ? { moduleScope } : {}), ...(requiredActor ? { requiredActor } : {}),
                ...(criterionRef && paragraphs ? { criterionRef, paragraphs } : {}) },
              {
                provider: route.provider,
                runEffect: async (step, invoke) => invoke(`${providerEffectId}-${hop}-${step.index}`,
                  send => dispatch(send, route.authorize)),
                requireDispatch: true,
                onProgress: async () => {},
              },
            );
            return { result: { result, servedModelAudit: audit(result.reportedModel) },
              ...(result.reportedModel ? { servedModel: result.reportedModel } : {}) };
          });
          const reportedModel = result.reportedModel || servedModelAudit.requestedModel || 'default-assessment';
          const modelReceipt = { reportedModel, servedModelAudit, ...(result.usage ? { usage: result.usage } : {}) };
          if (result.verdict === 'pending') {
            return { state: 'insufficient-evidence', ...modelReceipt };
          }
          const earned = result.score?.earned
            ?? (maximum !== null
              ? (result.verdict === 'correct' ? maximum : result.verdict === 'partial' ? Math.round((maximum / 2) * 100) / 100 : 0)
              : null);
          const quote = result.evidence[0]?.trim() || answer.trim().slice(0, 160);
          return {
            state: maximum === null ? 'qualitative' : 'scored',
            ...modelReceipt,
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
