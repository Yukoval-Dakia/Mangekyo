import { randomBytes } from 'node:crypto';
import { knowledgeEdgeType } from '@mangekyo/module-content/views/knowledge-edge';
import * as k from '../../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../../kernel/src/loader.ts';
import { helpExposureRequest, helpExposureType, type HelpPresentation, type HelpRef } from '../../../modules/activity/help-exposure-values.ts';
import { storagePurpose as purpose } from '../../../modules/activity/library-values.ts';
import { posttestIssuanceType } from '../../../modules/activity/views/retention-posttest.ts';
import type { WorkbookTraceProof } from '../../../modules/activity/workbook-backtrace-values.ts';
import { readFrozenWorkbookBank } from '../../../modules/activity/workbook-bank.ts';
import { discoverWorkbookCapsules, type CapsuleHandle } from '../../../modules/activity/workbook-capsules.ts';
import { workbookCapsuleHandles } from '../../../modules/activity/workbook-context-handles.ts';
import * as cr from '../../../modules/activity/workbook-context-read.ts';
import { workbookReadingContext, workbookReadingMount } from '../../../modules/activity/workbook-presentation.ts';
import * as wb from '../../../modules/activity/views/workbook-values.ts';
import { workspaceEntryType } from '../../../modules/activity/workspace-values.ts';
import { parseRequest, RequestError, stableId, storageRead, studioHost } from '../core/index.ts';
import { resolveSource } from '../knowledge/source-read.ts';
import { isWorkbookExternalSource, retentionPurpose, selectedWorkbookRead } from '../research/retention-workbook.ts';
import type { openRetention } from '../research/retention.ts';
import { externalScope } from './shared.ts';

type FactReader = Pick<k.ReadContext, 'fact'>;
export type WorkbookQuestionWithContext = wb.WorkbookQuestionView & { readingContext?: CapsuleHandle[] };
export type WorkbookContextAuthority = {
  activePosttest?: ReturnType<typeof openRetention>['activePosttest'];
  backtrace?: (tx: k.ReadTransaction, local: FactReader, facts: ReturnType<typeof k.snapshotFactReaders>) =>
    (target: { paper: HelpRef; itemId: string; question: HelpRef; attemptRef?: HelpRef }) => Promise<readonly WorkbookTraceProof[] | null>;
};
const isContextUnavailable = (error: unknown) => k.isFactUnavailable(error) || error instanceof wb.WorkbookSourceMismatch;
export const historicalWorkbookMount = (tx: k.ReadTransaction, id: k.FactId, fact: k.FactSnapshot, read: k.ReadContext) =>
  cr.historicalWorkbookMount(tx, id, fact, read, isContextUnavailable);

export function openWorkbookContext(db: k.Db, activity: LoadedModule, hooks: k.CommandHooks, authority: WorkbookContextAuthority) {
  const key = randomBytes(32);
  const host = studioHost(db);
  const sign = (...scope: unknown[]) => k.createHmac('sha256', key).update(k.canonicalJsonString(scope)).digest('base64url');
  const denied = (): never => { throw new RequestError(403, '本题帮助的发放、授权或呈现许可已失效。'); };
  const capsuleHandles = workbookCapsuleHandles(sign, k.timingSafeEqual);
  const capsuleReads = (tx: k.ReadTransaction) => {
    const facts = k.snapshotFactReaders(tx);
    const sourceFor = (use: string) => cr.memoWorkbookFacts(facts(use, () => true).fact);
    const backtraceFor = cr.memoWorkbookRead(async (use: string) => {
      const local = cr.memoWorkbookFacts(selectedWorkbookRead(tx, use, sourceFor(use)).fact);
      return { local, project: authority.backtrace?.(tx, local, facts) };
    });
    return { sourceFor, backtraceFor, edgesFor: cr.memoWorkbookRead((question: HelpRef, use: string) => cr.workbookCapsuleLinkCandidates(tx, question, knowledgeEdgeType, use)) };
  };
  const discover = (
    tx: k.ReadTransaction, { sourceFor, backtraceFor, edgesFor }: ReturnType<typeof capsuleReads>,
    mount: cr.BoundWorkbookMount, item: wb.WorkbookQuestion, check?: k.ExternalSourceCheck, requested?: string, collectPages?: k.ExternalSourceCheck,
  ) => {
    const use = mount.issuance ? retentionPurpose : purpose;
    return discoverWorkbookCapsules(tx.learner, use, capsuleHandles, {
      read: (confirm?: k.ExternalSourceCheck) => cr.memoWorkbookFacts(selectedWorkbookRead(tx, use, sourceFor(use), confirm).fact),
      edges: (question: HelpRef) => edgesFor(question, use), backtrace: () => backtraceFor(use),
      isRemote: isWorkbookExternalSource, unavailable: isContextUnavailable, unchecked: error => error instanceof k.ExternalSourceUncheckedError,
      async reopenQuestion(reader: FactReader, ref: HelpRef) {
        const sources: [k.FactSnapshot, 'pinned' | 'following' | undefined][] = [];
        const value = await resolveSource(tx, { v: 1, fact: { ...ref, type: workspaceEntryType }, anchor: { kind: 'whole' } }, {
          recipient: 'learner', track: (fact: k.FactSnapshot, mode?: 'pinned' | 'following') => sources.push([fact, mode]),
        });
        if (value?.kind !== 'question') return;
        let root: k.FactSnapshot | undefined;
        for (const [fact, mode] of sources) {
          const checked = await reader.fact(fact.ref.id, mode === 'following' ? { mode } : { mode: 'pinned', rev: fact.ref.rev });
          if (checked.ref.id === ref.id && checked.ref.rev === ref.rev) root = checked;
        }
        return root && { ...ref, accessEpoch: root.accessEpoch };
      },
    }, mount, item, check, requested, collectPages);
  };
  const issuedMount = async (tx: k.ReadTransaction, id: k.FactId) => {
    const bound = await authority.activePosttest?.(tx, id);
    if (!bound) return denied();
    return bound;
  };
  async function resolveMount(tx: k.ReadTransaction, read: k.ReadContext, id: k.FactId, paperRev: number, attemptRef?: HelpRef): Promise<{ mount: cr.BoundWorkbookMount; paper: wb.WorkbookPaper }> {
    const surface = await read.fact(id, { mode: 'following' });
    if (surface.type === posttestIssuanceType && !attemptRef) {
      const bound = await issuedMount(tx, id);
      if (bound.mount.paper.rev === paperRev) return bound;
    }
    if (surface.type === wb.workbookPaperType) {
      if (!attemptRef && surface.ref.rev === paperRev) {
        const paper = wb.workbookPaper(surface.value);
        await readFrozenWorkbookBank(read, paper);
        return { mount: { paper: { id, rev: surface.ref.rev }, epoch: surface.accessEpoch }, paper };
      }
      if (attemptRef) {
        const submitted = await read.fact(attemptRef.id, { mode: 'pinned', rev: attemptRef.rev });
        if (submitted.type !== wb.workbookAttemptType) return denied();
        const mount = await cr.historicalWorkbookMount(tx, id, submitted, read, isContextUnavailable);
        if (mount?.paper.rev === paperRev) {
          const paper = wb.workbookAttempt(submitted.value).paper;
          await readFrozenWorkbookBank(read, paper);
          return { mount, paper };
        }
      }
    }
    return denied();
  }
  const questions = (tx: k.ReadTransaction) => {
    const reads = capsuleReads(tx);
    return (paper: wb.WorkbookPaper, mount: cr.BoundWorkbookMount) => Promise.all(paper.questions.map(async (item): Promise<WorkbookQuestionWithContext> => {
      const { handles } = await discover(tx, reads, mount, item);
      return { ...wb.workbookQuestionView(item, paper.assessmentRelease, mount.paper), ...(handles.length ? { readingContext: handles } : {}) };
    }));
  };
  const guardContext = <T>(work: () => Promise<T>) => work().catch(error => {
    if (isContextUnavailable(error)) return denied();
    throw error;
  });
  return {
    questions,
    issued: async (tx: k.ReadTransaction, id: k.FactId) => {
      const { mount, paper } = await issuedMount(tx, id);
      return { id, revision: mount.paper.rev, title: paper.title, savedAt: paper.savedAt, source: null, attempts: [], questions: await questions(tx)(paper, mount) };
    },
    labels: (id: k.FactId, query: URLSearchParams, signal: AbortSignal) => {
      const target = parseRequest(() => workbookReadingMount(query), '帮助挂载格式无效。');
      return guardContext(() => externalScope(db, { signal }).read(async (tx, check) => {
        const { mount, paper } = await resolveMount(tx, storageRead(tx), id, target.paperRev, target.attemptRef);
        const reads = capsuleReads(tx);
        const items = await Promise.all(paper.questions.map(async item => ({ itemId: item.id, readingContext: (await discover(tx, reads, mount, item, check)).handles })));
        return { ...target, items: items.filter(item => item.readingContext.length) };
      }));
    },
    event: (id: k.FactId, input: Record<string, unknown>, signal: AbortSignal) => {
      const event = parseRequest(() => workbookReadingContext(input), '帮助请求格式无效。');
      const prepare = async (tx: k.ReadTransaction, check: k.ExternalSourceCheck, collect: boolean) => {
        const read = storageRead(tx);
        const { mount, paper } = await resolveMount(tx, read, id, event.paperRev, event.attemptRef);
        const item = paper.questions.find(question => question.id === event.itemId);
        if (!item || (event.phase === 'opened' && !(await cr.verifyWorkbookQuestionPermit(tx, read, event.permit, mount, item.id)))) return denied();
        const { card } = await discover(tx, capsuleReads(tx), mount, item, collect ? undefined : check, event.ref, collect ? check : undefined);
        if (!card) return null;
        const openingId = k.factId(stableId('paper-capsule-open', event.ref, mount.issuance ? k.canonicalJsonString(card.basis) : ''));
        const displayRef = sign('display', event.ref, openingId);
        const presentation: HelpPresentation = {
          mount: { activityId: id, issuance: mount.issuance ?? mount.paper, item: { itemId: item.id } },
          content: card.content, alsoAppliesTo: [], step: { kind: 'hint', order: 1 }, ...(mount.issuance ? { controlledBasis: card.basis } : {}),
        };
        if (event.phase === 'displayed') {
          if (event.displayRef !== displayRef) return denied();
          const opened = await read.fact(openingId, { mode: 'pinned', rev: 1 as k.Revision });
          if (opened.type !== helpExposureType || !wb.sameWorkbookJson(opened.value, { ...presentation, kind: 'opened' })) return denied();
        }
        return { openingId, displayRef, presentation, card, purpose: mount.issuance ? retentionPurpose : purpose };
      };
      return guardContext(() => externalScope(db, { signal }).publishAfterChecks(prepare, async (tx, prepared) => {
        if (!prepared) return denied();
        const { openingId, displayRef, presentation, card } = prepared;
        const eventId = event.phase === 'opened' ? openingId : k.factId(stableId('paper-capsule-display', openingId));
        signal.throwIfAborted();
        const receipt = await host.boundHandler([activity], hooks, tx)({ ...helpExposureRequest(eventId, { ...presentation, kind: event.phase }), purpose: prepared.purpose });
        if (receipt.state !== 'done' || receipt.wrote[0]?.id !== eventId) return denied();
        return event.phase === 'opened' ? { kind: card.kind, text: card.text, displayRef } : { recorded: true };
      }));
    },
  };
}
