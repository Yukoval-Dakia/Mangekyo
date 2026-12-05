import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { canonicalJsonString } from '../../kernel/src/commands/canonical.ts';
import {
  createCommandReadContext, factId, FactNotFoundError, FactReadDeniedError, isFactNotFound,
  isFactReadDenied, isFactUnavailable, snapshotFactReaders,
  type CommandHooks, type Db, type FactId, type FactSnapshot, type ReadContext, type ReadTransaction, type Revision,
} from '../../kernel/src/host-api.ts';
import type { LoadedModule } from '../../kernel/src/loader.ts';
import { helpExposureRequest, helpExposureType, type HelpPresentation, type HelpRef } from '../../modules/activity/help-exposure-values.ts';
import { storagePurpose as purpose } from '../../modules/activity/library-values.ts';
import { posttestIssuanceType } from '../../modules/activity/retention-posttest.ts';
import type { WorkbookTraceProof } from '../../modules/activity/workbook-backtrace-values.ts';
import { readFrozenWorkbookBank } from '../../modules/activity/workbook-bank.ts';
import { discoverWorkbookCapsules, type CapsuleHandle } from '../../modules/activity/workbook-capsules.ts';
import { workbookCapsuleHandles } from '../../modules/activity/workbook-context-handles.ts';
import {
  historicalWorkbookMount as readHistory, memoWorkbookFacts, memoWorkbookRead,
  verifyWorkbookQuestionPermit, workbookCapsuleLinkCandidates, type BoundWorkbookMount as BoundMount,
} from '../../modules/activity/workbook-context-read.ts';
import { workbookReadingContext, workbookReadingMount } from '../../modules/activity/workbook-presentation.ts';
import {
  sameWorkbookJson, workbookAttempt, workbookAttemptType, workbookPaper, workbookPaperType,
  workbookQuestionView, WorkbookSourceMismatch,
  type WorkbookPaper, type WorkbookQuestion, type WorkbookQuestionView,
} from '../../modules/activity/workbook-values.ts';
import { workspaceEntryType } from '../../modules/activity/workspace-values.ts';
import { knowledgeEdgeType } from '@mangekyo/module-content/facts/knowledge-edge';
import { RequestError } from '../host-core/endpoint-kit.ts';
import { stableId, studioHost, studioLearner } from '../host-core/identity.ts';
import { ExternalSourceUncheckedError, type ExternalSourceCheck } from '../../kernel/src/host-api.ts';
import { externalSourceReadScope } from '../host-core/external-source-host.ts';
import { resolveSource } from '../knowledge/source-read.ts';
import type { openRetention } from '../research/retention.ts';
import { isWorkbookExternalSource, retentionPurpose, selectedWorkbookRead } from '../research/retention-workbook.ts';

type Reader = Pick<ReadContext, 'fact'>;

export type WorkbookQuestionWithContext = WorkbookQuestionView & { readingContext?: CapsuleHandle[] };

export type WorkbookContextAuthority = {
  activePosttest?: ReturnType<typeof openRetention>['activePosttest'];
  backtrace?: (tx: ReadTransaction, local: Reader, facts: ReturnType<typeof snapshotFactReaders>) =>
    (target: { paper: HelpRef; itemId: string; question: HelpRef; attemptRef?: HelpRef }) => Promise<readonly WorkbookTraceProof[] | null>;
};

const isContextUnavailable = (error: unknown) =>
  isFactNotFound(error) || isFactReadDenied(error) ||
  error instanceof WorkbookSourceMismatch || error instanceof FactNotFoundError || error instanceof FactReadDeniedError;

export function historicalWorkbookMount(tx: ReadTransaction, id: FactId, fact: FactSnapshot, read: ReadContext) {
  return readHistory(tx, id, fact, read, error => error instanceof WorkbookSourceMismatch || isFactUnavailable(error));
}

export function openWorkbookContext(db: Db, activity: LoadedModule, hooks: CommandHooks, authority: WorkbookContextAuthority) {
  const key = randomBytes(32);
  const host = studioHost(db);
  const sign = (...scope: unknown[]) => createHmac('sha256', key).update(canonicalJsonString(scope)).digest('base64url');
  const denied = (): never => { throw new RequestError(403, '本题帮助的发放、授权或呈现许可已失效。'); };
  const capsuleHandles = workbookCapsuleHandles(sign, timingSafeEqual);

  function capsuleReads(tx: ReadTransaction) {
    const facts = snapshotFactReaders(tx);
    const sourceFor = (use: string) => memoWorkbookFacts(facts(use, () => true).fact);
    const backtraceFor = memoWorkbookRead(async (use: string) => {
      const local = memoWorkbookFacts(selectedWorkbookRead(tx, use, sourceFor(use)).fact);
      return { local, project: authority.backtrace?.(tx, local, facts) };
    });
    return {
      sourceFor,
      backtraceFor,
      edgesFor: memoWorkbookRead((question: HelpRef, use: string) => workbookCapsuleLinkCandidates(tx, question, knowledgeEdgeType, use)),
    };
  }

  function discover(
    tx: ReadTransaction,
    { sourceFor, backtraceFor, edgesFor }: ReturnType<typeof capsuleReads>,
    mount: BoundMount,
    item: WorkbookQuestion,
    check?: ExternalSourceCheck,
    requested?: string,
    collectPages?: ExternalSourceCheck,
  ) {
    const use = mount.issuance ? retentionPurpose : purpose;
    return discoverWorkbookCapsules(tx.learner, use, capsuleHandles, {
      read: (confirm?: ExternalSourceCheck) => memoWorkbookFacts(selectedWorkbookRead(tx, use, sourceFor(use), confirm).fact),
      edges: (question: HelpRef) => edgesFor(question, use),
      backtrace: () => backtraceFor(use),
      isRemote: isWorkbookExternalSource,
      unavailable: isContextUnavailable,
      unchecked: error => error instanceof ExternalSourceUncheckedError,
      async reopenQuestion(reader: Reader, ref: HelpRef) {
        const sources: [FactSnapshot, 'pinned' | 'following' | undefined][] = [];
        const value = await resolveSource(tx, { v: 1, fact: { ...ref, type: workspaceEntryType }, anchor: { kind: 'whole' } }, {
          recipient: 'learner',
          track: (fact: FactSnapshot, mode?: 'pinned' | 'following') => sources.push([fact, mode]),
        });
        if (value?.kind !== 'question') return;
        let root: FactSnapshot | undefined;
        for (const [fact, mode] of sources) {
          const checked = await reader.fact(fact.ref.id, mode === 'following' ? { mode } : { mode: 'pinned', rev: fact.ref.rev });
          if (checked.ref.id === ref.id && checked.ref.rev === ref.rev) root = checked;
        }
        return root && { ...ref, accessEpoch: root.accessEpoch };
      },
    }, mount, item, check, requested, collectPages);
  }

  async function issuedMount(tx: ReadTransaction, id: FactId) {
    const bound = await authority.activePosttest?.(tx, id);
    if (!bound) return denied();
    return bound;
  }

  async function resolveMount(tx: ReadTransaction, read: ReadContext, id: FactId, paperRev: number, attemptRef?: HelpRef):
      Promise<{ mount: BoundMount; paper: WorkbookPaper }> {
    const surface = await read.fact(id, { mode: 'following' });
    if (surface.type === posttestIssuanceType && !attemptRef) {
      const bound = await issuedMount(tx, id);
      if (bound.mount.paper.rev === paperRev) return bound;
    }
    if (surface.type === workbookPaperType) {
      if (!attemptRef && surface.ref.rev === paperRev) {
        const paper = workbookPaper(surface.value);
        await readFrozenWorkbookBank(read, paper);
        return { mount: { paper: { id, rev: surface.ref.rev }, epoch: surface.accessEpoch }, paper };
      }
      if (attemptRef) {
        const submitted = await read.fact(attemptRef.id, { mode: 'pinned', rev: attemptRef.rev });
        if (submitted.type !== workbookAttemptType) return denied();
        const mount = await readHistory(tx, id, submitted, read, isContextUnavailable);
        if (mount?.paper.rev === paperRev) {
          const paper = workbookAttempt(submitted.value).paper;
          await readFrozenWorkbookBank(read, paper);
          return { mount, paper };
        }
      }
    }
    return denied();
  }

  const questions = (tx: ReadTransaction) => {
    const reads = capsuleReads(tx);
    return (paper: WorkbookPaper, mount: BoundMount) => Promise.all(paper.questions.map(async (item): Promise<WorkbookQuestionWithContext> => {
      const { handles } = await discover(tx, reads, mount, item);
      return { ...workbookQuestionView(item, paper.assessmentRelease, mount.paper), ...(handles.length ? { readingContext: handles } : {}) };
    }));
  };

  return {
    questions,
    async issued(tx: ReadTransaction, id: FactId) {
      const { mount, paper } = await issuedMount(tx, id);
      return {
        id,
        revision: mount.paper.rev,
        title: paper.title,
        savedAt: paper.savedAt,
        source: null,
        attempts: [],
        questions: await questions(tx)(paper, mount),
      };
    },
    async labels(id: FactId, query: URLSearchParams, signal: AbortSignal) {
      let target;
      try { target = workbookReadingMount(query); }
      catch { throw new RequestError(400, '帮助挂载格式无效。'); }
      try {
        return await externalSourceReadScope(db, studioLearner, { signal }).read(async (tx, check) => {
          const { mount, paper } = await resolveMount(tx, createCommandReadContext(tx, purpose), id, target.paperRev, target.attemptRef);
          const reads = capsuleReads(tx);
          const items = await Promise.all(paper.questions.map(async item => ({
            itemId: item.id,
            readingContext: (await discover(tx, reads, mount, item, check)).handles,
          })));
          return { ...target, items: items.filter(item => item.readingContext.length) };
        });
      } catch (error) {
        if (isContextUnavailable(error)) return denied();
        throw error;
      }
    },
    async event(id: FactId, input: Record<string, unknown>, signal: AbortSignal) {
      let event: ReturnType<typeof workbookReadingContext>;
      try { event = workbookReadingContext(input); }
      catch { throw new RequestError(400, '帮助请求格式无效。'); }
      const prepare = async (tx: ReadTransaction, check: ExternalSourceCheck, collect: boolean) => {
        const read = createCommandReadContext(tx, purpose);
        const { mount, paper } = await resolveMount(tx, read, id, event.paperRev, event.attemptRef);
        const item = paper.questions.find(question => question.id === event.itemId);
        if (!item) return denied();
        if (event.phase === 'opened' && !await verifyWorkbookQuestionPermit(tx, read, event.permit, mount, item.id)) return denied();
        const { card } = await discover(tx, capsuleReads(tx), mount, item, collect ? undefined : check, event.ref, collect ? check : undefined);
        if (!card) return null;
        const witness = mount.issuance ? canonicalJsonString(card.basis) : '';
        const openingId = factId(stableId('paper-capsule-open', event.ref, witness));
        const displayRef = sign('display', event.ref, openingId);
        const presentation: HelpPresentation = {
          mount: { activityId: id, issuance: mount.issuance ?? mount.paper, item: { itemId: item.id } },
          content: card.content,
          alsoAppliesTo: [],
          step: { kind: 'hint', order: 1 },
          ...(mount.issuance ? { controlledBasis: card.basis } : {}),
        };
        if (event.phase === 'displayed') {
          if (event.displayRef !== displayRef) return denied();
          const opened = await read.fact(openingId, { mode: 'pinned', rev: 1 as Revision });
          if (opened.type !== helpExposureType || !sameWorkbookJson(opened.value, { ...presentation, kind: 'opened' })) return denied();
        }
        return { openingId, displayRef, presentation, card, purpose: mount.issuance ? retentionPurpose : purpose };
      };
      try {
        return await externalSourceReadScope(db, studioLearner, { signal }).publishAfterChecks(prepare, async (tx, prepared) => {
          if (!prepared) return denied();
          const { openingId, displayRef, presentation, card } = prepared;
          const eventId = event.phase === 'opened' ? openingId : factId(stableId('paper-capsule-display', openingId));
          signal.throwIfAborted();
          const receipt = await host.boundHandler([activity], hooks, tx)({
            ...helpExposureRequest(eventId, { ...presentation, kind: event.phase }),
            purpose: prepared.purpose,
          });
          if (receipt.state !== 'done' || receipt.wrote[0]?.id !== eventId) return denied();
          return event.phase === 'opened' ? { kind: card.kind, text: card.text, displayRef } : { recorded: true };
        });
      } catch (error) {
        if (isContextUnavailable(error)) return denied();
        throw error;
      }
    },
  };
}
