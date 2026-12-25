import { lookup as dnsLookup } from 'node:dns/promises';
import {
  assertPublicUrl as assertSafePublicUrl, HttpValidationError, isPrivateIp, readBoundedText, withBoundedFetch,
} from '@mangekyo/executor-connectors';
import { readDocumentImage } from '@mangekyo/executor-document-extraction/image';
import { rasterizeIntakePdf } from '@mangekyo/executor-document-extraction/local';
import { digest } from '@mangekyo/executor-document-extraction/original';
import {
  commandId, createCommandReadContext, createPropagationHooks, enqueueWork, factId, FactNotFoundError, FactReadDeniedError,
  gatherSnapshot, listEffectReceipts, readable, readCurrentSlotOutcome, type ExternalSourceCheck,
  runEffect, sealCandidate, submitCandidate,
  type CandidateHooks, type Db, type DbTransaction, type DurableJobManager, type EffectReceipt, type FactSnapshot,
  type LearnerId, type ReadTransaction, type SlotRef,
} from '@mangekyo/kernel/host-api';
import { workbookPaper, workbookPaperType } from '@mangekyo/module-activity/views/workbook-values';
import {
  openPublicLinkTarget, verifyPublicLinkResult, openPublicLink, publicLinkTextLimit, publicLinkWorkKey,
  publicLinkDeriver as linkName, publicLinkSlot, publicLinkVersion,
  type PublicLinkReadRequest, type PublicLinkResponse, type PublicLinkValue,
} from '@mangekyo/module-capture/views/public-link';
import { captureSourceType, sourceEnvelope } from '@mangekyo/module-capture/views/source';
import { intakeDocument, intakeDocumentPages, maxIntakePhotoPages } from '@mangekyo/module-capture/views/intake-document';
import { readIntakeWorkbookDiagram } from '@mangekyo/module-capture/views/intake-question-cards';
import { publicQuestionImage } from '@mangekyo/module-content/views/question-public-capture';
import {
  assetType, checkQuestionTeachingSources, publicQuestionBlocks, questionAsset,
} from '@mangekyo/module-content/views/asset-contract';
import { studyTurn, studyTurnType } from '@mangekyo/module-activity/views/turn-values';
import { knowledgeUseKey, motifCheckText, parseKnowledgeEdge } from '@mangekyo/module-content/views/knowledge-edge';
import { buildMotifBreakdownPrompt, selectMotifBreakdownPrompt } from '@mangekyo/module-plan/views/motif-breakdown-prompt';
import { localRollingDay } from '@mangekyo/module-plan/views/rolling-load';
import { revision, sourceUseOf } from '@mangekyo/module-content/views/parse';
import { handleUnifiedProposalDecision, type ProposalScope } from '../core/decisions.ts';
import type { RoutePack } from '../core/context.ts';
import { endpointFactId, endpointRequestId, RequestError, requestError, sendJson, submittedWatermark } from '../core/endpoint-kit.ts';
import { createStudioCommandHooks } from '../core/command-hooks.ts';
import { externalSourceReadScope } from '../core/external-source-host.ts';
import { bindStudioSessionEffectWriter } from '../core/session-effects.ts';
import {
  fieldError, intakeIdFor, loadedDeriver, purpose, stableId, studioHost, studioLearner, studioModule, ulidExact,
} from '../core/identity.ts';
import { canAcceptQuestionChange } from './question-meta-review.ts';
import { boardNotes } from './board-notes.ts';
import { listErasureRequests, openIntakeObjects } from '../core/intake-lifecycle.ts';
import { createBusSurfaceRoutePack } from './bus-surface.ts';
import type { openIqdb } from './iqdb.ts';
import { previewLearnerContext } from './learner-context.ts';
import { readMotifNotes, readMotifPairs } from './graph-mastery-read.ts';
import { readSessionHistory } from './session-history.ts';
import type { openOrganizer, openRelationReview } from './organizer.ts';
import { openPacketTriageService, type PacketTriageServiceDeps } from './packet-triage.ts';
import { createReadingPositionRoutePack } from './reading-position.ts';
import { createStrategicAlignmentRoutePack, openStrategicAlignment } from './strategic-alignment.ts';
import { createStudioCritiqueRoutePack } from './studio-critique-routes.ts';
import type { openTextbook } from './textbook.ts';
import { createTtsRoutePack } from './tts-route.ts';

export { isPrivateIp };
type PublicLinkTransport = { readonly recipient: string; readPublicText(url: string): Promise<PublicLinkResponse> };
const defaultLinkTransport: PublicLinkTransport = {
  recipient: 'studio:public-link',
  async readPublicText(href) {
    return withBoundedFetch(href, {
      redirect: 'manual', credentials: 'omit', requirePublic: true, timeoutMs: 10_000,
      headers: { accept: 'text/html,text/plain;q=0.9' },
    }, async (res, signal) => {
      const ct = res.headers.get('content-type') ?? '';
      const blocked = (res.status >= 300 && res.status < 400) || [401, 403, 407, 429, 451].includes(res.status);
      if (blocked || !res.ok || (ct && !/^(?:text\/|application\/(?:xhtml|xml|json))/i.test(ct)))
        return { status: blocked ? 'restricted' : res.ok ? 'unreadable' : 'failed' } as const;
      const text = (await readBoundedText(res, publicLinkTextLimit, undefined, signal))
        .replace(/html/i.test(ct) ? /<(?:head|script|style|noscript)\b[\s\S]*?<\/(?:head|script|style|noscript)>|<[^>]+>/gi : /(?!)/g, ' ')
        .replace(/\s+/g, ' ').trim();
      return text ? { status: 'readable' as const, text } : { status: 'unreadable' as const };
    });
  },
};
export async function handlePublicLinkRead(
  db: Db, input: Record<string, unknown>,
  deps: {
    readonly learner?: LearnerId; readonly transport?: PublicLinkTransport;
    readonly lookup?: (host: string) => Promise<readonly { readonly address: string }[]>; readonly hooks?: CandidateHooks;
  } = {},
) {
  if (input.intent !== undefined && input.intent !== 'read-link') throw fieldError('intent', '读取链接须由学习者明确请求。', input.intent);
  if (input.purpose !== 'learning' && input.purpose !== 'teaching')
    throw requestError(input.purpose === 'storage' ? 403 : 400, '仅保存的链接不能抓取正文，请先授权学习用途。');
  const learner = deps.learner ?? studioLearner;
  const purpose = input.purpose;
  const resolve = deps.lookup ?? (h => dnsLookup(h, { all: true }));
  const assertPublicUrl = (rawUrl: string) => assertSafePublicUrl(rawUrl, resolve).catch(error => {
    if (error instanceof HttpValidationError) throw requestError(error.status, error.message);
    throw error;
  });
  const transport = deps.transport ?? defaultLinkTransport;
  const sourceId = endpointFactId(input.sourceId, '链接原件标识', 'sourceId');
  const requestId = commandId(stableId('public-link', endpointRequestId(input)));
  const fact = await db.snapshot({ learner }, tx => createCommandReadContext(tx, purpose).fact(sourceId, { mode: 'following' }))
    .catch(e => {
      throw requestError(e instanceof FactNotFoundError ? 404 : e instanceof FactReadDeniedError ? 403 : 400, '链接原件不存在或未获准读取。');
    });
  const source = fact.type === captureSourceType ? sourceEnvelope(fact.value) : null;
  if (source?.kind !== 'url' || !source.url) throw requestError(400, '目标原件不是公开链接。');
  await assertPublicUrl(source.url);
  const publicLinkDeriver = loadedDeriver<
    PublicLinkReadRequest, PublicLinkReadRequest & { readonly receipts?: readonly EffectReceipt[] }, PublicLinkValue
  >(await studioModule('capture'), `${linkName}@${publicLinkVersion}`, publicLinkSlot);
  const basis: PublicLinkReadRequest = {
    intent: 'read-link', learner, requestId, target: { id: fact.ref.id, rev: fact.ref.rev },
    accessEpoch: fact.accessEpoch, purpose, recipient: transport.recipient,
  };
  const readSource = (tx: ReadTransaction, b: PublicLinkReadRequest) =>
    createCommandReadContext(tx, b.purpose).fact(b.target.id, { mode: 'following' }).catch(() => null);
  const open = () => db.snapshot({ learner }, tx => openPublicLink({
    ...createCommandReadContext(tx, purpose),
    slot: async <V>(ref: SlotRef) =>
      (await readCurrentSlotOutcome<V>(tx, ref, publicLinkDeriver.name, purpose)) ?? Promise.reject(new Error('missing')),
  }, basis, b => readSource(tx, b)));
  const hit = await open().catch(() => null);
  if (hit?.kind === 'value') return hit;
  const policy = { deriver: publicLinkDeriver.name, purpose, slot: { type: publicLinkDeriver.slot } };
  const work = await db.tx({ learner }, tx => tx.withLearnerWrite(tick => enqueueWork(tx, tick, {
    slotType: publicLinkDeriver.slot, slotKey: publicLinkWorkKey(basis), deriver: publicLinkDeriver.name,
  })));
  const gathered = await gatherSnapshot(db, { learner, purpose }, ctx => publicLinkDeriver.gather(ctx, basis));
  const sealed = await sealCandidate(db, work, policy, gathered);
  if (sealed.kind !== 'sealed') throw requestError(409, '链接读取状态已变更，请重试。');
  const authorize = async (tx: DbTransaction) => {
    const live = await createCommandReadContext(tx, purpose).fact(basis.target.id, { mode: 'following' });
    if (live.ref.rev !== basis.target.rev || live.accessEpoch !== basis.accessEpoch) throw requestError(409, '链接原件版本或授权已变更。');
  };
  const receipts: EffectReceipt[] = (await Promise.all(sealed.plan.effects.map(async effect => {
    const r = await runEffect(
      db, { learner, ownerKind: 'derivation', ownerId: sealed.id, ...effect },
      async (_p, check) => {
        const resolve = (b: PublicLinkReadRequest) => db.snapshot({ learner }, tx => readSource(tx, b));
        const target = await openPublicLinkTarget(effect, resolve, transport.recipient);
        if (target.status !== 'authorized') return target;
        let result: PublicLinkResponse;
        try {
          await db.tx({ learner }, tx => check(tx).then(() => authorize(tx)));
          result = await assertPublicUrl(target.href).then(
            () => transport.readPublicText(target.href), () => ({ status: 'restricted' as const }),
          );
        } catch { result = { status: 'failed' }; }
        return verifyPublicLinkResult(target, resolve, result);
      },
      authorize, { manifest: sealed.manifest },
    );
    return r.kind === 'done' ? [{ ownerId: sealed.id, request: effect, state: 'done' as const, result: r.result }] : [];
  }))).flat();
  const submitted = await submitCandidate(
    db, work, policy, sealed.id,
    await publicLinkDeriver.derive({ ...(sealed.plan.data as PublicLinkReadRequest), receipts }),
    deps.hooks ?? createPropagationHooks([]),
  );
  if (submitted.kind !== 'effective') throw requestError(409, '链接原件授权或版本在读取期间已变更。');
  return open().catch(e => { throw requestError(409, e instanceof Error ? e.message : '链接读取状态已变更。'); });
}
export interface KnowledgeRouteDeps {
  readonly pythonHost?: PacketTriageServiceDeps['pythonHost'];
  readonly db?: Db; readonly iqdb: ReturnType<typeof openIqdb>; readonly textbook: ReturnType<typeof openTextbook>;
  readonly relationReview: ReturnType<typeof openRelationReview>; readonly organizer: ReturnType<typeof openOrganizer>;
  readonly packetTriage?: ReturnType<typeof openPacketTriageService>; readonly jobs?: DurableJobManager;
  readonly scheduleTextbook?: (input: Record<string, unknown>) => ReturnType<DurableJobManager['start']>;
  readonly maintenanceShelf?: (empty: boolean) => Promise<Record<string, unknown>>;
  readonly publicLinkDeps?: Parameters<typeof handlePublicLinkRead>[2];
  readonly companionProposal?: (
    proposalId: string,
    action: 'accept' | 'reject',
    commandType: string,
    body: Record<string, unknown>,
  ) => Promise<unknown>;
}
const optWatermark = (input: Record<string, unknown>) => (input.deletionWatermark !== undefined ? submittedWatermark(input) : undefined);
const parseRev = (url: URL) => {
  if (!url.searchParams.has('rev')) return undefined;
  const rev = Number(url.searchParams.get('rev'));
  if (!Number.isInteger(rev) || rev < 1 || rev > 2147483647) throw fieldError('rev', '教材版本无效。', rev);
  return rev;
};
const label = 'motif-breakdown';
const stale = () => new RequestError(409, '边界共创依据已变化，请重新打开。');
const owner = (tx: ReadTransaction, day: string) => stableId(label, tx.learner, day);
const receipts = (tx: ReadTransaction, day: string) =>
  listEffectReceipts(tx, { ownerKind: 'session', ownerId: owner(tx, day), labels: [label] });
const today = () => {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Shanghai';
  return localRollingDay(new Date().toISOString(), zone)!.slice(0, 10);
};

async function prepareMotif(tx: ReadTransaction, check: ExternalSourceCheck, input: Record<string, unknown>, resume: boolean) {
  const day = resume ? String(input.day) : today();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw stale();
  const pageId = input.pageId === undefined ? undefined : String(input.pageId);
  const shown = await receipts(tx, day);
  if (!resume && shown.length) return null;
  const context = await readMotifPairs(tx, check, pageId);
  const pair = context.pairs.find(card => card.edgeIds[0] === input.edgeId);
  if (!pair) return null;
  const member = pair.members.find(m => !pageId || context.concepts.has(factId(m.nodeId)));
  if (!member) return null;
  const view = resume ? buildMotifBreakdownPrompt(pair)
    : selectMotifBreakdownPrompt([pair], member.nodeId, shown.length);
  if (!view) return null;
  const edge = await context.read.fact(factId(view.edgeId), { mode: 'following' });
  const token = stableId(owner(tx, day), knowledgeUseKey(sourceUseOf(edge)), pageId ?? '', view.prompt);
  if (resume && !shown.some(entry => entry.step_key === token)) throw stale();
  return { view: { ...view, day, pageId }, edge, token, read: context.read };
}

async function confirmedMotif(tx: ReadTransaction, check: ExternalSourceCheck, input: Record<string, unknown>) {
  const prepared = await prepareMotif(tx, check, input, true);
  if (!prepared || input.confirmed !== true || typeof input.turnId !== 'string' || !ulidExact.test(input.turnId)) throw stale();
  const { view, edge, read } = prepared;
  const turn = await readable(() => read.fact(factId(String(input.turnId)), { mode: 'following' }));
  if (turn?.type !== studyTurnType) throw stale();
  const submission = studyTurn(turn.value);
  if (submission.caseId !== 'companion' || submission.turnOnly || submission.classroom ||
      submission.attachment || !submission.answer) throw stale();
  const history = await readSessionHistory(tx, submission.sessionId, check);
  const index = history.findIndex(item => item.id === turn.ref.id);
  const reply = history[index]?.feedback;
  if (history[index]?.status !== 'ready') throw stale();
  if (reply?.action !== 'companion_reply' || 'carePause' in reply || !reply.motif?.learnerQuote) throw stale();
  const quote = `【${view.title}】\n${view.prompt}`;
  const anchor = history.slice(0, index + 1).findLast(item => item.submission.answer?.startsWith('【拆类比边界】'));
  const original = anchor?.submission.answer;
  if (!anchor || (original !== quote && !original?.startsWith(quote + '\n\n'))) throw stale();
  const source = await readable(() => read.fact(factId(anchor.id), { mode: 'following' }));
  if (source?.type !== studyTurnType) throw stale();
  const { learnerQuote, checkId } = reply.motif;
  const probe = checkId && await readable(() => read.fact(factId(checkId), { mode: 'following' }));
  const offset = !checkId && anchor.id === turn.ref.id ? quote.length : 0;
  if (checkId ? !probe || motifCheckText(probe, turn.ref.id) !== learnerQuote
    : submission.answer.slice(offset).trim() !== learnerQuote) throw stale();
  const { verification: _proof, ...claim } = parseKnowledgeEdge(edge.value);
  const motifNote = { edgeRef: sourceUseOf(edge), turnRef: sourceUseOf(turn), offset, ...(probe && { checkRef: sourceUseOf(probe) }) };
  return { claim, motifNote };
}

export function openMotifBreakdown(db: Db) {
  const scope = () => externalSourceReadScope(db, studioLearner);
  return {
    list: (pageId?: string) => scope().read(async (tx, check) => {
      const context = await readMotifPairs(tx, check, pageId);
      const notes = await readMotifNotes(tx, context);
      const canOffer = !(await receipts(tx, today())).length;
      const pairs = context.pairs.map(pair => ({ ...pair, edgeId: pair.edgeIds[0]! }));
      return { pairs, notes, canOffer };
    }),
    offer: (input: Record<string, unknown>) => scope().publishAfterChecks(
      (tx, check) => prepareMotif(tx, check, input, false),
      async (tx, prepared) => {
        if (!prepared) return null;
        const { token, view } = prepared;
        await bindStudioSessionEffectWriter(tx, owner(tx, view.day))(token, label, { token }, {});
        return view;
      },
    ),
    probe: (input: Record<string, unknown>) => scope().read(async (tx, check) => {
      const prepared = await prepareMotif(tx, check, input, true);
      if (!prepared) throw stale();
      return prepared.view;
    }),
    confirm: (input: Record<string, unknown>) => scope().publishAfterChecks(
      (tx, check) => confirmedMotif(tx, check, input),
      async (tx, { claim, motifNote }) => {
        const id = factId(stableId(label, motifNote.edgeRef.id, motifNote.turnRef.id));
        const handle = studioHost(db).boundHandler([await studioModule('content')], createStudioCommandHooks(), tx);
        const receipt = await handle({
          type: 'content.recordKnowledgeEdgeEvidence', purpose, id: commandId(id),
          input: { id, purpose, method: 'independent_check', edge: claim, motifNote },
        });
        if (receipt.state !== 'done' || receipt.wrote[0]?.id !== id) throw stale();
        return { evidenceId: id, edgeId: motifNote.edgeRef.id };
      },
    ),
  };
}

export function createKnowledgeRoutePack(deps: KnowledgeRouteDeps): RoutePack {
  const { iqdb, textbook, relationReview, organizer, jobs, maintenanceShelf } = deps;
  const packetTriage = deps.packetTriage ?? openPacketTriageService(deps.db ? { db: deps.db, pythonHost: deps.pythonHost } : {});
  const tb = (id: string) => ({ learner: studioLearner, id });
  const { db } = deps;
  const decide = db && ((id: string, action: 'accept' | 'reject', input: Record<string, unknown>, scope?: ProposalScope) =>
    handleUnifiedProposalDecision(db, {
      relationReview, textbook, canAcceptQuestionChange,
      ...(deps.companionProposal ? { companionProposal: deps.companionProposal } : {}),
    }, id, action, input, scope));
  const requireTriage = <T>(value: T | null) => value ?? (() => { throw new RequestError(404, '未找到大包划题记录。'); })();
  return kit => {
    const { get, post, offline, getOne, putOne, postOne } = kit;
    createTtsRoutePack({ learnerId: studioLearner })(kit);
    if (deps.db) {
      const host = studioHost(deps.db);
      getOne('/api/board-notes/:ulid', id => host.snapshot(tx => boardNotes(tx, id)));
      const motifs = openMotifBreakdown(deps.db);
      get('/api/knowledge/graph/motif-notes', (_params, url) => motifs.list(url.searchParams.get('pageId') ?? undefined));
      post('/api/knowledge/graph/motif-prompt', motifs.offer);
      post('/api/knowledge/graph/motif-probe', motifs.probe);
      post('/api/knowledge/graph/motif-evidence', motifs.confirm, 201);
    }
    get('/api/iqdb/questions', () => iqdb.questions());
    post('/api/iqdb/author', async input =>
      jobs ? { job: await jobs.start('iqdb_author', input) } : iqdb.author(input), jobs ? 202 : 201);
    putOne('/api/iqdb/questions/:ulid/teaching', (id, input) => iqdb.setTeaching(id, input));
    offline('/api/iqdb/proposals', (input, wm) => iqdb.proposals(input, wm), 201);
    offline('/api/iqdb/papers', (input, wm) => iqdb.papers(input, wm), 201);
    getOne('/api/workspace/relations/proposals/:ulid', id => relationReview.proposal(id));
    postOne('/api/workspace/relations/proposals/:ulid', (id, { decision }) => {
      if (decision === 'accept' || decision === 'reject')
        return decide ? decide(id, decision, {}, { type: 'content.createKnowledgeEdge' }) : relationReview[decision](id);
      throw fieldError('decision', '请选择采纳或拒绝此提议。', decision);
    });
    postOne('/api/workspace/relations/:ulid/undo', (id, input) => relationReview.undo(id, input));
    get('/api/textbooks', async (_p, url) => {
      const detailed = url.searchParams.has('shelf');
      const shelf = await textbook.list({ learner: studioLearner, shelf: detailed });
      return detailed ? { ...shelf, ...(await maintenanceShelf?.(shelf.pages.length === 0)) } : shelf;
    });
    post('/api/textbooks/generate', async input =>
      deps.scheduleTextbook ? { job: await deps.scheduleTextbook(input) } : textbook.generate({ ...input, learner: studioLearner }),
    deps.scheduleTextbook ? 202 : 201);
    post('/api/textbooks', ({ requestId, clientEditSeq, page }) =>
      textbook.create({ learner: studioLearner, requestId, clientEditSeq, page }), 201);
    offline('/api/textbooks/:ulid/pulse/questions', (input, _wm, [id]) => textbook.claim(tb(id!), input));
    getOne('/api/textbooks/:ulid/proposals', id => textbook.proposals(tb(id)));
    get('/api/textbooks/:ulid/proposals/:ulid', ([id, proposalId]) => textbook.proposal(tb(id!), proposalId!));
    post('/api/textbooks/:ulid/proposals/:ulid', ({ blockIds, retainHistorical }, [id, proposalId]) => {
      const selection = { blockIds, retainHistorical };
      if (!decide) return textbook.proposal(tb(id!), proposalId!, selection);
      const action = Array.isArray(blockIds) && !blockIds.length ? 'reject' : 'accept';
      return decide(proposalId!, action, selection, { type: 'content.reviseTextbookPage', pageId: id! });
    });
    postOne('/api/materials/:ulid/interrogate', (id, input) => textbook.interrogate(id, input));
    postOne('/api/materials/:ulid/receipt-textbook', (id, input) => textbook.mergeReceipt(id, input));
    postOne('/api/textbooks/:ulid/undo', (id, { undo_token }) => textbook.undo(tb(id), undo_token));
    postOne('/api/textbooks/:ulid/thought-pin', async (id, input) => {
      const { quote, blockId, expectedRev } = input;
      const message = '请核对教材段落和要钉住的原话。';
      if (typeof quote !== 'string' || !quote.trim() || /[\r\n\]]/u.test(quote) || [...quote].length > 60)
        throw fieldError('quote', message, quote);
      if (typeof blockId !== 'string' || !blockId.trim()) throw fieldError('blockId', message, blockId);
      if (typeof expectedRev !== 'number' || !Number.isSafeInteger(expectedRev)) throw fieldError('expectedRev', message, expectedRev);
      const requestId = endpointRequestId(input);
      const pinId = stableId('feynman-pin', id, requestId);
      const result = await textbook.distillBlock({
        pageId: id, classroomId: requestId, requestId, expectedRev, stickyBlockIds: [blockId.trim()],
        items: [{
          id: pinId, kind: 'explanation', operation: 'insert_after', targetBlockId: blockId, newBlockId: pinId,
          body: { kind: 'text', text: `[pin:${quote}]` }, summary: '学习者在反例后补充的原话',
        }],
      });
      if (!result.l2ProposalIds.length) throw requestError(409, '当前暂不能添加这条教材建议。');
      return { href: result.href, proposalId: result.l2ProposalIds[0] };
    }, 201);
    postOne('/api/textbooks/:ulid/assist', (id, input) => textbook.assist({ ...input, ...tb(id) }), 201);
    postOne('/api/textbooks/:ulid/concepts', (id, input) => textbook.linkConcept({ ...input, ...tb(id) }), 201);
    kit.json('DELETE', '/api/textbooks/:ulid/concepts/:ulid', ([id, edgeId]) => textbook.unlinkConcept({ ...tb(id!), edgeId: edgeId! }));
    get('/api/textbooks/:ulid/minefield', ([id], url) => textbook.minefield({ ...tb(id!), rev: parseRev(url) }));
    get('/api/textbooks/:ulid', ([id], url) => textbook.get({
      reentry: url.searchParams.get('reentry') === '1',
      ...tb(id!), includeCuriosity: true, rev: parseRev(url), ...(url.searchParams.get('expandAll') === '1' ? { expandAll: true } : {}),
    }));
    getOne('/api/textbooks/:ulid/conflicts', id => textbook.conflicts(tb(id)));
    post('/api/textbooks/:ulid/conflicts/:ulid/discard', (_input, [id, draft]) => textbook.discardConflict(tb(id!), draft));
    const revise = (id: string, { requestId, clientEditSeq, expectedRev, edits, conflictId }: Record<string, unknown>) =>
      textbook.revise({ ...tb(id), requestId, expectedRev, clientEditSeq, edits, conflictId, preserveDraft: true });
    postOne('/api/textbooks/:ulid/draft', revise);
    postOne('/api/textbooks/:ulid', revise);
    get('/api/today', (_p, url) => organizer.today(url.searchParams));
    get('/api/today/exam-taper', async (_p, url) => {
      const { policy, anxious } = await organizer.examTaper(url.searchParams);
      if (!policy) return { taper: null, anxious };
      if (policy.stage === 'exam_day') {
        const { stage, date } = policy;
        return { taper: { stage, date, title: policy.title ?? null, stableTopics: [], pocketTopics: [], reviews: [] }, anxious };
      }
      const { examTaper } = await organizer.today(url.searchParams);
      return { taper: examTaper ?? null, anxious };
    });
    get('/api/today/open', (_p, url) => organizer.open(url.searchParams));
    const withWatermark = async <T>(
      input: Record<string, unknown>, res: { setHeader(k: string, v: string): unknown }, fn: (wm?: string) => Promise<T>,
    ) => {
      const wm = optWatermark(input);
      const result = await fn(wm);
      if (wm !== undefined) res.setHeader('X-Deletion-Watermark', wm);
      return result;
    };
    post('/api/today/(rules|goal)', (input, [k], _req, res) =>
      withWatermark(input, res, wm => organizer[k === 'rules' ? 'rule' : 'goal'](input, wm)));
    offline('/api/today/submit', (input, wm) => organizer.submit(input, wm));
    kit.raw('GET', '/api/today/pocket-cheatsheet', async (_req, res, _p, url) => {
      const result = await organizer.pocketCheatsheet(url.searchParams);
      if (result.html !== undefined)
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(result.html);
      else sendJson(res, 200, result.data);
    });
    post('/api/today/pocket-cheatsheet/reconcile', (input, _p, _req, res) =>
      withWatermark(input, res, wm => organizer.reconcilePocketCheatsheet(input, wm)));
    get('/api/today/commute-audio', (_p, url) => organizer.commuteAudio(url.searchParams));
    get('/api/organizer', () => organizer.snapshot());
    post('/api/organizer/(tasks|notes)', (input, [k], _req, res) =>
      k === 'tasks' ? organizer.task(input) : withWatermark(input, res, wm => organizer.note(input, wm)));
    post('/api/materials/packet-triage', input => packetTriage.triagePacket(input), 201);
    getOne('/api/materials/packet-triage/:ulid', async id => requireTriage(await packetTriage.getPacketTriage(id)));
    postOne('/api/materials/packet-triage/:ulid/restore', async (id, input) => requireTriage(await packetTriage.restorePacketItem(
      id, { itemId: String(input.itemId ?? ''), decision: input.decision === 'skip' ? 'skip' : 'keep' },
    )));
    if (!db || !decide) return;
    createStrategicAlignmentRoutePack(openStrategicAlignment(db))(kit);
    createStudioCritiqueRoutePack({ db })(kit);
    createBusSurfaceRoutePack(db)(kit);
    createReadingPositionRoutePack(db)(kit);
    post('/api/materials/:ulid/public-link', (input, [sourceId]) => handlePublicLinkRead(db, { ...input, sourceId }, deps.publicLinkDeps));
    for (const decision of ['accept', 'reject'] as const) {
      postOne(`/api/proposals/:seg/${decision}`, (id, input) => decide(decodeURIComponent(id), decision, input));
    }
    get('/api/me/context-preview', (_p, { searchParams: sp }) => {
      const p = sp.get('privacyProfile');
      const query = sp.get('query') ?? undefined;
      return previewLearnerContext(db, sp.get('surface'), {
        privacyProfile: p === 'turn_only' || p === 'ephemeral_24h' ? p : 'standard', ...(query ? { query } : {}),
      });
    });
    get('/api/erasure/requests', () => listErasureRequests(db));
    kit.raw('GET', '/api/iqdb/questions/:ulid/image', async (_req, res, [id], url) => {
      const [rev, blockId, itemId] = [parseRev(url), url.searchParams.get('blockId'), url.searchParams.get('itemId')];
      const message = '题图需要固定版本与题位或块标识。';
      if (!rev) throw fieldError('rev', message, undefined);
      if (!blockId && !itemId) throw fieldError('blockId', message, undefined);
      if (blockId && itemId) throw fieldError('itemId', message, itemId);
      const send = (png: Buffer) => res.writeHead(200, {
        'Content-Type': 'image/png', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      }).end(png);
      const readImg = itemId
        ? readWorkbookQuestionImage(db, id!, rev, itemId, send) : readQuestionImage(db, id!, rev, blockId ?? '', send);
      if (!(await readImg.catch(() => undefined))) throw new RequestError(404, '题图暂不可读。');
    });
  };
}
const publicImageLimits = { maxInputPixels: 16_000_000, maxCropBytes: 1100 * 1024 };
const blindDropImageLimits = { maxInputPixels: 64_000_000, maxCropBytes: 32 * 1024 * 1024 };
async function cropImage(
  bytes: Buffer, mediaType: string, limits: { maxInputPixels: number; maxCropBytes: number },
  rect: (w: number, h: number) => { left: number; top: number; width: number; height: number },
) {
  const size = await readDocumentImage(bytes, mediaType, undefined, limits);
  if (size.kind !== 'available') return undefined;
  const box = rect(size.width, size.height);
  const crop = box.width > 0 && box.height > 0 ? await readDocumentImage(bytes, mediaType, box, limits) : undefined;
  return crop?.kind === 'available' && crop.image ? Buffer.from(crop.image.data, 'base64') : undefined;
}
export async function readIntakeDiagramPng(db: Db, fact: FactSnapshot, draftId: string) {
  const doc = intakeDocument(fact.value);
  if (doc.extraction.artifactKind === 'board_or_notes' && intakeIdFor(doc.materialId) !== fact.ref.id) return;
  const anchor = doc.purposePreset === 'learning' && doc.extraction.artifactKind === 'board_or_notes'
    ? doc.extraction.spatialAnchors?.find(a => a.id === draftId) : undefined;
  const page = anchor && (doc.original.mediaType === 'application/pdf' ? doc.original : intakeDocumentPages(doc)[anchor.page - 1]);
  const ref = anchor && page ? { ...anchor, sha256: page.sha256, rasterSha256: undefined }
    : doc.extraction.drafts?.questions.find(d => d.draftId === draftId)?.diagramCropRef;
  if (!ref || (!anchor && ref.bbox.every((edge, i) => edge === (i < 2 ? 0 : 1000)))) return;
  const pageNum = doc.original.mediaType === 'application/pdf' ? 1 : ref.page;
  const original = intakeDocumentPages(doc).find(i => i.page === pageNum);
  if (!original || original.sha256 !== ref.sha256) return;
  const bytes = await openIntakeObjects(db).readPage(doc.materialId, pageNum, original);
  if (digest(bytes) !== ref.sha256) return;
  let [targetBytes, targetType]: [Buffer, string] = [bytes, original.mediaType];
  if (original.mediaType === 'application/pdf') {
    const page = (await rasterizeIntakePdf(bytes, maxIntakePhotoPages))[ref.page - 1];
    if (!page || (ref.rasterSha256 !== undefined && digest(page) !== ref.rasterSha256)) return;
    targetBytes = page;
    targetType = 'image/png';
  }
  const [left, top, right, bottom] = ref.bbox;
  return cropImage(targetBytes, targetType, blindDropImageLimits, (w, h) => ({
    left: Math.floor((left * w) / 1000), top: Math.floor((top * h) / 1000),
    width: Math.ceil((right * w) / 1000) - Math.floor((left * w) / 1000),
    height: Math.ceil((bottom * h) / 1000) - Math.floor((top * h) / 1000),
  }));
}
function readWorkbookQuestionImage(db: Db, id: string, rev: number, itemId: string, send: (image: Buffer) => void) {
  const host = studioHost(db);
  return host.lockedTx(async tx => {
    const read = host.read(tx, 'storage');
    const fact = await read.fact(factId(id), { mode: 'pinned', rev: revision(rev) });
    if (fact.type !== workbookPaperType) return false;
    const paper = workbookPaper(fact.value);
    const question = paper.questions.find(q => q.id === itemId);
    const diagram = question?.kind !== 'bank' ? question?.intakeDiagram : undefined;
    const document = diagram && paper.materialId ? await readIntakeWorkbookDiagram(read, factId(paper.materialId), diagram) : undefined;
    const image = document && (await readIntakeDiagramPng(host.boundDb(tx), document, diagram!.draftId));
    if (!image) return false;
    send(image);
    return true;
  });
}
export function readQuestionImage(db: Db, id: string, rev: number, blockId: string, send?: (image: Buffer) => void) {
  const host = studioHost(db);
  const readImage = async (tx: ReadTransaction, storage: Db) => {
    const read = createCommandReadContext(tx, 'teaching');
    const fact = await read.fact(factId(id), { mode: 'pinned', rev: revision(rev), requirePurpose: 'teaching' });
    if (fact.type !== assetType) return;
    const asset = questionAsset(fact.value);
    const body = publicQuestionBlocks(asset).find(b => b.id === blockId)?.body;
    if (body?.kind !== 'image') return;
    await checkQuestionTeachingSources(read, asset);
    const image = await publicQuestionImage(read, asset, body.source);
    if (!image) return;
    if (image.kind === 'intake') return readIntakeDiagramPng(storage, image.document, image.draftId);
    const bytes = await openIntakeObjects(storage).readPage(image.owner, image.page, image.original);
    return cropImage(bytes, image.original.mediaType, publicImageLimits, (w, h) => ({
      left: Math.ceil(image.bounds.left * w), top: Math.ceil(image.bounds.top * h),
      width: Math.floor(image.bounds.right * w) - Math.ceil(image.bounds.left * w),
      height: Math.floor(image.bounds.bottom * h) - Math.ceil(image.bounds.top * h),
    }));
  };
  return send ? host.lockedTx(async tx => {
    const image = await readImage(tx, host.boundDb(tx));
    if (image) send(image);
    return image;
  }) : host.snapshot(tx => readImage(tx, db));
}
