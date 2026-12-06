import { isLocalZeroCostProvider } from '../../../executors/teaching/authoring-shared.ts';
import { assessWithAgent } from '../../../executors/teaching/skills/assessment-skill.ts';
import type { Json } from '../../../kernel/src/host-api.ts';
import { loadSettings, runAuthorizedModelRoute } from '../core/index.ts';
import type { WorkbookAssessmentHost, WorkbookAssessmentRoute } from './workbook-assessment.ts';

export function createDefaultWorkbookAssessmentHost(): WorkbookAssessmentHost {
  return {
    async resolveAssessmentRoute(routeId: string): Promise<WorkbookAssessmentRoute | null> {
      if (!/^[a-zA-Z0-9_./:@-]{1,128}$/.test(routeId)) return null;
      const settings = await loadSettings('assessment').catch(() => undefined);
      if (!settings?.baseUrl || !(settings.apiKey.trim() || isLocalZeroCostProvider(settings))) return null;
      return {
        id: routeId,
        reserve: async (_tx, charge) => charge.maxOutputTokens > 0 && charge.inputBytes <= 256 * 1024,
        async score({ providerEffectId, prompt, rubric, maximum, answer, moduleScope, requiredActor, criterionRef, paragraphs }, dispatch): Promise<Json> {
          const { result, servedModelAudit } = await runAuthorizedModelRoute('assessment', async (route, audit) => {
            const hop = audit(undefined).fallbackHop;
            const assessed = await assessWithAgent(
              { question: prompt, rubric: maximum !== null ? `总分 ${maximum} 分\n${rubric}` : rubric, answer, ...(moduleScope ? { moduleScope } : {}), ...(requiredActor ? { requiredActor } : {}), ...(criterionRef && paragraphs ? { criterionRef, paragraphs } : {}) },
              { provider: route.provider, requireDispatch: true, onProgress: async () => {}, runEffect: async (step, invoke) => invoke(`${providerEffectId}-${hop}-${step.index}`, send => dispatch(send, route.authorize)) },
            );
            return { result: { result: assessed, servedModelAudit: audit(assessed.reportedModel) }, ...(assessed.reportedModel ? { servedModel: assessed.reportedModel } : {}) };
          });
          const modelReceipt = { reportedModel: result.reportedModel || servedModelAudit.requestedModel || 'default-assessment', servedModelAudit, ...(result.usage ? { usage: result.usage } : {}) };
          if (result.verdict === 'pending') return { state: 'insufficient-evidence', ...modelReceipt };
          const earned = result.score?.earned ?? (maximum !== null ? (result.verdict === 'correct' ? maximum : result.verdict === 'partial' ? Math.round((maximum / 2) * 100) / 100 : 0) : null);
          const quote = result.evidence[0]?.trim() || answer.trim().slice(0, 160);
          return {
            state: maximum === null ? 'qualitative' : 'scored', ...modelReceipt,
            feedback: result.feedback || '已按评分标准完成评阅。', ...(quote ? { quote } : {}),
            ...(result.materialEvidence ? { materialEvidence: result.materialEvidence.map(link => ({ ...link, charSpan: [...link.charSpan] })) } : {}),
            ...(earned !== null ? { earned } : {}), ...(result.errorStage ? { error_stage: result.errorStage } : {}),
          };
        },
      };
    },
  };
}
