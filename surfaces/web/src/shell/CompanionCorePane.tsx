import { companionMarkdown } from '@mangekyo/presentation-runtime';
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, type Ref, useMemo, useRef, useState, type FormEvent } from 'react';
import {
  api, formatLearnerError, isCarePauseTurn, remember, remembered, requestId, sessionPath,
  type Session, type Settings, type StudyAttachment,
} from '../api';
import '../companion.css';
import { teachCompanionMarker, useConversation } from '../conversation';
import { recordFromSession, RecordTitle, type CurrentObject } from '../current-record';
import { FeynmanClosureActions, FeynmanRibbon, lensFeynman, useFeynmanInvites } from '../feynman-ui';
import { checkMotifQuote, MotifNoteConfirmation } from '../knowledge-graph/MotifBreakdown';
import { Icon, Mark } from '../icons';
import { Message } from '../message';
import { Interaction, InteractionReceipts } from '../presentation/mkx/Interaction';
import { PurposeCapsule } from '../purpose-capsule';
import { RecoveryGuide } from '../recovery';
import { SpeechDictationButton } from '../shared/SpeechControls';
import type { IntakePurpose } from '../intake-purpose';
import {
  Banner, Button, CalmEmptyCard, Chip, extractSingleCurrentObject, formatStudyObjectCompanionContext,
  IconButton, isImeComposing, JumpToLatestButton, showUndoToast, StudyObjectChips, studyObjectKey,
  StudyObjectPickerTrigger, useAutoScrollFeed, type StudyObjectItem,
} from '../ui';
import { materialPath, type Material } from '../workspace';
import { useCheckCarePause } from './care-pause';
import {
  rememberScratchHintTarget, resolveSubmitPaperHintTarget, usePaperHintExposure,
  type PaperHintRef, type PaperHintTarget,
} from './companion-paper-hints';
import { useCompanionRoute } from './companion-route';
import { useCompanionSteer } from './companion-steer';
import { CompanionMaterialFocus, materialSections } from './CompanionMaterialFocus';
import {
  EMPTY_MOUNTS, encodeStructuredQuote, HintOpenGate, mountsByTurn, parseStructuredQuote, PendingThreadTurn,
  threadClass, UserTurnBubble,
} from './CompanionThreadParts';
import type { CopilotIntentChip } from './copilot-context';
import { copySource, CoreTurnItem } from './CoreTurnItem';
import { InlineGloss } from './InlineGloss';
import {
  FOCUS_COMPANION_COMPOSER_EVENT,
  type BacktraceLensPayload, type FocusCompanionComposerDetail, type ScratchAskPayload, type TextbookAsk,
} from './desk-lens-events';
import { SmBtn } from './DeskLensParts';
import { LEAVE_SPACE_HINT, useLeaveSpaceGate } from './dialogue-pacing';
import { isTurnOnlySession, usePrivateTurn } from './private-turn';
import { scratchDraftWire, ScratchPreview, useScratchDraft } from './ScratchPreview';
import { SourceInquiry } from './SourceInquiry';

export type DrawerFocus = {
  label: string;
  currentObject?: CurrentObject;
  textbookAsk?: TextbookAsk | undefined;
  sourceAsk?: BacktraceLensPayload['sourceAsk'];
  teaching?: Pick<BacktraceLensPayload, 'teachingAnchor' | 'prompt'>;
};

export type PaneSnapshot = {
  sessionId: string | null;
  currentTurnId?: string | null | undefined;
  status?: Session['status'] | undefined;
  supplement: string | undefined;
};
export interface CompanionCorePaneProps {
  snapshot?: Ref<PaneSnapshot>;
  onDraftChange?: () => void;
  supplement?: string | undefined;
  onReceived?: (() => void) | undefined;
  startWithReading?: boolean;
  reviewAccount?: boolean;
  mode: 'page' | 'lens';
  active?: boolean | undefined;
  caseId?: string | undefined;
  initial?: Session | undefined;
  settings: Settings | undefined;
  source?: Material | undefined;
  prepare?: boolean | undefined;
  entry?: CurrentObject | undefined;
  curiosity?: boolean | undefined;
  motif?: BacktraceLensPayload['motif'];
  quote?: string | undefined;
  quoteHintItem?: PaperHintRef | undefined;
  attachment?: StudyAttachment | undefined;
  suggestedDraft?: { readonly text: string; readonly seq: number; readonly force?: boolean | undefined } | undefined;
  focusComposerSeq?: number | undefined;
  intentChips?: readonly CopilotIntentChip[] | undefined;
  pageContext?: { readonly label: string; readonly summary: string } | undefined;
  onClearQuote?: ((sent?: boolean, keepPrivateDraft?: boolean) => void) | undefined;
  scratchAsk?: ScratchAskPayload | null | undefined;
  onClearScratch?: (() => void) | undefined;
  onSessionReady?: ((session: Session) => void) | undefined;
  activeFocus?: DrawerFocus | undefined;
  onOpenSettings?: (() => void) | undefined;
  onNavigate?: ((href: string) => void) | undefined;
  onSessionCreated?: ((sessionId: string) => void) | undefined;
  onReloadChats?: (() => void) | undefined;
}

export function CompanionCorePane({
  mode, startWithReading = false, active = true, caseId = 'companion', initial, settings: allSettings, source,
  prepare = false, entry, curiosity, supplement, snapshot, onDraftChange, onReceived, motif, quote = '',
  quoteHintItem, attachment, suggestedDraft, focusComposerSeq, intentChips, pageContext, onClearQuote, scratchAsk,
  onClearScratch, onSessionReady, activeFocus, onOpenSettings,
  onNavigate, onSessionCreated, onReloadChats, reviewAccount = false,
}: CompanionCorePaneProps) {
  const isPage = mode === 'page', variant = isPage ? 'page' : 'drawer';
  const chat = useConversation(caseId, active, initial, !curiosity);
  const { session, sessionId, busy, streamingReply, interruptedReply, progressLabel, reconnecting } = chat;
  const preparing = initial ? initial.attachment?.mode === 'prepare' : prepare;
  const shared = session?.attachment;
  const recovering = reviewAccount && !sessionId;
  const sourceAsk = sessionId ? undefined : activeFocus?.sourceAsk;
  const askSelection = useRef<(question: string) => Promise<void>>(null);
  const isolated = shared?.inquiry?.scope === 'selection-only';
  const {
    route, recipient, reviewingRoute, loadingRoute, routeError, routeUnavailable, routeChanged, sendBlocked, reviewNewRoute, finishReview,
  } = useCompanionRoute(allSettings, {
    preparing, hasSource: Boolean(source || sourceAsk), hasShared: Boolean(shared),
    accountConflict: chat.accountConflict || recovering,
  });
  const inquiryRecipient = active && route?.accountRevision && !sendBlocked && !routeChanged ? recipient : null;
  const isTurnOnly = isTurnOnlySession({ source, attachment: attachment ?? shared, session: session ?? initial });
  const [turnPurpose, setTurnPurpose] = useState<IntakePurpose>(startWithReading ? 'learning' : 'save_only');
  const turnScoped = Boolean(curiosity) || isTurnOnly || turnPurpose === 'turn_only';
  const { binding, setBinding, bindingError, setBindingError, startPrivateTurn } = usePrivateTurn(
    chat.start, Boolean(curiosity && quote.trim()),
  );
  const permitted = useMemo(() => (turnScoped || shared?.inquiry || recovering ? [] : (allSettings?.mcpServers ?? [])
    .filter(s => s.enabled && s.allowedTools.length)
    .map(({ id, url, allowedTools }) => ({ id, url, allowedTools }))), [allSettings?.mcpServers, turnScoped, shared, recovering]);
  const { scratchUi, setScratchUi, keepScratchAsDraft } = useScratchDraft(scratchAsk);
  const [openingRecord, setOpeningRecord] = useState(entry);
  const [pickedItems, setPickedItems] = useState<StudyObjectItem[]>([]);
  const [keepForTurn, setKeepForTurn] = useState<string>();
  const lastRecord = recordFromSession(session?.currentObject);
  const choiceKey = lastRecord && `${session?.currentTurnId ?? ''}:${lastRecord.kind}:${lastRecord.id}:${lastRecord.rev}`;
  const displayedRecord = sessionId ? lastRecord : openingRecord;
  const selectedRecord = !sessionId || (choiceKey && choiceKey === keepForTurn) ? displayedRecord : undefined;
  const drawerKey = curiosity ? 'curiosity' : motif ? `motif:${motif.edgeId}:${motif.day}` : initial?.id ?? 'new';
  const openingKey = isPage
    ? `free-chat:${source ? `${source.id}:${prepare}` : openingRecord ? `${openingRecord.kind}:${openingRecord.id}` : caseId}`
    : `draft:drawer:${drawerKey}`;
  const draftKey = sessionId ? `free-chat:${sessionId}` : openingKey;
  const [opening, setOpening] = useState(() => {
    if (curiosity) return supplement ?? '';
    if (sourceAsk || recovering) return '';
    const saved = remembered(draftKey);
    if (saved !== null) return saved;
    if (!isPage) return '';
    const query = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
    if (prepare && query?.get('probe') === '1') return '请根据这段材料让我自测，一次问一题，等我答完再讲解。';
    return prepare ? '请结合这段材料准备一份短讲义，再带我逐题自测。'
      : query?.has('review')
        ? '根据我这些实际错答，我在哪一步可能有困难？请引用其中一题，给我一道能验证你判断的追问。' : '';
  });
  const sections = useMemo(() => materialSections(source?.text ?? ''), [source?.text]);
  const [excerptIndex, setExcerptIndex] = useState(0);
  const activeExcerptIndex = Math.min(excerptIndex, Math.max(0, sections.length - 1));
  const excerpt = sections[activeExcerptIndex], excerptValid = !source || Boolean(excerpt?.text);
  const scrollRef = useRef<HTMLDivElement>(null), textarea = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const viewport = window.visualViewport;
    const shell = isPage && textarea.current?.closest<HTMLElement>('.product-shell');
    if (!shell || !viewport) return;
    // Some mobile keyboards shrink only the visual viewport, leaving fixed and sticky controls behind.
    const sync = () => {
      const inset = viewport.scale === 1 ? Math.max(0, window.innerHeight - viewport.height - viewport.offsetTop) : 0;
      shell.style.setProperty('--companion-keyboard', `${inset}px`);
    };
    sync();
    viewport.addEventListener('resize', sync);
    viewport.addEventListener('scroll', sync);
    return () => {
      viewport.removeEventListener('resize', sync);
      viewport.removeEventListener('scroll', sync);
      shell.style.removeProperty('--companion-keyboard');
    };
  }, [isPage]);
  const lastId = useRef<string | undefined>(initial?.id), appliedScratchRef = useRef('');
  const appliedSuggestedDraftRef = useRef(0), autoFilledDraftRef = useRef<string | null>(null);
  const prompt = session?.status === 'pending' ? chat.prompt : undefined;
  const pending = busy || binding || scratchUi.sending || (session?.status === 'pending' && !prompt);
  const thread = useRef<HTMLOListElement>(null);
  const notices = useRef<HTMLDivElement>(null);
  const pageFeed = useCallback(() => {
    const composer = textarea.current?.form;
    if (!composer) return;
    const last = notices.current?.lastElementChild ?? thread.current?.lastElementChild;
    const reply = last?.querySelector('.companion-turn');
    // Diagrams, artifacts and expanded evidence can follow the last paragraph.
    const block = reply && [...reply.children].findLast(el =>
      !el.matches('.companion-turn-audio, .companion-footnote-line, .visually-hidden') &&
      (!el.matches('.companion-footnote') || el.querySelector('.companion-footnote-panel')));
    const content = block?.matches('.turn-message') ? block.lastElementChild ?? block : block;
    return {
      feed: composer.parentElement, composer, header: composer.closest('.product-shell')?.querySelector('.app-top-bar'),
      last, content,
    };
  }, []);
  const { showJumpToLatest, scrollToBottom, pinToBottom } = useAutoScrollFeed({
    ...(isPage ? { pageFeed } : { containerRef: scrollRef }), active, deps: [session?.turns.length, streamingReply, pending],
  });
  useEffect(() => {
    if (!sessionId || sessionId === lastId.current) return;
    lastId.current = sessionId;
    if (!curiosity && !activeFocus?.sourceAsk && !reviewAccount) remember(openingKey, null);
    onSessionCreated?.(sessionId);
    onReloadChats?.();
  }, [sessionId, openingKey, curiosity, activeFocus?.sourceAsk, onSessionCreated, onReloadChats, reviewAccount]);
  useEffect(() => {
    if (!isPage || !sessionId || session?.status !== 'ready' || (session.turns.length ?? 0) !== 1) return;
    const timer = window.setTimeout(() => onReloadChats?.(), 2600);
    return () => window.clearTimeout(timer);
  }, [isPage, sessionId, session?.status, session?.turns.length, onReloadChats]);
  useEffect(() => setExcerptIndex(0), [source?.id]);
  const sessionFailed = session?.status === 'failed' || session?.status === 'unknown';
  const fatalLock = Boolean(chat.invalidated), unavailable = sessionFailed || fatalLock;
  const rawDraft = sessionId ? chat.draft : opening;
  const teaching = !curiosity && caseId === 'companion' && !prepare && !attachment && rawDraft.startsWith(teachCompanionMarker);
  const value = teaching ? rawDraft.slice(teachCompanionMarker.length) : rawDraft;
  const maxLength = 4000 - (teaching ? teachCompanionMarker.length : 0);
  const allowBg = (caseId === 'companion' && !turnScoped && !teaching && !motif && !shared?.inquiry &&
    (!recovering || turnPurpose === 'learning')) || undefined;
  const canBindQuestion = caseId === 'companion' && !prepare && !attachment && !source && !scratchAsk && !teaching;
  const edit = useCallback((text: string) => {
    autoFilledDraftRef.current = null;
    if (sessionId) chat.editDraft(text);
    else {
      setOpening(text);
      if (!curiosity && !sourceAsk && !recovering) remember(draftKey, text || null);
    }
  }, [sessionId, chat.editDraft, draftKey, curiosity, sourceAsk, recovering]);
  const editText = useCallback((text: string) => edit((teaching ? teachCompanionMarker : '') + text.slice(0, maxLength)),
    [edit, teaching, maxLength]);
  const postTurn = (path: string, body: Record<string, unknown>, reqId = requestId()) =>
    api<Session>(path, {
      method: 'POST', body: { requestId: reqId, route, mcpGrants: permitted, allowBackgroundUnderstanding: allowBg, ...body },
    });
  const { canSteer, steer, editSteer, submitSteer } = useCompanionSteer({
    mode: caseId,
    pending: pending && !curiosity && !binding && !isolated && !sourceAsk && !isTurnOnly,
    sessionId,
    sessionStatus: session?.status,
    currentTurnId: session?.currentTurnId,
    unavailable,
    cancelling: chat.cancelling,
    hasRetry: Boolean(chat.retryOperation),
  }, postTurn, chat.reload, pinToBottom);
  const inputLocked = (pending && !canSteer) || fatalLock || Boolean(chat.retryOperation) || (!isPage && !route);
  const prevQuoteRef = useRef(quote);
  const prevSuggestedDraftRef = useRef(suggestedDraft);
  useLayoutEffect(() => {
    const quoteChanged = prevQuoteRef.current !== quote;
    const suggestedCleared = Boolean(prevSuggestedDraftRef.current && !suggestedDraft);
    prevQuoteRef.current = quote;
    prevSuggestedDraftRef.current = suggestedDraft;
    const current = sessionId ? chat.draft : opening;
    const clearAutoFilled = () => {
      if (autoFilledDraftRef.current === null || current !== autoFilledDraftRef.current) return;
      autoFilledDraftRef.current = null;
      if (sessionId) chat.editDraft('');
      else setOpening('');
    };
    const hasNewDraft = Boolean(suggestedDraft && suggestedDraft.seq !== appliedSuggestedDraftRef.current);
    if (!hasNewDraft) {
      if (quoteChanged || suggestedCleared) clearAutoFilled();
      return;
    }
    if (sessionId && !session?.currentTurnId) return;
    appliedSuggestedDraftRef.current = suggestedDraft!.seq;
    if (turnScoped || sourceAsk || isolated || scratchAsk || teaching) {
      if (quoteChanged) clearAutoFilled();
      return;
    }
    const next = suggestedDraft!.text.slice(0, maxLength);
    if (suggestedDraft!.force) {
      if (inputLocked) return;
      const hasCustomDraft = Boolean(current.trim() && current !== autoFilledDraftRef.current);
      const combined = (hasCustomDraft ? `${current.trim()}\n${next}` : next).slice(0, maxLength);
      autoFilledDraftRef.current = hasCustomDraft ? null : combined;
      if (sessionId) chat.editDraft(combined);
      else setOpening(combined);
      if (textarea.current && !textarea.current.disabled) textarea.current.focus();
      return;
    }
    const savedSessionDraft = sessionId && !curiosity ? remembered(`draft:session:${sessionId}`) : null;
    if ((current.trim() || savedSessionDraft?.trim()) && current !== autoFilledDraftRef.current) return;
    autoFilledDraftRef.current = next;
    if (sessionId) chat.editDraft(next);
    else setOpening(next);
  }, [quote, suggestedDraft, sessionId, session?.currentTurnId, turnScoped, sourceAsk, isolated, scratchAsk,
      teaching, inputLocked, chat.draft, chat.editDraft, opening, curiosity, maxLength]);
  useEffect(() => {
    if (!scratchAsk || appliedScratchRef.current === scratchAsk.id) return;
    appliedScratchRef.current = scratchAsk.id;
    setScratchUi({ sending: false, saving: false, savedId: '', error: '' });
    editText(scratchAsk.userBubble);
    textarea.current?.focus();
  }, [scratchAsk, editText]);

  const trimmedValue = value.trim();
  const bodyWithItems = pickedItems.length > 0
    ? formatStudyObjectCompanionContext(pickedItems, trimmedValue) : trimmedValue;
  const autoPageQuote = !isPage && !sessionId && !quote && !attachment && !scratchAsk
    && !turnScoped && !isolated && !curiosity && !teaching && pageContext
    && (trimmedValue || pickedItems.length > 0)
    ? encodeStructuredQuote({ kind: 'page', title: pageContext.label, excerpt: pageContext.summary })
    : '';
  const composedPayload = (teaching ? teachCompanionMarker : '')
    + [quote || autoPageQuote, bodyWithItems].filter(Boolean).join('\n\n');
  const exploring = Boolean(curiosity && !sessionId && quote.trim());
  const detachedTurnOnly = Boolean(curiosity && !sessionId && !quote.trim());
  const privateText = exploring ? [quote, value].filter(Boolean).join('\n\n') : value;
  const messageTooLong = (turnScoped ? privateText : composedPayload).length > 4000;
  const canSendContent = sourceAsk ? Boolean(inquiryRecipient && trimmedValue)
    : isolated ? Boolean(trimmedValue)
    : exploring ? Boolean(canBindQuestion && route?.accountRevision)
    : detachedTurnOnly ? Boolean(trimmedValue && canBindQuestion && route?.accountRevision)
    : attachment || turnScoped ? Boolean(trimmedValue)
    : Boolean(trimmedValue || pickedItems.length > 0 || quote || scratchAsk);
  const mountsByTurnId = useMemo(() => mountsByTurn(session?.mounts), [session?.mounts]);

  const textbookAsk = turnPurpose === 'learning' && !turnScoped && !attachment && !source && !pickedItems.length
    ? activeFocus?.textbookAsk : undefined;
  async function submitScratchTurn(
    activeScratch: ScratchAskPayload, currentObject: CurrentObject | undefined, paperTarget: PaperHintTarget | null,
  ): Promise<boolean> {
    const text = (value.trim() || activeScratch.userBubble).slice(0, 4000);
    setScratchUi(prev => ({ ...prev, sending: true, error: '' }));
    try {
      const extra = {
        currentObject, scratchDraft: scratchDraftWire(activeScratch), pacing: pacing.metadata(),
        ...(textbookAsk && textbookAsk === activeScratch.context.textbookAsk &&
          { textbookAsk: { ...textbookAsk, purpose: 'learning' } }),
      };
      if (sessionId && session?.currentTurnId) {
        await postTurn(`${sessionPath(sessionId)}/answers`, { ...extra, parentId: session.currentTurnId, answer: text });
        chat.reload();
      } else {
        const created = await postTurn('/sessions', { ...extra, caseId, question: text });
        if (paperTarget) rememberScratchHintTarget(created.id, paperTarget, created.currentTurnId ?? null);
        onSessionReady?.(created);
        onReloadChats?.();
      }
      onClearScratch?.();
      return true;
    } catch (error) {
      setScratchUi(prev => ({ ...prev, error: formatLearnerError(error, '暂时未能送出草稿提问，草稿已保留，可重试。') }));
      return false;
    } finally {
      setScratchUi(prev => ({ ...prev, sending: false }));
    }
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (canSteer) return void submitSteer();
    if (proposal || pending || sendBlocked || fatalLock || !canSendContent || messageTooLong ||
        chat.retryOperation || chat.outdatedDraft || chat.refreshingConflict) return;
    pinToBottom();
    if (sourceAsk) return askSelection.current?.(value.trim());
    if (motif && !turnScoped) {
      setBindingError('');
      setBinding(true);
      const allowed = await checkMotifQuote(motif, quote).catch(() => false);
      setBinding(false);
      if (!allowed) {
        setBindingError('共创依据已变化，本轮没有发送。请移除引用或开始新对话。');
        return;
      }
    }
    const effectiveRecord = turnScoped || isolated ? undefined :
      (activeFocus?.currentObject ?? selectedRecord ?? extractSingleCurrentObject(pickedItems));
    const strategy = /^> \[\[blind:([^\]\n]+)\]\]$/m.exec(quote)?.[1];
    if (strategy) {
      setBinding(true);
      const query = new URLSearchParams({ kind: 'strategy', id: strategy });
      const allowed = !turnScoped && !isolated && !attachment && !effectiveRecord && !teaching &&
        await api<{ available: boolean }>(`/today/open?${query}`, { cache: 'no-store' }).catch(() => null);
      setBinding(false);
      if (!allowed || !allowed.available) {
        onClearQuote?.();
        setBindingError('无法核验这组旧题，本轮没有发送。请回到今天重新选择。');
        return;
      }
    }
    const signals = !turnScoped && caseId === 'companion' ? pacing.metadata() : undefined;
    const learnerAsk = textbookAsk && (textbookAsk.kind === 'text_ask' || (quote && textbookAsk.kind === 'voice_ask')) &&
      !teaching && (value.trim() || quote)
      ? { ...textbookAsk, purpose: 'learning' as const, ...(value.trim() && { question: value.trim() }) } : undefined;
    const isScratchSubmit = Boolean(scratchAsk && !attachment && !source);
    const preferredHint = isScratchSubmit && scratchAsk
      ? { paperId: scratchAsk.context.paperId, itemId: scratchAsk.context.questionId }
      : quote && quoteHintItem ? quoteHintItem : undefined;
    const paperTarget = !turnScoped && !isolated
      ? resolveSubmitPaperHintTarget(sessionId, preferredHint)
      : null;
    paperHint.track(paperTarget);
    let ok = false;
    if (isolated) ok = await chat.send([], route);
    else if (turnScoped && (sessionId || !isTurnOnly)) {
      ok = await startPrivateTurn(privateText.trim(), canBindQuestion, route);
    }
    else if (isScratchSubmit && scratchAsk) ok = await submitScratchTurn(scratchAsk, effectiveRecord, paperTarget);
    else if (attachment && !sessionId) ok = await chat.start(value.trim(), attachment, undefined, route, undefined, undefined, signals);
    else if (sessionId) {
      const hasExtra = pickedItems.length > 0 || Boolean(quote);
      const override = hasExtra ? composedPayload : undefined;
      ok = await chat.send(permitted, route, effectiveRecord, allowBg, override, signals, learnerAsk);
    } else if (excerptValid) {
      const att: StudyAttachment | undefined = source ? { id: source.id, title: source.title,
        text: excerpt!.text, mode: prepare ? 'prepare' : 'ask' } : undefined;
      ok = await chat.start(turnScoped ? rawDraft : composedPayload, att, permitted, route, effectiveRecord, allowBg, signals, learnerAsk);
    }
    if (ok) {
      pacing.reset();
      autoFilledDraftRef.current = null;
      if (!sessionId) {
        setOpening('');
        if (!curiosity && !recovering) remember(draftKey, null);
      }
      if (pickedItems.length > 0) setPickedItems([]);
      if (!curiosity && (quote || attachment)) onClearQuote?.(!turnScoped && !isScratchSubmit);
      if (sessionId && turnScoped && !curiosity) remember(`draft:session:${sessionId}`, null);
      setTurnPurpose('save_only');
    } else {
      paperHint.clearUnbound();
    }
    finishReview();
  }
  const clearOpeningRecord = () => {
    remember(openingKey, null);
    remember(`free-chat:${caseId}`, opening);
    setOpeningRecord(undefined);
    history.replaceState(null, '', '/companion');
  };
  const turns = session?.turns ?? [];
  const { byTurn, waiting, finish } = chat.interactions;
  const hasThread = Boolean(turns.length || pending || prompt || waiting.length || session?.pendingAnswer || interruptedReply);
  const paperHint = usePaperHintExposure(session, active, isTurnOnly, streamingReply, interruptedReply, curiosity);
  const runTracked = async (send: () => Promise<boolean>) => {
    const track = !turnScoped && !isolated;
    if (track) paperHint.track(resolveSubmitPaperHintTarget(sessionId));
    const ok = await send();
    if (track && !ok) paperHint.clearUnbound();
    return ok;
  };
  const currentGate = paperHint.gateForTurn(session?.currentTurnId ?? undefined);
  const latest = turns.at(-1);
  useCheckCarePause(isCarePauseTurn(latest) ? latest?.turnId ?? session?.id : undefined);
  const allowInvite = useFeynmanInvites(active && caseId === 'companion' && !turnScoped && !isCarePauseTurn(latest));
  const live = isCarePauseTurn(latest) ? undefined : chat.liveFeynman ?? latest?.feynman;
  useEffect(() => {
    if (isPage || !active) return;
    lensFeynman.dispatch(live);
    return () => { lensFeynman.dispatch(undefined); };
  }, [live, isPage, active]);
  const canClose = allowInvite && !pending && !unavailable && !chat.retryOperation && !chat.outdatedDraft &&
    !chat.accountConflict && !chat.refreshingConflict && !sendBlocked && !value.trim() && !quote && !pickedItems.length;
  const teachingSource = activeFocus?.teaching;
  const invitation = turns.findLast(t => t.feynman?.round === 1) ?? turns.findLast(t => t.feynman?.active);
  const closure = canClose && live?.defensePassed && (
    <FeynmanClosureActions key={latest?.turnId} turns={turns} pageId={lastRecord?.kind === 'page' ? lastRecord.id : undefined}
      anchor={teachingSource?.prompt && invitation?.answer?.includes(teachingSource.prompt) ? teachingSource.teachingAnchor : undefined}
      onCheck={prompt => {
        pinToBottom();
        void runTracked(() => chat.send(permitted, route, undefined, undefined, prompt));
      }} />
  );
  const pendingMounts = session?.status === 'pending' && session.currentTurnId
    ? (mountsByTurnId.get(session.currentTurnId) ?? EMPTY_MOUNTS) : EMPTY_MOUNTS;
  const toolbarLocked = pending || fatalLock || Boolean(chat.retryOperation);
  useLayoutEffect(() => {
    if (exploring) onDraftChange?.();
  }, [opening, exploring, toolbarLocked, onDraftChange]);
  useImperativeHandle(snapshot, () => ({
    sessionId,
    currentTurnId: session?.currentTurnId ?? null,
    status: session?.status,
    supplement: exploring && !toolbarLocked ? opening : undefined,
  }), [sessionId, session?.currentTurnId, session?.status, exploring, toolbarLocked, opening]);
  useLayoutEffect(() => {
    if (isPage && exploring && quote && opening === supplement) onReceived?.();
  }, [isPage, exploring, quote, opening, supplement, onReceived]);
  const lastFocusSeqRef = useRef(0);
  const valueRef = useRef(value);
  valueRef.current = value;
  useEffect(() => {
    if (!active || inputLocked || !focusComposerSeq || focusComposerSeq === lastFocusSeqRef.current) return;
    lastFocusSeqRef.current = focusComposerSeq;
    const focusNow = () => {
      const el = textarea.current;
      if (el && !el.disabled) el.focus();
    };
    focusNow();
    if (mode !== 'lens' || typeof requestAnimationFrame !== 'function') return;
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => {
        const el = textarea.current;
        const activeEl = document.activeElement;
        const sheet = el?.closest('.desk-lens-sheet');
        if (!el || el.disabled || !sheet) return;
        const insideSheet = !activeEl || activeEl === document.body || sheet.contains(activeEl);
        const inField = activeEl instanceof HTMLInputElement || activeEl instanceof HTMLTextAreaElement;
        if (insideSheet && activeEl !== el && !inField) {
          el.focus();
        }
      });
    });
    return () => {
      cancelAnimationFrame(outer);
      if (inner) cancelAnimationFrame(inner);
    };
  }, [active, inputLocked, focusComposerSeq, mode]);
  useEffect(() => {
    if (typeof window === 'undefined' || !active) return;
    const onFocusComposer = (event: Event) => {
      const detail = (event as CustomEvent<FocusCompanionComposerDetail | undefined>).detail;
      if (detail?.target && detail.target !== 'any' && detail.target !== mode) return;
      const promptText = detail?.prompt?.trim();
      if (promptText && !inputLocked && !turnScoped && !sourceAsk && !isolated) {
        const current = valueRef.current;
        const next = current.trim() && current !== autoFilledDraftRef.current
          ? `${current.trim()}\n${promptText}`
          : promptText;
        editText(next);
      }
      const el = textarea.current;
      if (el && !el.disabled) {
        el.scrollIntoView?.({ block: 'nearest' });
        el.focus();
      }
    };
    window.addEventListener(FOCUS_COMPANION_COMPOSER_EVENT, onFocusComposer);
    return () => window.removeEventListener(FOCUS_COMPANION_COMPOSER_EVENT, onFocusComposer);
  }, [active, mode, inputLocked, turnScoped, sourceAsk, isolated, editText]);
  const activeValue = canSteer ? steer.draft : value;
  const pacing = useLeaveSpaceGate(draftKey, Boolean(activeValue.trim()));
  const activeEdit = (text: string) => {
    pacing.recordEdit(text.length < activeValue.length);
    chat.dismissCorrection();
    if (canSteer) editSteer(text);
    else editText(text);
  };
  const requestHint = useCallback((text: string) => {
    editText(text);
    textarea.current?.focus();
  }, [editText]);
  const canRequestHint = !inputLocked && !pending && !rawDraft && !isTurnOnly && !curiosity && session?.status === 'ready';
  const proposal = chat.correction && 'proposal' in chat.correction && !fatalLock && !chat.outdatedDraft && !isTurnOnly
    ? chat.correction.proposal : undefined;
  const stopBtn = <Button type="button" variant="danger" size={isPage && !canSteer ? undefined : 'sm'}
    disabled={chat.cancelling} onClick={() => void chat.cancel()}>{chat.cancelling ? '正在停止…' : '停止生成'}</Button>;
  const steerDisabled = steer.sending || !steer.draft.trim() || steer.draft.length > 4000;
  const steerBtn = <SmBtn type="submit" v="filled" title="中途插话转向（⌘ / Ctrl + Enter）"
    trailingIcon={<Icon name="send" />} disabled={steerDisabled}>{steer.sending ? '发送中…' : '插话'}</SmBtn>;
  const sendControl = canSteer ? <div className="companion-steer-actions">{steerBtn}{stopBtn}</div> : pending && sessionId ? stopBtn : (
    <Button type="submit" variant="filled" size={isPage ? undefined : 'sm'} title="发送（⌘ / Ctrl + Enter）" trailingIcon={<Icon name="send" />}
      disabled={Boolean(proposal) || sendBlocked || (!sessionId && !excerptValid) || !canSendContent || messageTooLong ||
        inputLocked || chat.refreshingConflict || chat.outdatedDraft}>
      {reviewingRoute ? '确认发送' : '发送'}
    </Button>
  );
  const disconnected = session?.status === 'pending' && reconnecting;
  const blockedPartial = session?.failureKind === 'evidence' || session?.failureKind === 'workspace';
  const partial = disconnected
    ? (blockedPartial ? undefined : streamingReply || interruptedReply)
    : !pending && !blockedPartial ? interruptedReply : undefined;
  const interruptedAction = <SmBtn type="button" onClick={() => void copySource(partial!, '已复制已生成内容')}>复制已生成</SmBtn>;
  const retryRequest = () => {
    if (chat.retryOperation && !turnScoped && !isolated) {
      paperHint.track(resolveSubmitPaperHintTarget(sessionId));
    }
    chat.retry();
  };
  const problemAction = chat.retryOperation || chat.problem?.source === 'read'
    ? <SmBtn onClick={retryRequest}>{chat.retryOperation ? '重试原请求' : '重试'}</SmBtn>
    : chat.problem?.access === 'workspace'
      ? <a href="/me?section=models" target="_blank" rel="noreferrer">检查模型的工作区授权</a>
      : chat.problem?.access === 'record'
        ? <a href="/me?section=privacy" target="_blank" rel="noreferrer">检查学习记录授权</a> : undefined;
  const pickerLabel = pickedItems.length > 0 ? `已选 ${pickedItems.length} 项` : '选学习项';
  const jump = <JumpToLatestButton visible={showJumpToLatest}
    onClick={() => scrollToBottom(!isPage)} />;
  const confirmation = !pending && !turnScoped && motif && !quote && latest &&
    <MotifNoteConfirmation key={latest.turnId} anchor={motif} turn={latest} />;
  const threadContent = <>
    {sourceAsk && <SourceInquiry key={JSON.stringify([sourceAsk, route, inquiryRecipient])}
      source={sourceAsk} busy={toolbarLocked} ask={askSelection} recipient={inquiryRecipient}
      onAsk={(prompt, selected) => runTracked(() => chat.start(prompt, selected, [], route, undefined, false))} />}
    {isPage && shared && <a className="context-tag" href={materialPath(shared.id)}><Icon name="book" />{shared.title}</a>}
    {isPage && source && !sessionId && (
      <CompanionMaterialFocus source={source} prepare={prepare} sections={sections} activeExcerptIndex={activeExcerptIndex}
        setExcerptIndex={setExcerptIndex} disabled={busy || Boolean(chat.retryOperation)}
        recipient={recipient} />
    )}
    {!isPage && !route && <CalmEmptyCard compact title="尚未配置可用模型" description="不连模型也能先翻看已有教材、错题与历史对话，配置好模型后即可实时提问。"
      action={onOpenSettings ? <SmBtn v="tonal" onClick={onOpenSettings}>前往学习设置</SmBtn> : undefined}
        offlineAction={onNavigate ? <SmBtn onClick={() => onNavigate('/materials')}>先看材料库</SmBtn> : undefined} />}
    {!sourceAsk && !source && !hasThread && !unavailable && (isPage ? (
      <div className="chat-welcome"><Mark /><h2>你卡在哪一步？</h2>
        <p>写下你的问题，也可以贴出自己的解法。</p></div>
    ) : route ? <CalmEmptyCard compact title="随时问同伴" description="直接写下卡住的一步，或点上方「引用」带上当前页面内容。" /> : null)}
    {hasThread && (
      <>
        <FeynmanRibbon feynman={live} />
        {active && session && !isTurnOnly && !curiosity && (
          <InlineGloss key={session.id} session={session} thread={thread} />
        )}
        <ol ref={thread} className={isPage ? 'turns chat-thread' : 'drawer-thread'} data-purpose-mode={isTurnOnly ? 'turn_only' : undefined}>
          {turns.map((turn, i) => (
            <CoreTurnItem closure={i === turns.length - 1 ? closure : undefined}
              interactions={turn.turnId && byTurn.has(turn.turnId) && <InteractionReceipts items={byTurn.get(turn.turnId)} />}
              key={turn.turnId ?? i} variant={variant} turn={turn} sessionId={session?.id}
              turnOnly={isTurnOnly || Boolean(curiosity)}
              mounts={turn.turnId ? (mountsByTurnId.get(turn.turnId) ?? EMPTY_MOUNTS) : EMPTY_MOUNTS}
              applySnapshot={chat.applySnapshot} reload={chat.reload} onNavigate={onNavigate}
              hintGate={paperHint.gateForTurn(turn.turnId)}
              onHint={canRequestHint && i === turns.length - 1 ? requestHint : undefined} />
          ))}
          {!pending && session?.pendingAnswer && (
            <li className={threadClass(variant, 'turn')}>
              <UserTurnBubble variant={variant} text={session.pendingAnswer} />
            </li>
          )}
          {!pending && (waiting.length > 0 || prompt) && <li className={threadClass(variant, 'turn')}>
            <InteractionReceipts items={waiting} />
            {prompt && <Interaction key={prompt.checkId} prompt={prompt} onDone={finish} />}
          </li>}
          {pending && !partial && <PendingThreadTurn variant={variant} chat={chat}
            interactions={<InteractionReceipts items={waiting} />}
            pendingMounts={pendingMounts} steers={steer.list} onNavigate={onNavigate}
            hintGate={currentGate}
            progress={reconnecting ? '正在重连…' : progressLabel || (isPage ? '正在连接同伴…' : '同伴正在处理…')} />}
          {partial && (
            <li key="interrupted" className={isPage ? 'turn' : 'drawer-turn'}>
              <article className={isPage ? 'companion-turn' : 'companion-drawer-reply'}>
              {currentGate ? (
                <HintOpenGate gate={currentGate} />
              ) : (
                <>
                  <Banner
                    tone="amber"
                    {...(!disconnected && { onDismiss: chat.clearInterruptedReply })}
                    action={interruptedAction}
                  >
                    {disconnected ? '连接中断' : session?.failureKind === 'length' ? '回复达到长度上限' : '回复未完成'}，已保留已生成内容
                    {disconnected && reconnecting && '，正在重连…'}
                  </Banner>
                  <Message text={companionMarkdown(partial)} interrupted onNavigate={onNavigate} />
                </>
              )}
            </article></li>
          )}
        </ol>
      </>
    )}
    {!isPage && <>{confirmation}{jump}</>}
    <div ref={notices} className={isPage ? 'chat-notices' : 'desk-lens-notices'}>
      {isPage && confirmation}
      {sessionFailed && <RecoveryGuide session={session}
        resendDisabled={pending || sendBlocked || Boolean(chat.retryOperation || value.trim() || chat.accountConflict)}
        onOpenLink={onNavigate} onResend={() => {
          if (!session.pendingAnswer) return;
          pinToBottom();
          if (turnScoped) void startPrivateTurn(session.pendingAnswer, canBindQuestion, route);
          else void runTracked(() => chat.send(
            permitted, route, activeFocus?.currentObject ?? selectedRecord, allowBg, session.pendingAnswer,
          ));
        }} />}
      {proposal && (
        <section className="m3-card" aria-label="核对原答">
          <h3>《{proposal.title}》第 {proposal.number} 题</h3>
          <p>原答为 <strong>{proposal.original}</strong>，要更正为 <strong>{proposal.edit.text}</strong> 吗？</p>
          <Button type="button" variant="text" disabled={pending} onClick={chat.dismissCorrection}>取消</Button>
          <Button type="button" variant="filled" disabled={pending} onClick={async () => {
            if (await chat.confirmOriginalAnswer()) edit('');
          }}>确认更正原答</Button>
        </section>
      )}
      {chat.correction && 'message' in chat.correction && (
        <Banner tone="info" onDismiss={chat.dismissCorrection}>{chat.correction.message}</Banner>
      )}
      {chat.problem && <Banner tone="danger" action={problemAction}>{chat.problem.message}</Banner>}
      {(chat.outdatedDraft || chat.conflict) && <Banner tone="amber"
        action={<SmBtn onClick={() => chat.editDraft(chat.draft)}>用于当前问题</SmBtn>}>问题已经更新。</Banner>}
    </div>
  </>;
  const dangerBanners = [bindingError, routeError, steer.error, scratchUi.error,
    !canSteer && messageTooLong ? '问题超出长度上限，请缩短后发送。' : ''].filter(Boolean);
  const settingsBtn = !route ? <Button variant="text" size="sm" {...(onOpenSettings
    ? { onClick: onOpenSettings } : { href: '/me?section=models' })}>打开学习设置</Button> : undefined;
  const showRouteReview = (isPage || sourceAsk) && !sessionId && !pending && !chat.retryOperation && !reviewingRoute
    && (route || recovering)
    && (routeUnavailable || chat.accountConflict || recovering || routeChanged);
  const parsedQuote = !attachment && quote ? parseStructuredQuote(quote) : undefined;
  const composerForm = (
    <form className={isPage ? 'chat-composer' : 'companion-drawer-composer'}
      onSubmit={e => void submit(e)} data-purpose-mode={turnScoped ? 'turn_only' : undefined}>
      {scratchAsk && (
        <ScratchPreview scratchAsk={scratchAsk} scratchUi={scratchUi} keepScratchAsDraft={keepScratchAsDraft}
          onClearScratch={onClearScratch} />
      )}
      {(attachment || (quote && (!turnScoped || exploring))) && (
        <div className="companion-quote-chip">
          {parsedQuote ? (
            <span style={{ display: 'block', maxHeight: '15dvh', overflowY: 'auto' }}>
              <strong>引用 · {parsedQuote.title}</strong>
              {parsedQuote.excerpt && <>{'\n'}{parsedQuote.excerpt}</>}
            </span>
          ) : (
            <span>{attachment?.selection?.once ? '仅本轮 · ' : ''}{attachment?.text ?? quote}{attachment && recipient &&
              <small> · 接收方 {recipient}</small>}</span>
          )}
          {onClearQuote && (
            <IconButton
              label="移除引用"
              size="sm"
              disabled={toolbarLocked}
              onClick={() => {
                setBindingError('');
                onClearQuote(false, Boolean(exploring && trimmedValue));
              }}
            >
              <Icon name="close" />
            </IconButton>
          )}
        </div>
      )}
      {isPage && displayedRecord && !turnScoped && (
        <div className="companion-record-bar"><span>{sessionId ? '关联记录：' : '本次关联：'}
          <RecordTitle record={displayedRecord} key={chat.problem?.access} /></span>{sessionId
          ? <label><input type="checkbox" disabled={toolbarLocked} checked={Boolean(selectedRecord)}
            onChange={e => setKeepForTurn(e.target.checked ? choiceKey : undefined)} />下轮继续带上</label>
          : <SmBtn onClick={clearOpeningRecord}>解除关联</SmBtn>}</div>
      )}
      {chat.accountConflict && sessionId && <Banner tone="amber">
        模型账户已变更。草稿留在下方输入框，可选中复制。打开新对话后请粘贴，核对接收账户和用途，再手动发送。
        {shared && '材料不会带过去，需要时请从材料页重新选择并核对授权。'}
        <SmBtn type="button" disabled={!value} onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            showUndoToast({ phase: 'success', message: '已复制草稿', durationMs: 3000 });
          } catch {
            textarea.current?.focus();
            textarea.current?.select();
            showUndoToast({ phase: 'error', message: '请在输入框中手动复制草稿。', durationMs: 3500 });
          }
        }}>复制草稿</SmBtn>
        <a href="/companion?reviewAccount=1" target="_blank" rel="noreferrer">打开新对话核对账户</a>
      </Banner>}
      {!sessionId && (recovering || chat.accountConflict || reviewingRoute) && <Banner tone="amber">
        {recovering ? '请从原对话手动粘贴草稿。此页不会带入原对话、附件或授权。' : '请重新核对模型账户。'}
        {reviewingRoute && <>接收方为 {recipient}（{route?.model}）。请检查下方用途，再点确认发送。</>}
        <a href="/me?section=models" target="_blank" rel="noreferrer">查看模型账户</a>
      </Banner>}
      {isPage && routeUnavailable && <Banner tone="info" action={settingsBtn}>{!route
        ? '还没有连接模型，先在学习设置里选一个即可开始对话。' : '模型配置刚刚改过，确认后用新模型继续。'}</Banner>}
      {showRouteReview && <SmBtn disabled={loadingRoute} onClick={() => void reviewNewRoute()}>确认后用新模型继续</SmBtn>}
      {dangerBanners.map((msg, i) => <Banner key={i} tone="danger">{msg}</Banner>)}
      {isolated && <small>继续提问也只发送新问题和原选段，不包含题名、背景或历史对话。</small>}
      {!sourceAsk && !isolated && !turnScoped && turnPurpose === 'save_only' && (
        <div className="field-help">
          草稿只保存在本地，发送后同伴会结合你授权的学习资料来回答。
          {startWithReading && !sessionId && route && (
            <SmBtn type="button" disabled={toolbarLocked} onClick={() => setTurnPurpose('learning')}>
              允许同伴阅读本对话
            </SmBtn>
          )}
        </div>
      )}
      {exploring && <p className="field-help">这段灵感只随本轮发给所选模型，不进入复习计划。继续聊会另开一轮。</p>}
      {detachedTurnOnly && (
        <p className="field-help">
          已移除原灵感引用，你的补充仅保留在当前仅本轮临时草稿中（不写入本机，关闭即清空）。
          {onClearQuote && (
            <SmBtn type="button" disabled={toolbarLocked} onClick={() => onClearQuote(false, false)}>
              放弃草稿并退出
            </SmBtn>
          )}
        </p>
      )}
      {!exploring && !detachedTurnOnly && turnScoped && (sessionId || !isTurnOnly) && (
        <p className="field-help">发送会将问题存为仅本人可回看的单轮材料，并另开对话，不带入引用或学习项。</p>
      )}
      {isTurnOnly && <div className="companion-privacy-bar" role="status"><Chip
        tone="amber">🔒 仅本轮隐私模式</Chip><span>本轮不会带入外部工具或写入后台整理。</span></div>}
      {!sourceAsk && !isolated && <div className="companion-mode-bar" role="toolbar" aria-label="对话模式">
        <PurposeCapsule
          value={turnScoped ? 'turn_only' : turnPurpose} disabled={toolbarLocked || isTurnOnly || Boolean(curiosity)}
          onChange={purpose => {
            setBindingError('');
            setTurnPurpose(purpose);
          }}
          unavailable={{
            ...(!canBindQuestion && { turn_only: '请在没有附件、草稿或教学活动的普通对话中使用。' }),
            ephemeral_24h: '同伴对话暂不支持阅后即焚；需要时请在「交入」里选它。',
          }}
        />
        {!turnScoped && !attachment && (
          <StudyObjectPickerTrigger selected={pickedItems} onChange={setPickedItems} disabled={toolbarLocked || !route}
            title="选要带给同伴的学习项" label={pickerLabel} />
        )}
        {(allowInvite || teaching || live?.active) && !prepare && !turnScoped && !attachment && (
          <SmBtn type="button" v={teaching || live?.active ? 'filled' : 'tonal'} disabled={toolbarLocked || !route}
            aria-pressed={teaching || Boolean(live?.active)}
            onClick={() => {
              if (live?.active) edit('结束我来教同伴' + (value ? '\n' + value.slice(0, 3990) : ''));
              else edit(teaching ? value : teachCompanionMarker + value.slice(0, 4000 - teachCompanionMarker.length));
              textarea.current?.focus();
            }}>{teaching || live?.active ? '退出「我来教同伴」' : '我来教同伴'}</SmBtn>
        )}
      </div>}
      {pickedItems.length > 0 && !turnScoped && (
        <StudyObjectChips items={pickedItems} disabled={toolbarLocked}
          onRemove={item => setPickedItems(prev => prev.filter(x => studyObjectKey(x) !== studyObjectKey(item)))} />
      )}
      {!isPage && !curiosity && !isolated && !sourceAsk && !turnScoped && !pending && !value.trim()
        && Boolean(intentChips?.length) && (
        <div className="copilot-intent-chips" role="group" aria-label="快捷意图">
          {intentChips!.map(chip => (
            <button
              key={chip.id}
              type="button"
              className="m3-chip m3-chip--interactive copilot-intent-chip"
              disabled={inputLocked}
              onClick={() => {
                editText(chip.prompt);
                textarea.current?.focus();
              }}
            >
              {chip.label}
            </button>
          ))}
        </div>
      )}
      <textarea ref={textarea} aria-label={canSteer ? '中途插话给同伴' : '给同伴的话'} rows={isPage ? 3 : 2}
        maxLength={canSteer ? 4000 : maxLength} value={activeValue} disabled={inputLocked}
        placeholder={canSteer ? '同伴正在生成中，输入补充或新方向按发送可实时转向…' : !route ? '配置模型后即可直接在这里提问'
          : !turnScoped && pickedItems.length > 0 ? '补充你想追问的问题（可留空直接发送已选学习项）…' : teaching
            ? '用自己的话解释原理或方法…' : isPage ? '写给学习同伴…' : '写下卡住的那一步…'}
        onChange={e => activeEdit(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) &&
          !isImeComposing(e)) e.currentTarget.form?.requestSubmit(); }} />
      {!pending && pacing.muted && <p className="companion-leave-space-hint">{LEAVE_SPACE_HINT}</p>}
      <SpeechDictationButton key={draftKey} append={spoken => activeEdit(activeValue + spoken)}
        disabled={inputLocked} leading={isPage && jump} send={sendControl} />
    </form>
  );
  if (isPage) {
    return (
      <section className="personal-chat" aria-label="学习同伴" data-copilot-surface="companion-page">
        {threadContent}{composerForm}
      </section>
    );
  }
  return <><div ref={scrollRef} className="companion-sheet-scroll">{threadContent}</div>
    <footer className="m3-sheet-footer">{composerForm}</footer></>;
}
