import { isLocalZeroCostProvider } from '@mangekyo/teaching/authoring-shared';
import { assessWithAgent } from '@mangekyo/teaching/skills/assessment-skill';
import type { WorkbookAssessmentDestination } from '@mangekyo/module-activity/views/workbook-values';
import { loadSettings, readWorkspaceAccess, RequestError, runAuthorizedModelRoute, workspaceGrantRevision } from '../core/index.ts';
import type { WorkbookAssessmentRoute } from './workbook-assessment.ts';

type Profile = Awaited<ReturnType<typeof loadSettings>>['providers'][number];
type SkillOptions = Pick<Parameters<typeof assessWithAgent>[1], 'verifyPython'>;

function directlyAuthorized(profile: Profile, destination?: WorkbookAssessmentDestination) {
  if (destination && (profile.id !== destination.providerId || profile.baseUrl !== destination.baseUrl ||
      profile.model !== destination.model || profile.protocol !== destination.protocol ||
      profile.credentialRevision !== destination.accountRevision)) return false;
  if (isLocalZeroCostProvider(profile)) return 'local-assessment';
  if (!profile.apiKey.trim()) return false;
  return destination ? 'approved-assessment' : undefined;
}

export async function canAutomaticallyGrade(settings: Awaited<ReturnType<typeof loadSettings>>) {
  if (isLocalZeroCostProvider(settings)) return true;
  const active = settings.providers.find(p => p.id === settings.activeProviderId);
  return Boolean(active?.apiKey.trim() &&
    await readWorkspaceAccess().then(access => workspaceGrantRevision(access.routes, active), () => undefined));
}

export function matchesAssessmentDestination(
  settings: Awaited<ReturnType<typeof loadSettings>>, destination: WorkbookAssessmentDestination | undefined,
) {
  const active = settings.providers.find(p => p.id === settings.activeProviderId);
  return Boolean(destination && active && directlyAuthorized(active, destination) === 'approved-assessment');
}

export async function assessmentModelRoute(destination?: WorkbookAssessmentDestination) {
  const settings = await loadSettings('assessment').catch(() => undefined);
  if (!settings) return;
  const grants = await readWorkspaceAccess().then(access => access.routes, () => ({}));
  const candidates = new Set([settings.activeProviderId, ...(settings.fallbackRoutes?.assessment ?? [])]);
  const profiles = settings.providers.filter(p => candidates.has(p.id) && p.baseUrl && (p.apiKey.trim() || isLocalZeroCostProvider(p)));
  const localOnly = isLocalZeroCostProvider(settings);
  const authorization = (profile: Profile) => {
    if (localOnly && !isLocalZeroCostProvider(profile)) return false;
    return directlyAuthorized(profile, destination);
  };
  const automatic = profiles.some(profile => {
    const allowed = authorization(profile);
    return allowed !== false && (isLocalZeroCostProvider(profile) || workspaceGrantRevision(grants, profile));
  });
  if (!automatic && !profiles.some(profile => Boolean(authorization(profile)))) return;
  return { automatic, authorization };
}

export function scoreWithAgent(options: SkillOptions, assessmentAuthorization: (profile: Profile) => string | false | undefined) {
  const score: WorkbookAssessmentRoute['score'] = async (input, dispatch) => {
    const { providerEffectId, prompt, rubric, maximum, answer, moduleScope, requiredActor, criterionRef, paragraphs } = input;
    if (!answer.trim()) return { state: 'insufficient-evidence', reportedModel: 'assessment' };
    const routed = await runAuthorizedModelRoute('assessment', async (route, audit) => {
      const hop = audit(undefined).fallbackHop;
      const assessed = await assessWithAgent({
        question: prompt, rubric, maximum, answer, ...(input.context && { context: input.context }),
        ...(moduleScope && { moduleScope }), ...(requiredActor && { requiredActor }),
        ...(criterionRef && paragraphs && { criterionRef, paragraphs }),
      }, {
        ...options, provider: route.provider, requireDispatch: true, maxOutputTokens: input.maxOutputTokens,
        runEffect: async (step, invoke) =>
          invoke(`${providerEffectId}-${hop}-${step.index}`, send => dispatch(send, route.authorize)),
      });
      return {
        result: { result: assessed, servedModelAudit: audit(assessed.reportedModel) },
        ...(assessed.reportedModel && { servedModel: assessed.reportedModel }),
      };
    }, { assessmentAuthorization }).catch((error: unknown) => {
      if (error instanceof RequestError && error.responseCode === 'provider_not_authorized') return null;
      throw error;
    });
    if (!routed) return { state: 'route-unavailable' };
    const { result, servedModelAudit } = routed;
    const modelReceipt = {
      reportedModel: result.reportedModel || servedModelAudit.requestedModel || 'default-assessment',
      servedModelAudit,
      ...(result.usage && { usage: result.usage }),
    };
    if (result.verdict === 'pending' || (maximum !== null && !result.score)) {
      return { state: 'insufficient-evidence', ...modelReceipt };
    }
    const earned = result.score?.earned;
    const quote = result.evidence[0] || answer.trim().slice(0, 160);
    return {
      state: maximum === null ? 'qualitative' : 'scored',
      ...modelReceipt,
      feedback: result.feedback || '已完成批改。',
      ...(result.checks && { checks: result.checks }),
      ...(result.qualitySignals && { qualitySignals: result.qualitySignals }),
      ...(quote && { quote }),
      ...(result.materialEvidence && {
        materialEvidence: result.materialEvidence.map(link => ({ ...link, charSpan: [...link.charSpan] })),
      }),
      ...(earned !== undefined && { earned }),
      ...(result.errorStage && { error_stage: result.errorStage }),
    };
  };
  return score;
}
