import { propose_revision } from '../core/propose-revision.ts';
import {
  commandId, deletionWatermark, factId, listFactsStatus, listLiveFactRows, stableId,
  type CommandId, type Db, type FactSnapshot, type Json, type JsonObject, type LearnerId, type Revision, type Tick,
} from '@mangekyo/kernel/host-api';
import { isCuriosityIsolated } from '@mangekyo/module-learner/views/curiosity-isolation';
import {
  authorTextbookWithModel, type ConceptAuthoringContext, type TextbookAuthorOptions,
  type TextbookEvidenceAuthority, type TextbookEvidencePurpose, type TextbookEvidenceSnapshot,
} from '@mangekyo/teaching/skills/textbook-author-skill';
import type { ExternalSourceRecipient } from '../core/context.ts';
import { createStudioExternalSourceGuard } from '../core/external-source-host.ts';
import { studioHost, studioLearner, ulidExact } from '../core/identity.ts';
import { purposeAllows } from '../core/read-support.ts';
import { buildAuthoredTextbookCommands } from './authoring.ts';
import { listMemoryHolds } from './memory-holds.ts';

export type HostTextbookEvidenceAuthorityParams = {
  readonly db: Db;
  readonly learner?: LearnerId;
  readonly purpose: TextbookEvidencePurpose;
  readonly maySend: ExternalSourceRecipient;
  readonly expectedDeletionWatermark: string;
  readonly snapshots?: ReadonlyMap<string, FactSnapshot>;
  readonly authorize?: () => Promise<void>;
  readonly signal?: AbortSignal;
};

export function createHostTextbookEvidenceAuthority(
  params: HostTextbookEvidenceAuthorityParams,
): TextbookEvidenceAuthority {
  const learner = params.learner ?? studioLearner;
  const host = studioHost(params.db, { learner });
  const guard = createStudioExternalSourceGuard(params.db);
  const recipient = params.maySend.recipientId ?? 'host-model';
  return {
    purpose: params.purpose,
    recipient,
    expectedDeletionWatermark: params.expectedDeletionWatermark,
    currentDeletionWatermark: () => host.snapshot(tx => deletionWatermark(tx)),
    async checkSource(req): Promise<TextbookEvidenceSnapshot | null> {
      params.signal?.throwIfAborted();
      if (params.authorize) {
        try {
          await params.authorize();
        } catch (error) {
          if (params.signal?.aborted) throw error;
          return null;
        }
      }
      if (!ulidExact.test(req.id)) return null;
      const expected = params.snapshots?.get(req.id);
      const live = await host.snapshot(async tx => {
        const id = factId(req.id);
        const [wm, held, statuses, rows] = await Promise.all([
          deletionWatermark(tx),
          listMemoryHolds(tx),
          listFactsStatus(tx, [id]),
          listLiveFactRows(tx, { ids: [id] }),
        ]);
        const status = statuses[0];
        if (!status) return { kind: 'missing' as const };
        if (status.retractedRev != null) {
          return {
            kind: 'retracted' as const,
            snapshot: {
              id: req.id, rev: status.currentRev, accessEpoch: status.accessEpoch,
              purposes: [], held: held.has(id), retracted: true, recipientAllowed: false, deletionWatermark: wm,
            } satisfies TextbookEvidenceSnapshot,
          };
        }
        const row = rows[0];
        if (!row) return { kind: 'missing' as const };
        const fact: FactSnapshot = {
          ref: { learner: tx.learner, id: row.id, rev: row.currentRev as Revision },
          type: row.type, value: row.data as Json, purpose: [...row.purpose], accessEpoch: row.accessEpoch as Tick,
        };
        const isHeld = held.has(id);
        const purposeOk = purposeAllows(fact.purpose, req.purpose);
        const curiosityBlocked = isCuriosityIsolated(fact);
        const epochDrifted = expected !== undefined && req.expectedEpoch === undefined &&
          fact.accessEpoch !== expected.accessEpoch;
        const maySendOk = !isHeld && !curiosityBlocked && !epochDrifted && purposeOk && params.maySend(fact);
        const isExternal = guard.isExternalSource(fact);
        let externalLocalOk = true;
        if (isExternal && maySendOk) {
          try {
            await guard.checkFact(tx, fact, req.purpose, params.maySend);
          } catch {
            externalLocalOk = false;
          }
        }
        return {
          kind: 'live' as const, wm, fact, isExternal, isHeld, purposeOk,
          recipientAllowed: maySendOk && externalLocalOk,
        };
      });
      if (live.kind === 'missing') return null;
      if (live.kind === 'retracted') return live.snapshot;
      let recipientAllowed = live.recipientAllowed;
      if (live.isExternal && recipientAllowed) {
        try {
          await guard.readScope(learner, params.signal ? { signal: params.signal } : {}).read(async (tx, check) => {
            await guard.verifyFact(tx, live.fact, req.purpose, check, false, params.maySend);
          });
        } catch (error) {
          if (params.signal?.aborted) throw error;
          recipientAllowed = false;
        }
      }
      const purposes = live.purposeOk
        ? [...new Set([...live.fact.purpose, req.purpose])]
        : [...live.fact.purpose];
      return {
        id: req.id,
        rev: live.fact.ref.rev,
        accessEpoch: live.fact.accessEpoch,
        purposes,
        held: live.isHeld,
        retracted: false,
        recipientAllowed,
        deletionWatermark: live.wm,
      };
    },
  };
}

export function enrichAuthoringContextRevs(
  context: ConceptAuthoringContext,
  snapshots?: ReadonlyMap<string, FactSnapshot>,
): ConceptAuthoringContext {
  if (!snapshots?.size) return context;
  const revOf = (id: string | undefined, rev: number | undefined) =>
    rev !== undefined ? rev : id ? snapshots.get(id)?.ref.rev : undefined;
  const cRev = context.concept ? revOf(context.concept.id, context.concept.rev) : undefined;
  return {
    ...context,
    ...(context.concept ? { concept: { ...context.concept, ...(cRev !== undefined ? { rev: cRev } : {}) } } : {}),
    ...(context.relatedConcepts ? {
      relatedConcepts: context.relatedConcepts.map(rc => {
        const rev = revOf(rc.id, rc.rev);
        return rev !== undefined ? { ...rc, rev } : rc;
      }),
    } : {}),
    ...(context.sourceSnippets ? {
      sourceSnippets: context.sourceSnippets.map(s => {
        const rev = revOf(s.id, s.rev);
        return rev !== undefined ? { ...s, rev } : s;
      }),
    } : {}),
    ...(context.existingTextbookPages ? {
      existingTextbookPages: context.existingTextbookPages.map(p => {
        const rev = revOf(p.id, p.rev);
        return rev !== undefined ? { ...p, rev } : p;
      }),
    } : {}),
    ...(context.mistakes ? {
      mistakes: context.mistakes.map(m => {
        const rev = revOf(m.attemptId ?? m.questionId ?? m.paperId, m.rev);
        return rev !== undefined ? { ...m, rev } : m;
      }),
    } : {}),
    ...(context.stickingPoints ? {
      stickingPoints: context.stickingPoints.map(sp => {
        if (typeof sp === 'string') return sp;
        const rev = revOf(sp.id, sp.rev);
        return rev !== undefined ? { ...sp, rev } : sp;
      }),
    } : {}),
  };
}

export function authorBook(
  context: ConceptAuthoringContext,
  options: TextbookAuthorOptions & { readonly authority: TextbookEvidenceAuthority },
  author = authorTextbookWithModel,
) {
  options.signal?.throwIfAborted();
  const mode = context.mode === 'cheatsheet' ? 'cheatsheet' : 'full';
  return author(context, { ...options, mode });
}

// Manual pages keep a single-write undo receipt. Staff drafts carry their edges through blind review.
export async function prepareBook(
  spec: Parameters<typeof buildAuthoredTextbookCommands>[0], updateSource?: string,
) {
  const { summary, commands: [create, ...edges] } = await buildAuthoredTextbookCommands(spec);
  if (create?.type !== 'content.createTextbookPage') throw new Error('教材缺少创建指令。');
  const { page, ...base } = create.input as JsonObject;
  const input = {
    ...base,
    page: updateSource ? { ...(page as JsonObject), updateSource } : page!,
    authoredEdges: edges.map(e => e.input),
  };
  return { summary, input, page: create.input, edges };
}

export async function publishBook(
  handle: ReturnType<ReturnType<typeof studioHost>['boundHandler']>, purpose: string, id: CommandId, input: Json,
  manual?: { requestId: string; edges: Awaited<ReturnType<typeof prepareBook>>['edges'] },
) {
  const { receipt } = await propose_revision(handle, {
    actor: 'companion', purpose, type: 'content.createTextbookPage', id, input,
  });
  if (manual && receipt.state === 'done') {
    for (const edge of manual.edges) await propose_revision(handle, {
      actor: 'learner', purpose, type: edge.type, input: edge.input,
      id: commandId(stableId('textbook-generate', manual.requestId, edge.key)),
    });
  }
  return receipt;
}
