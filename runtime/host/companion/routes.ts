import { commandId, type Db } from '@mangekyo/kernel/host-api';
import {
  companionPersonaType, effectiveCompanionPersona, formatPersonaPrompt, isTemporaryFullSupportActive,
  normalizeCompanionPersona, parseCompanionPersona, savePersonaCommand, withTemporaryFullSupport,
} from '@mangekyo/module-companion/views/persona';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { endpointRequestId, RequestError, sendJson, type RoutePack } from '../core/endpoint-kit.ts';
import { companionPersonaId, stableId, studioHost, studioLearner, studioModule, ulidExact } from '../core/identity.ts';
import { openClaimFact } from '../research/memory-overview.ts';
import type { openMemoryManagement } from './memory-management.ts';
import { openMemoryNetwork } from '../research/memory-network.ts';
import { readCompanionSessionReconciliation } from './reconciliation.ts';
import { undoActivityAction } from './activity-management.ts';
import { caseId, getSession, recentConversations, type openStudio } from './sessions.ts';
import { correctionUnavailable, previewOriginalAnswer, requestedOriginalAnswer } from './original-answer.ts';
import { respondToInteraction } from './interactions.ts';
import { explainSelection } from './inline-gloss.ts';
import { invalidSurface } from './surface-request.ts';
import { postSurface } from './surface-actions.ts';
import { getSurfacePlan, postSurfaceView, surfacePlanPath } from './surface-plan.ts';
import { authorizeInteraction, serveSessionEvents } from './stream.ts';
import type { openWorkspaceAccess } from './workspace-access.ts';

function knownMountIds(query: URLSearchParams) {
  const ids = query.getAll('knownMountIds');
  if (ids.length > 64 || ids.some(id => !ulidExact.test(id))) throw new RequestError(400, '作品已见标识无效或过多。');
  return new Set(ids);
}

export type CompanionRouteDeps = {
  readonly paperRead: Parameters<typeof openMemoryNetwork>[1];
  readonly db: Db; readonly studio: Awaited<ReturnType<typeof openStudio>>;
  readonly workspace: ReturnType<typeof openWorkspaceAccess>; readonly memoryManagement: ReturnType<typeof openMemoryManagement>;
};

export function createCompanionRoutePack({ db, studio, workspace, memoryManagement, paperRead }: CompanionRouteDeps): RoutePack {
  return ({ raw, get, post, put, getOne, putOne, postOne, offline, abortablePost }) => {
    get(surfacePlanPath, (_p, url) => getSurfacePlan(db, url.searchParams));
    post(surfacePlanPath + '/view', (input, _params, req) => {
      if (req.url?.includes('?')) throw invalidSurface();
      return postSurfaceView(db, input);
    });
    for (const op of ['claim', 'visible', 'release', 'feedback', 'events']) {
      post(surfacePlanPath + '/' + op, (input, _params, req) => {
        if (req.url?.includes('?')) throw invalidSurface();
        return postSurface(db, op, input);
      });
    }
    get('/api/workspace/access', (_p, url) => workspace.list(url.searchParams));
    getOne('/api/workspace/records/:ulid/flow', id => workspace.flow(id));
    get('/api/workspace/records/:ulid/title', ([id], url) => studio.recordTitle(id!, url.searchParams));
    get('/api/workspace/access/providers', () => workspace.providers());
    get('/api/workspace/access/records/:ulid', ([id], url) => workspace.record(id!, url.searchParams));
    putOne('/api/workspace/access/records/:ulid', (id, input) => workspace.setTeaching(id, input));
    postOne('/api/workspace/observations/:ulid/undo', (id, input) => workspace.undoObservation(id, input));
    offline('/api/workspace/questions/:ulid/undo', (input, watermark, [id]) => workspace.undoQuestion(id!, input, watermark));
    putOne('/api/workspace/access/providers/:slug', (id, input) => workspace.setProvider(id, input));
    get('/api/memory/claims', (_p, url) => memoryManagement.list(url.searchParams.get('before')));
    post('/api/companion/activity/undo', input => undoActivityAction(db, String(input.undo_token ?? '')));
    postOne('/api/memory/claims/sources/:ulid/revoke', (id, input) => memoryManagement.revokeSource(id, input));
    postOne('/api/memory/claims/:ulid', (id, input) => memoryManagement.manage(id, input));
    postOne('/api/memory/claims/:ulid/undo', (id, input) => memoryManagement.undo(id, input));

    const memoryNetwork = openMemoryNetwork(db, paperRead);
    get('/api/memory/process-traces', () => memoryNetwork.conceptTraces());
    getOne('/api/memory/process-traces/:ulid', id => memoryNetwork.conceptTraces(id));
    post('/api/memory/preferences', input => memoryNetwork.mutatePreference('declare', input));
    postOne('/api/memory/preferences/:ulid', (id, input) =>
      memoryNetwork.mutatePreference(input.action === 'retract' ? 'retract' : input.action === 'purposes' ? 'purposes' : 'revise', { ...input, id }),
    );
    post('/api/memory/rebuttals', input => memoryNetwork.declareCognitiveRebuttal(input));
    postOne('/api/memory/rebuttals/:ulid/undo', (id, input) => memoryNetwork.undoCognitiveRebuttal(id, input));
    const readPersona = () => studioHost(db).snapshot(async tx => {
      const fact = await openClaimFact(tx, companionPersonaId, 'storage');
      const row = fact?.type === companionPersonaType ? fact : undefined;
      const raw = normalizeCompanionPersona(row?.value);
      const persona = effectiveCompanionPersona(raw, new Date().toISOString());
      return {
        persona, revision: row?.ref.rev ?? 0, promptPreview: formatPersonaPrompt(persona),
        redlineNote: '仅调表达，不改防剧透与安全红线。',
        temporaryFullSupportActive: isTemporaryFullSupportActive(persona, new Date().toISOString()),
      };
    });
    get('/api/me/persona', readPersona);
    put('/api/me/persona', async input => {
      let data: ReturnType<typeof parseCompanionPersona>;
      const current = await readPersona();
      try {
        if (typeof input.updateAddress === 'string') {
          data = parseCompanionPersona({ ...current.persona, addressAs: input.updateAddress });
        } else if (input.restoreBaseline === true) {
          data = parseCompanionPersona({ addressAs: current.persona.addressAs });
        } else if (typeof input.temporaryFullSupport === 'boolean') {
          data = withTemporaryFullSupport(current.persona, input.temporaryFullSupport, new Date().toISOString());
        } else {
          const parsed = parseCompanionPersona(input.persona ?? input);
          const until = current.persona.temporaryFullSupportUntil;
          if (parsed.temporaryFullSupportUntil && Date.parse(parsed.temporaryFullSupportUntil) > Date.now()) {
            throw new Error('请使用临时支持开关。');
          }
          data = until && !parsed.temporaryFullSupportUntil ? { ...parsed, temporaryFullSupportUntil: until } : parsed;
        }
      }
      catch (err) { throw new RequestError(400, err instanceof Error ? err.message : '同伴人格格式无效。'); }
      const handle = studioHost(db).boundHandler([await studioModule('companion')], createStudioCommandHooks());
      await handle({
        purpose: 'storage', type: savePersonaCommand,
        id: commandId(stableId('save-persona', studioLearner, String(current.revision), JSON.stringify(data))),
        input: { id: companionPersonaId, revision: current.revision, data },
      });
      return { ok: true, ...(await readPersona()) };
    });

    get('/api/conversations', () => recentConversations(db));
    const turnTail = (i: Record<string, unknown>) =>
      [
        endpointRequestId(i), i.mcpGrants, i.route, i.currentObject, i.allowBackgroundUnderstanding,
        i.scratchDraft, i.pacing, i.textbookAsk,
      ] as const;
    post('/api/sessions', async i => {
      const selected = caseId(i.caseId), req = endpointRequestId(i);
      const intent = selected === 'companion' && requestedOriginalAnswer(i.question);
      if (intent && i.scratchDraft) throw new RequestError(409, '请先保留草稿，再打开原卷更正原答。');
      if (intent) return i.currentObject ? correctionUnavailable() : previewOriginalAnswer(db, req, intent, i.attachment);
      return studio.start(
        selected, req, i.question, i.attachment, i.mcpGrants, i.route, i.currentObject, i.allowBackgroundUnderstanding,
        i.scratchDraft, i.pacing, i.textbookAsk,
      );
    }, 202);
    raw('GET', '/api/sessions/:ulid/events', (_req, res, [id], url) =>
      serveSessionEvents(db, id!, url.searchParams.get('watchMounts') === '1', res, knownMountIds(url.searchParams), {
        includeMounts: url.searchParams.get('includeMounts') === '1',
      }),
    );
    get('/api/sessions/:ulid', ([id], url) => getSession(db, id!, knownMountIds(url.searchParams)));
    abortablePost('/api/sessions/:ulid/gloss', (input, signal, [id]) => explainSelection(db, id!, input, signal));
    getOne('/api/sessions/:ulid/reconciliation', id => readCompanionSessionReconciliation(db, id));
    postOne('/api/interactions/:ulid/respond', async (id, input) =>
      respondToInteraction(db, await studioModule('activity'), id, input, studio.requeueTurn,
        (session, turn, opts) => authorizeInteraction(db, session, turn, opts)), 202);
    postOne('/api/sessions/:ulid/abandon', async (id, input) => ({
      abandoned: typeof input.turnId === 'string' && ulidExact.test(input.turnId) &&
        await studio.abandonInteraction(id, input.turnId, 'interaction_ended'),
    }));
    postOne('/api/sessions/:ulid/answers', async (id, i) => {
      const intent = requestedOriginalAnswer(i.answer);
      if (intent) {
        const session = await getSession(db, id);
        if (session.caseId === 'companion') {
          if (session.currentTurnId !== i.parentId || session.status === 'pending' || i.scratchDraft)
            throw new RequestError(409, '请等当前回复结束并核对题卡，再更正原答。');
          if (session.privacyProfile === 'turn_only' || session.currentObject || i.currentObject) return correctionUnavailable();
          return previewOriginalAnswer(db, endpointRequestId(i), intent, session.attachment);
        }
      }
      return studio.answer(id, i.parentId, i.answer, ...turnTail(i));
    }, 202);
    raw('POST', '/api/sessions/:ulid/cancel', async (_req, res, [id]) => sendJson(res, 200, await studio.cancel(id!)));
  };
}
