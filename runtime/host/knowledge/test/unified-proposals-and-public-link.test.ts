import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { commandId, createCommandHandler, createPropagationHooks, defineModule, factId, type Json } from '@mangekyo/kernel/host-api';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import playbookFact from '../../../../modules/learner/facts/playbook.ts';
import retirePlaybookCmd from '../../../../modules/learner/commands/retire-playbook.ts';
import { createHttpRouteKit, type CompiledHttpRoute } from '../../core/http-kit.ts';
import type { StudioRouteKit } from '../../core/context.ts';
import { stableId, studioLearner, studioModule } from '../../core/identity.ts';
import { createKnowledgeRoutePack, type KnowledgeRouteDeps } from '../routes.ts';

vi.mock('../../core/identity.ts', async importOriginal => {
  const orig = await importOriginal<typeof import('../../core/identity.ts')>();
  return {
    ...orig,
    async studioModule(name: string) {
      try { return await orig.studioModule(name); }
      catch (err) {
        if (name !== 'learner') throw err;
        return {
          module: defineModule({ name: 'learner' }),
          facts: new Map([[playbookFact.type, playbookFact]]),
          commands: new Map([[retirePlaybookCmd.type, retirePlaybookCmd]]),
          slots: new Map(),
          derivers: new Map(),
        };
      }
    },
  };
});

function mountKnowledgeRoutes(deps: Partial<KnowledgeRouteDeps>) {
  const routes: CompiledHttpRoute[] = [];
  let pendingBody: Record<string, unknown> = {};
  const kit = createHttpRouteKit(routes, {
    readJson: async () => pendingBody,
    parseWatermark: () => '0',
  });
  const relationReview = deps.relationReview ?? {
    list: vi.fn(async () => ({ items: [] })),
    accept: vi.fn(async (id: string) => ({ status: 'confirmed', delegated: 'relationReview.accept', id })),
    reject: vi.fn(async (id: string) => ({ status: 'rejected', delegated: 'relationReview.reject', id })),
  };
  const textbook = deps.textbook ?? ({
    proposal: vi.fn(async (_scope: unknown, id: string, input?: { blockIds?: string[] }) =>
      input ? { status: input.blockIds?.length ? 'confirmed' : 'rejected', id, blockIds: input.blockIds } : { blockIds: ['b1', 'b2'] },
    ),
  } as unknown as KnowledgeRouteDeps['textbook']);
  const fullDeps = {
    iqdb: {} as KnowledgeRouteDeps['iqdb'],
    textbook,
    relationReview,
    organizer: {} as KnowledgeRouteDeps['organizer'],
    jobs: {} as KnowledgeRouteDeps['jobs'],
    ...deps,
  } as KnowledgeRouteDeps;
  createKnowledgeRoutePack(fullDeps)(kit as StudioRouteKit);
  return {
    relationReview,
    textbook,
    async post(path: string, body: Record<string, unknown> = {}) {
      const route = routes.find(r => r.method === 'POST' && r.match(path));
      if (!route) throw new Error(`Route not mounted: POST ${path}`);
      const params = route.match(path)!;
      pendingBody = body;
      let status = 200;
      let payload = '';
      const req = Object.assign(Readable.from([]), { headers: { 'content-type': 'application/json' }, url: path }) as unknown as IncomingMessage;
      const res = {
        writeHead(code: number) { status = code; return this; },
        end(chunk?: string) { payload = chunk ?? ''; return this; },
        once() { return this; },
      } as unknown as ServerResponse;
      try {
        await route.action(req, res, params, new URL(`http://studio${path}`));
        return { status, body: payload ? JSON.parse(payload) : null };
      } catch (error) {
        const err = error as { status?: number; message?: string; code?: string };
        return { status: err.status ?? 500, body: { error: err.message ?? String(error), code: err.code } };
      }
    },
  };
}

describe('unified /api/proposals/:id/{accept,reject}, retire_playbook fix, and mounted public-link route', () => {
  it('approves and rejects proposals across content, textbook, relation-review, and learner.retirePlaybook without 409 on replay', { timeout: 25_000 }, async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const [contentMod, learnerMod] = await Promise.all([studioModule('content'), studioModule('learner')]);
      const handle = createCommandHandler(db, { modules: [contentMod, learnerMod], hooks: createPropagationHooks([]) });
      const api = mountKnowledgeRoutes({ db });

      // Seed a material fact so content.createKnowledgeEntity has a real authorized sourceUse
      const materialId = factId(stableId('uprop-material-1'));
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
        await tx.insert('facts', {
          learner_id: studioLearner, id: materialId, type: 'content.material', current_rev: 1, access_epoch: 0,
          purpose: ['storage', 'teaching'], sticky: false, retracted_rev: null, created_tick: tick, changed_tick: tick,
        });
        await tx.insert('fact_revs', {
          learner_id: studioLearner, fact_id: materialId, rev: 1, data: JSON.stringify({ title: '数学笔记', text: '二次函数定义' }),
          purpose: ['storage', 'teaching'], sticky: false, source_derivation_id: null, kind: 'value',
          author: 'learner', command_id: materialId, tick, corrects_rev: null,
        });
      }));

      // 1) Companion creates a destructive content.createKnowledgeEntity proposal (same proposals table path as evolveGraph/merge/questionMeta)
      const entityId = factId(stableId('uprop-entity-1'));
      const entityPropId = commandId(stableId('uprop-cmd-entity-1'));
      const entityInput = (id: string, name: string): Json => ({
        id, purpose: 'storage',
        entity: { kind: 'concept', canonicalName: name, aliases: [], merged_into: null },
        resolution: { decision: 'no-match', reason: '新概念', candidates: [], sourceUses: [{ id: materialId, rev: 1, accessEpoch: '0' }] },
      });
      await handle({
        learner: studioLearner, id: entityPropId, type: 'content.createKnowledgeEntity', actor: 'companion', purpose: 'storage',
        input: entityInput(entityId, '二次函数'),
      });
      const accepted = await api.post(`/api/proposals/${entityPropId}/accept`, {});
      expect(accepted.status).toBe(200);
      expect(accepted.body).toMatchObject({ status: 'confirmed', proposalId: entityPropId, commandType: 'content.createKnowledgeEntity' });
      // Idempotent accept replay returns 200 instead of 409
      const replayed = await api.post(`/api/proposals/${entityPropId}/accept`, {});
      expect(replayed.status).toBe(200);
      expect(replayed.body.commandId).toBe(accepted.body.commandId);
      // Rejecting an already-accepted proposal returns 409
      const conflictReject = await api.post(`/api/proposals/${entityPropId}/reject`, {});
      expect(conflictReject.status).toBe(409);

      // 2) Reject path on a second pending proposal
      const entityId2 = factId(stableId('uprop-entity-2'));
      const entityPropId2 = commandId(stableId('uprop-cmd-entity-2'));
      await handle({
        learner: studioLearner, id: entityPropId2, type: 'content.createKnowledgeEntity', actor: 'companion', purpose: 'storage',
        input: entityInput(entityId2, '待拒绝实体'),
      });
      const rejected = await api.post(`/api/proposals/${entityPropId2}/reject`, {});
      expect(rejected.status).toBe(200);
      expect(rejected.body).toMatchObject({ status: 'rejected', proposalId: entityPropId2, wrote: [] });

      // 3) Delegated content.createKnowledgeEdge -> relationReview.accept / reject
      const edgePropId = commandId(stableId('uprop-cmd-edge-1'));
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
        const receipt = { commandId: edgePropId, state: 'proposed', wrote: [], proposals: [edgePropId] };
        await tx.insert('commands', {
          learner_id: studioLearner, id: edgePropId, type: 'content.createKnowledgeEdge',
          input: JSON.stringify({ actor: 'companion', purpose: 'storage', input: { id: factId(stableId('edge-1')) } }),
          state: 'proposed', receipt: JSON.stringify(receipt), tick,
        });
        await tx.insert('proposals', {
          learner_id: studioLearner, command_id: edgePropId, source_derivation_id: null,
          input: JSON.stringify({ id: factId(stableId('edge-1')) }), state: 'pending', created_tick: tick, decided_tick: null, error: null,
        });
      }));
      const edgeAccepted = await api.post(`/api/proposals/${edgePropId}/accept`, {});
      expect(edgeAccepted.status).toBe(200);
      expect(edgeAccepted.body).toMatchObject({ status: 'confirmed', delegated: 'relationReview.accept', id: edgePropId });

      // 4) Delegated content.reviseTextbookPage -> textbook.proposal
      const pageId = factId(stableId('uprop-tb-page-1'));
      const tbPropId = commandId(stableId('uprop-cmd-tb-1'));
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
        const receipt = { commandId: tbPropId, state: 'proposed', wrote: [], proposals: [tbPropId] };
        await tx.insert('commands', {
          learner_id: studioLearner, id: tbPropId, type: 'content.reviseTextbookPage',
          input: JSON.stringify({ actor: 'companion', purpose: 'storage', input: { id: pageId } }),
          state: 'proposed', receipt: JSON.stringify(receipt), tick,
        });
        await tx.insert('proposals', {
          learner_id: studioLearner, command_id: tbPropId, source_derivation_id: null,
          input: JSON.stringify({ id: pageId }), state: 'pending', created_tick: tick, decided_tick: null, error: null,
        });
      }));
      const tbAccepted = await api.post(`/api/proposals/${tbPropId}/accept`, {});
      expect(tbAccepted.status).toBe(200);
      expect(tbAccepted.body).toMatchObject({ status: 'confirmed', id: tbPropId, blockIds: ['b1', 'b2'] });
      const tbRejected = await api.post(`/api/proposals/${tbPropId}/reject`, {});
      expect(tbRejected.status).toBe(200);
      expect(tbRejected.body).toMatchObject({ status: 'rejected', id: tbPropId, blockIds: [] });

      // 5) retire_playbook via gardening ID (`yellow:retire_playbook:...`) + sticky 403 + idempotent replay (no 409!)
      const pbId = factId(stableId('uprop-pb-1'));
      const stickyPbId = factId(stableId('uprop-pb-sticky'));
      const governedId = factId(stableId('uprop-pb-governed'));
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
        for (const id of [pbId, stickyPbId, governedId]) {
          const sticky = id === stickyPbId;
          const data = { version: 1, title: '旧策略', scope: 'math', strategy: '试错', governance: { sticky: id === governedId } };
          await tx.insert('facts', {
            learner_id: studioLearner, id, type: 'learner.playbook', current_rev: 1, access_epoch: 0,
            purpose: ['storage', 'background-research'], sticky, retracted_rev: null, created_tick: tick, changed_tick: tick,
          });
          await tx.insert('fact_revs', {
            learner_id: studioLearner, fact_id: id, rev: 1, data: JSON.stringify(data),
            purpose: ['storage', 'background-research'], sticky, source_derivation_id: null, kind: 'value',
            author: 'learner', command_id: id, tick, corrects_rev: null,
          });
        }
      }));
      for (const protectedId of [stickyPbId, governedId]) {
        const stickyProposal = encodeURIComponent(`yellow:retire_playbook:retire-playbook/${protectedId}/1`);
        const stickyRes = await api.post(`/api/proposals/${stickyProposal}/accept`, {});
        expect(stickyRes.status).toBe(403);
        expect(stickyRes.body.error).toMatch(/sticky/);
      }

      const retireProposal = encodeURIComponent(`yellow:retire_playbook:retire-playbook/${pbId}/1`);
      const retireReject = await api.post(`/api/proposals/${retireProposal}/reject`, {});
      expect(retireReject.status).toBe(200);
      expect(retireReject.body).toMatchObject({ status: 'rejected', commandType: 'learner.retirePlaybook' });

      const retireAccept = await api.post(`/api/proposals/${retireProposal}/accept`, {});
      expect(retireAccept.status).toBe(200);
      expect(retireAccept.body).toMatchObject({ status: 'confirmed', commandType: 'learner.retirePlaybook' });

      // Replay after playbook is already retracted must return 200 (fixing retire_playbook 409!)
      const retireReplay = await api.post(`/api/proposals/${retireProposal}/accept`, {});
      expect(retireReplay.status).toBe(200);
      expect(retireReplay.body.commandId).toBe(retireAccept.body.commandId);

      // 6) Destructive learner.retirePlaybook stored directly in proposals table -> accept + idempotent replay
      const pb2Id = factId(stableId('uprop-pb-2'));
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(async tick => {
        const data = { version: 1, title: '提案表退场策略', scope: 'math', strategy: '枚举', governance: { sticky: false } };
        await tx.insert('facts', {
          learner_id: studioLearner, id: pb2Id, type: 'learner.playbook', current_rev: 1, access_epoch: 0,
          purpose: ['storage', 'background-research'], sticky: false, retracted_rev: null, created_tick: tick, changed_tick: tick,
        });
        await tx.insert('fact_revs', {
          learner_id: studioLearner, fact_id: pb2Id, rev: 1, data: JSON.stringify(data),
          purpose: ['storage', 'background-research'], sticky: false, source_derivation_id: null, kind: 'value',
          author: 'learner', command_id: pb2Id, tick, corrects_rev: null,
        });
      }));
      const pbPropId = commandId(stableId('uprop-cmd-pb-2'));
      await handle({
        learner: studioLearner, id: pbPropId, type: 'learner.retirePlaybook', actor: 'companion', purpose: 'storage',
        input: { id: pb2Id, expectedRev: 1 },
      });
      const pbPropAccept = await api.post(`/api/proposals/${pbPropId}/accept`, {});
      expect(pbPropAccept.status).toBe(200);
      expect(pbPropAccept.body).toMatchObject({ status: 'confirmed', proposalId: pbPropId, commandType: 'learner.retirePlaybook' });
      const pbPropReplay = await api.post(`/api/proposals/${pbPropId}/accept`, {});
      expect(pbPropReplay.status).toBe(200);
      expect(pbPropReplay.body.commandId).toBe(pbPropAccept.body.commandId);
    }, { postgres: false });
  });

  it('mounts POST /api/materials/:ulid/public-link and enforces SSRF, purpose, and replay through the route', { timeout: 20_000 }, async () => {
    const readPublicText = vi.fn(async (url: string) => ({ status: 'readable' as const, text: `正文:${url}` }));
    const publicLinkDeps = {
      learner: studioLearner,
      transport: { recipient: 'studio:public-link', readPublicText },
      lookup: async (h: string) => [{ address: h === 'priv.test' ? '10.0.0.5' : '93.184.216.34' }],
    };
    await withLearnerDatabase(studioLearner, async db => {
      const handle = createCommandHandler(db, { modules: [await studioModule('capture')], hooks: createPropagationHooks([]) });
      const okSource = factId(stableId('pl-route-ok'));
      const ssrfSource = factId(stableId('pl-route-ssrf'));
      for (const [id, url, purpose] of [
        [okSource, 'https://pub.test/doc#sec', ['storage', 'learning']],
        [ssrfSource, 'http://169.254.169.254/meta', ['storage', 'learning']],
      ] as const) {
        await handle({
          learner: studioLearner, id: commandId(stableId('pl-cmd', id)), type: 'capture.ingest', actor: 'learner', purpose: 'storage',
          input: {
            id, purpose: [...purpose],
            envelope: { kind: 'url', url, occurredAt: null, recordedAt: null, retentionPolicy: 'retained', originals: [], unit: { kind: 'capture', title: 'link', blocks: [] } },
          },
        });
      }
      const api = mountKnowledgeRoutes({ db, publicLinkDeps });
      const denied = await api.post(`/api/materials/${ssrfSource}/public-link`, { requestId: 'pl_req_ssrf', purpose: 'learning' });
      expect(denied.status).toBe(403);
      expect(readPublicText).not.toHaveBeenCalled();

      const ok = await api.post(`/api/materials/${okSource}/public-link`, { requestId: 'pl_req_ok01', purpose: 'learning' });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ kind: 'value', url: 'https://pub.test/doc#sec', result: { status: 'readable', text: '正文:https://pub.test/doc' } });
      expect(readPublicText).toHaveBeenCalledTimes(1);
    }, { postgres: false });
  });
});
