import { CarePauseContext, useCheckCarePause } from './care-pause';
import { StandingDirectiveCard } from './StandingDirectiveCard';
import { recordHintExposure } from '../workbook-v2/api';
import { LEAVE_SPACE_HINT, useLeaveSpaceGate } from './dialogue-pacing';
import { companionMarkdown } from '@mangekyo/presentation-runtime';
import { memo, useCallback, useContext, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import {
  api, apiFetch, formatLearnerError, isCarePauseTurn, remember, remembered, requestId, sessionPath, submissionId,
  type Session, type Settings, type StudyAttachment, type Turn,
} from '../api';
import { SaveCuriosity } from '../CuriosityEcho';
import { ReadAloudPurposeContext } from '../classroom-voice';
import '../companion.css';
import { teachCompanionMarker, useConversation } from '../conversation';
import { recordFromSession, recordLabel, teachingPage, type CurrentObject } from '../current-record';
import { FeynmanClosureActions, FeynmanRibbon, lensFeynman, useFeynmanInvites } from '../feynman-ui';
import { checkMotifQuote, MotifNoteConfirmation } from '../knowledge-graph/MotifBreakdown';
import { Icon, Mark } from '../icons';
import { Message, ReadReply } from '../message';
import { chatRoute, type Route } from '../model-route';
import type { ArtifactSnapshotV1 } from '../presentation/session-artifacts';
import { formatCanvasStateSummary, TurnArtifactInteractionContext, type ApplySnapshot,
  type TurnArtifactCallbacks } from '../presentation/TurnArtifact';
import { PurposeCapsule } from '../purpose-capsule';
import { RecoveryGuide } from '../recovery';
import { isRecord, isUlid } from '../shared/safe-values';
import { SpeechDictationButton } from '../shared/SpeechControls';
import type { IntakePurpose } from '../intake-purpose';
import {
  Banner, Button, CalmEmptyCard, Chip, ConnectedGroup, Disclosure, extractSingleCurrentObject, formatStudyObjectCompanionContext,
  IconButton, isImeComposing, JumpToLatestButton, SegmentedItem, SegmentedList, showUndoToast, StudyObjectChips,
  studyObjectKey, StudyObjectPickerTrigger, SurfaceCard, useAutoScrollFeed, useLiveResource, type StudyObjectItem,
} from '../ui';
import { DialogHost, EmbeddedDialogContext } from '../ui/DialogHost';
import { submitIntake } from '../ui/UnifiedCaptureSheet';
import { materialPath, type ChatLink, type Material, type Resource } from '../workspace';
import type { CompanionCitationPayload, ReferenceRequest } from './AppShell';
import { EMPTY_MOUNTS, mountsByTurn, PendingThreadTurn, ThreadTurn } from './CompanionThreadParts';
import {
  clearPendingCompanionBacktrace, clearPendingScratchAsk, consumePendingCompanionBacktrace, consumePendingScratchAsk,
  OPEN_DESK_LENS_EVENT, type BacktraceLensPayload, type DeskLensSlot, type OpenDeskLensDetail,
  type ScratchAskPayload, type SpoilerShieldState, type TextbookAsk,
} from './desk-lens-events';
import { SourceInquiry } from './SourceInquiry';
import { ReferenceWorkslot } from './ReferenceWorkslot';
const EXCERPT_LIMIT = 3000, SPLIT_SEPS = ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ', '；', '; ', ' '];
const RECORD_ROUTE = /^\/materials\/records\/([0-9A-HJKMNP-TV-Z]{26})/, PAPER_ROUTE = /^\/papers\/([0-9A-HJKMNP-TV-Z]{26})/;
const SAVED_ROUTE = /^\/materials\/saved\/([0-9A-HJKMNP-TV-Z]{26})/;
const AUTO_SPOILER_ROUTE = /^\/(?:papers\/[0-9A-HJKMNP-TV-Z]{26}|classroom\/(?:session|[0-9A-HJKMNP-TV-Z]{26}))(?:[/?#]|$)/;
const LENS_TABS: readonly { id: DeskLensSlot; label: string }[] = [{ id: 'companion', label: '同伴' },
  { id: 'reference', label: '参考材料' }, { id: 'backtrace', label: '双轨溯源' }];
export const DEFAULT_SPOILER_LABEL = '同伴侧栏只给提示，不直接透答案';
export type DrawerFocus = {
  label: string; currentObject?: CurrentObject;
  textbookAsk?: TextbookAsk | undefined;
  sourceAsk?: BacktraceLensPayload['sourceAsk'];
  teaching?: Pick<BacktraceLensPayload, 'teachingAnchor' | 'prompt'>;
};
type FocusableRecord = { id: string; rev: number; title: string; kind?: string; category?: string; teaching?: boolean };
type BridgeMap = Record<string, Readonly<Record<string, unknown>>>;
type SmBtnProps = {
  v?: 'text' | 'tonal' | 'filled' | 'danger'; type?: 'button' | 'submit'; disabled?: boolean; title?: string;
  trailingIcon?: ReactNode; 'aria-pressed'?: boolean; onClick?: () => void; children: ReactNode;
};
const SmBtn = ({ v = 'text', ...p }: SmBtnProps) => <Button variant={v} size="sm" {...p} />;
const isCompanionCase = (id: string) => id === 'companion' || id === 'riding';
const appendCanvasSummary = (text: string, states: BridgeMap, maxLen?: number): string | undefined => {
  const summary = formatCanvasStateSummary(states);
  const combined = summary && !text.includes('当前交互画布状态：') ? `${text}\n${summary}` : undefined;
  return combined && (maxLen === undefined || combined.length <= maxLen) ? combined : undefined;
};
function splitChunk(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length; ) {
    const rem = text.length - i;
    const win = rem <= EXCERPT_LIMIT ? '' : text.slice(i, i + EXCERPT_LIMIT);
    const sepCut = win ? SPLIT_SEPS.reduce((b, s) => { const k = win.lastIndexOf(s);
      return k >= EXCERPT_LIMIT * 0.55 ? Math.max(b, k + s.length) : b; }, 0) : 0;
    const cut = rem <= EXCERPT_LIMIT ? rem : (sepCut ||
      ((text.codePointAt(i + EXCERPT_LIMIT - 1) ?? 0) > 0xffff ? EXCERPT_LIMIT - 1 : EXCERPT_LIMIT));
    const piece = text.slice(i, i + cut).trim();
    if (piece) out.push(piece);
    i += cut;
  }
  return out;
}
export function materialSections(raw: string): { text: string; label: string }[] {
  const text = raw.trim();
  if (!text) return [];
  if (text.length <= EXCERPT_LIMIT) return [{ text, label: '整份材料' }];
  const pieces = text.split(/\n\s*\n|(?=\n\s*#{1,6}\s+)/).map(p => p.trim()).filter(Boolean).flatMap(p =>
    (p.length <= EXCERPT_LIMIT ? [p] : splitChunk(p)));
  const merged = pieces.reduce<string[]>((acc, p) => {
    const last = acc.at(-1);
    if (last && last.length + 2 + p.length <= 1800) acc[acc.length - 1] = `${last}\n\n${p}`;
    else acc.push(p);
    return acc;
  }, []);
  return merged.map((body, i) => {
    const clean = (body.split('\n').find(l => l.trim())?.trim() ?? '').replace(/^#{1,6}\s+/,
      '').replace(/[*_`>#]/g, '').replace(/\s+/g, ' ').trim();
    const prefix = i === 0 ? '开头' : `第 ${i + 1} 段`;
    return { text: body, label: clean ? `${prefix} · ${clean.slice(0, 28)}${clean.length > 28 ? '…' : ''}` : prefix };
  });
}
export function providerDisplayName(settings: Settings | undefined, route: Route | undefined): string | null {
  const label = settings?.providers.find(p => p.id === route?.providerId)?.label.trim();
  if (label) return label;
  if (!route) return null;
  try {
    const host = new URL(route.baseUrl).hostname.toLowerCase();
    return ['localhost', '127.0.0.1', '[::1]', '::1'].includes(host) ? '本机模型' : host.replace(/^www\./, '').split('.')[0] || null;
  } catch { return null; }
}
export const isTurnOnlySession = (input: { source?: unknown; attachment?: unknown; session?: unknown; turn?: unknown }): boolean =>
  [input.source, input.attachment, input.session, input.turn].some(v => {
    const o = v as { turnOnly?: boolean; privacyProfile?: string; purposePreset?: string; selection?: { once?: boolean } } | undefined;
    return Boolean(o?.turnOnly || o?.privacyProfile === 'turn_only' || o?.purposePreset === 'turn_only' || o?.selection?.once);
  });
type SteerCheck = {
  mode: string; pending: boolean; sessionId?: string | null | undefined; sessionStatus?: string | undefined;
  currentTurnId?: string | null | undefined; unavailable: boolean; cancelling: boolean; hasRetry: boolean;
};
export const canSteerCompanionTurn = (i: SteerCheck): boolean =>
  i.mode === 'companion' && i.pending && i.sessionStatus === 'pending' &&
    Boolean(i.sessionId && i.currentTurnId) && !i.unavailable && !i.cancelling && !i.hasRetry;
export const resolveSpoilerShield = (route: string, explicit?: SpoilerShieldState): SpoilerShieldState =>
  explicit ?? (AUTO_SPOILER_ROUTE.test(route) ? { active: true, label: DEFAULT_SPOILER_LABEL } : { active: false });
export const SpoilerShieldBanner = ({ shield }: { shield?: SpoilerShieldState | undefined }) => (!shield?.active ? null : (
  <div className="desk-lens-spoiler-bar" role="status" data-spoiler-shield="true"><Icon name="lock" />
    <span>{shield.label || DEFAULT_SPOILER_LABEL}</span>{shield.reason && <small>{shield.reason}</small>}</div>
));
const sameRoute = (a: Route | undefined, b: Route | undefined) => a === b ||
  Boolean(a && b && a.providerId === b.providerId && a.model === b.model &&
  a.baseUrl === b.baseUrl && a.accountRevision === b.accountRevision);
const isValidCurrentObject = (v: unknown): v is CurrentObject => isRecord(v) && Object.keys(v).length === 3
  && (v.kind === 'attempt' || v.kind === 'page') && isUlid(v.id) && typeof v.rev === 'number' && Number.isSafeInteger(v.rev) && v.rev > 0;
const focusFromRecord = (r: FocusableRecord): DrawerFocus => {
  const kind = r.category === 'attempt' || r.kind === 'attempt' ? 'attempt' : teachingPage(r) ? 'page' : null;
  return kind && Number.isSafeInteger(r.rev) && r.rev > 0 ? { label: r.title,
    currentObject: { kind, id: r.id, rev: r.rev } } : { label: r.title };
};
async function copySource(raw: string, message: string) {
  const text = companionMarkdown(raw);
  let ok = await navigator.clipboard?.writeText(text).then(() => true, () => false);
  if (!ok && typeof document !== 'undefined') {
    const el = Object.assign(document.createElement('textarea'), { value: text, readOnly: true, style: 'position:fixed;opacity:0' });
    document.body.append(el);
    el.select();
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    el.remove();
  }
  showUndoToast(ok ? { phase: 'success', message, durationMs: 3000 } : { phase: 'error', message: '无法写入剪贴板，请手动选中复制。', durationMs: 3500 });
}
async function saveScratchAsPaperDraft(scratch: ScratchAskPayload): Promise<void> {
  const { paperId, questionId } = scratch.context;
  if (!paperId) return;
  const blob = scratch.mimeType === 'image/png'
    ? new Blob([Uint8Array.from(atob(scratch.imageDataUrl.split(',')[1] ?? ''), c => c.charCodeAt(0))], { type: 'image/png' })
    : await new Promise<Blob>((resolve, reject) => {
        const img = new Image();
        img.onerror = () => reject(new Error('草稿渲染失败'));
        img.onload = () => {
          const c = Object.assign(document.createElement('canvas'), { width: Math.max(48, img.naturalWidth || scratch.bounds.width),
            height: Math.max(48, img.naturalHeight || scratch.bounds.height) });
          c.getContext('2d')?.drawImage(img, 0, 0, c.width, c.height);
          c.toBlob(png => { Object.assign(c, { width: 0, height: 0 }); png ? resolve(png) : reject(new Error('草稿转换失败')); }, 'image/png');
        };
        img.src = scratch.imageDataUrl;
      });
  const form = new FormData();
  for (const [k, v] of [['file', blob, 'scratch-draft.png'], ...(questionId ? [['itemId', questionId]] : []),
    ['scope', 'inherit'], ['requestId', requestId()]] as const) {
    if (v instanceof Blob) form.append(k, v, 'scratch-draft.png');
    else form.append(k, v);
  }
  if (!(await apiFetch(`/api/papers/${encodeURIComponent(paperId)}/attachments`,
    { method: 'POST', body: form })).ok) throw new Error('暂时无法保存本题草稿，请稍后重试。');
}
const scratchDraftWire = (s: ScratchAskPayload) => ({
  cropMode: s.cropMode, route: s.context.route, title: s.context.title, strokeCount: s.strokeCount,
    bounds: { width: s.bounds.width, height: s.bounds.height },
  ...(s.context.questionId ? { questionId: s.context.questionId } : {}), ...(s.context.paperId ? { paperId: s.context.paperId } : {}),
    ...(s.context.blockId ? { blockId: s.context.blockId } : {}),
});
const EmptySlot = ({ title, description }: { title: string; description: string }) =>
  <div className="companion-sheet-scroll"><CalmEmptyCard compact title={title} description={description} /></div>;
type PaperHintRef = { readonly paperId?: string | undefined; readonly itemId?: string | undefined };
type PaperHintTarget = { readonly paperId: string; readonly paperRev: number; readonly itemId: string };
const pendingScratchHintTargets = new Map<string, PaperHintTarget>();
function readPaperHintTarget(preferred?: PaperHintRef | null): PaperHintTarget | null {
  const paperId = PAPER_ROUTE.exec(location.pathname)?.[1];
  if (!paperId) return null;
  const question = document.querySelector<HTMLElement>('[data-wbv2-question-id]');
  const paperRev = Number(question?.dataset.wbv2PaperRev);
  if (question?.dataset.wbv2PaperId !== paperId || !Number.isSafeInteger(paperRev) || paperRev < 1) return null;
  if (preferred) {
    if (preferred.paperId && preferred.paperId !== paperId) return null;
    if (preferred.itemId) return { paperId, paperRev, itemId: preferred.itemId };
  }
  const itemId = question?.dataset.wbv2QuestionId;
  return itemId ? { paperId, paperRev, itemId } : null;
}

const CoreTurnItem = memo(function CoreTurnItem(p: {
  closure?: ReactNode;
  variant: 'page' | 'drawer'; turn: Turn; sessionId?: string | undefined; materialId?: string | undefined;
  turnOnly?: boolean | undefined; mounts: readonly ArtifactSnapshotV1[]; applySnapshot: ApplySnapshot;
  reload: () => void; discuss?: ((q: string, a: string) => void) | undefined; onNavigate?: ((href: string) => void) | undefined;
  onHint?: ((text: string) => void) | undefined;
  onSkip?: ((text: string) => void) | undefined;
}) {
  const { hintRung, message, action } = p.turn;
  const paused = useContext(CarePauseContext).active;
  const label = hintRung === 1 ? '再多给半步' : '展开讲透';
  const footer = !isCarePauseTurn(p.turn) && message?.trim() && (
    <div className="companion-footnote-line">
      {p.turn.epistemicProbe && p.onSkip && action === 'companion_reply' && <SkipProbe onSkip={p.onSkip} />}
      {!p.turn.epistemicProbe && p.onHint && action === 'companion_reply' && (hintRung === 1 || hintRung === 2) && (
        <button type="button" className="companion-half-step" onClick={() => p.onHint?.(label)}>{label}</button>
      )}
      {!p.turnOnly && !isTurnOnlySession({ turn: p.turn }) && action === 'companion_reply' && (
        <SaveCuriosity text={companionMarkdown(p.turn.answer?.trim() || message)} />
      )}
      {!p.turn.epistemicProbe && p.variant === 'page' && (
        <SmBtn type="button" onClick={() => void copySource(message, '已复制 Markdown')}>复制 Markdown</SmBtn>
      )}
    </div>
  );
  return (
    <ReadAloudPurposeContext.Provider value={p.turnOnly || isTurnOnlySession({ turn: p.turn }) ? 'turn_only' : undefined}>
      <ReadReply.Provider value={p.variant === 'page'}>
        <ThreadTurn variant={p.variant} turn={p.turn} sessionId={p.sessionId} materialId={p.materialId} mounts={p.mounts}
          applySnapshot={p.applySnapshot} reload={p.reload} discuss={p.discuss} onNavigate={p.onNavigate}
          footer={<>
            {p.closure}{footer}
            {action === 'companion_reply' && !p.turnOnly && !isCarePauseTurn(p.turn) && !isTurnOnlySession({ turn: p.turn }) &&
              p.sessionId && p.turn.turnId && p.turn.standingDirectiveDraft && (
                <StandingDirectiveCard key={p.turn.standingDirectiveDraft.draftId} draft={p.turn.standingDirectiveDraft}
                  sessionId={p.sessionId} turnId={p.turn.turnId} />
              )}
          </>} />
        {!paused && p.variant === 'page' && !p.closure && p.turn.answer?.startsWith(teachCompanionMarker) && !isCarePauseTurn(p.turn) && (
          <li className="turn"><a href="/today?duration=3min">去「今天」选独立练习</a>，找一道需要用到刚才方法的新题，独立作答。</li>
        )}
      </ReadReply.Provider>
    </ReadAloudPurposeContext.Provider>
  );
});
export interface CompanionCorePaneProps {
  startWithReading?: boolean;
  mode: 'page' | 'lens'; active?: boolean | undefined; caseId?: string | undefined; initial?: Session | undefined;
  settings: Settings | undefined; source?: Material | undefined; prepare?: boolean | undefined; entry?: CurrentObject | undefined;
  curiosity?: boolean | undefined;
  motif?: BacktraceLensPayload['motif'];
  quote?: string | undefined; quoteHintItem?: PaperHintRef | undefined; attachment?: StudyAttachment | undefined;
  onClearQuote?: ((sent?: boolean) => void) | undefined;
  scratchAsk?: ScratchAskPayload | null | undefined; onClearScratch?: (() => void) | undefined;
  onSessionReady?: ((session: Session) => void) | undefined; activeFocus?: DrawerFocus | undefined;
  onOpenSettings?: (() => void) | undefined; onNavigate?: ((href: string) => void) | undefined;
  onSessionCreated?: ((sessionId: string) => void) | undefined; onReloadChats?: (() => void) | undefined;
}
export function CompanionCorePane({
  mode, startWithReading = false, active = true, caseId = 'companion', initial, settings: allSettings, source, prepare = false, entry,
  curiosity, motif, quote = '', quoteHintItem, attachment, onClearQuote, scratchAsk,
  onClearScratch, onSessionReady, activeFocus, onOpenSettings,
  onNavigate, onSessionCreated, onReloadChats,
}: CompanionCorePaneProps) {
  const isPage = mode === 'page', variant = isPage ? 'page' : 'drawer';
  const chat = useConversation(caseId, active, initial, false);
  const { session, sessionId, busy, streamingReply, interruptedReply, progressLabel, reconnecting } = chat;
  const preparing = initial ? initial.attachment?.mode === 'prepare' : prepare;
  const task = preparing ? 'preparation' : 'companion';
  const [routeState, setRouteState] = useState<{ route?: Route | undefined; reviewing: boolean;
    loading: boolean; error: string }>(() => ({
      route: allSettings && chatRoute(allSettings, task), reviewing: false, loading: false, error: '',
    }));
  const patchRoute = (p: Partial<typeof routeState>) => setRouteState(prev => ({ ...prev, ...p }));
  useEffect(() => { if (allSettings) setRouteState(prev => (prev.route ? prev : { ...prev, route: chatRoute(allSettings, task) })); },
    [allSettings, task]);
  async function reviewNewRoute() {
    patchRoute({ loading: true, error: '' });
    try {
      const next = chatRoute(await api<Settings>('/settings'), task);
      if (!next || ((source || chat.accountConflict) && !next.accountRevision)) throw new Error();
      setRouteState({ route: next, reviewing: true, loading: false, error: '' });
    } catch { patchRoute({ loading: false, error: '暂时读不到当前模型配置，请打开学习设置确认后再试。' }); }
  }
  const shared = session?.attachment ?? initial?.attachment;
  const isTurnOnly = isTurnOnlySession({ source, attachment: attachment ?? shared, session: session ?? initial });
  const [turnPurpose, setTurnPurpose] = useState<IntakePurpose>(startWithReading ? 'learning' : 'save_only');
  const turnScoped = Boolean(curiosity) || isTurnOnly || turnPurpose === 'turn_only';
  const [binding, setBinding] = useState(false);
  const [bindingError, setBindingError] = useState('');
  const bindingRequest = useRef<{ text: string; id: string; controller: AbortController } | null>(null);
  useEffect(() => () => bindingRequest.current?.controller.abort(), []);
  const permitted = useMemo(() => (turnScoped ? [] : (allSettings?.mcpServers ?? [])
    .filter(s => s.enabled && s.allowedTools.length)
    .map(({ id, url, allowedTools }) => ({ id, url, allowedTools }))), [allSettings?.mcpServers, turnScoped]);
  const [steer, setSteer] = useState<{ draft: string; sending: boolean; error: string;
    list: { id: string; text: string }[] }>({ draft: '', sending: false, error: '', list: [] });
  const [scratchUi, setScratchUi] = useState({ sending: false, saving: false, savedId: '', error: '' });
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
    if (curiosity) return '';
    const saved = remembered(draftKey);
    if (saved !== null) return saved;
    if (!isPage) return '';
    const query = typeof location !== 'undefined' ? new URLSearchParams(location.search) : null;
    if (prepare && query?.get('probe') === '1') return '请根据这段材料出几道摸底题，等我答完再讲解。';
    return prepare ? '请结合这段材料准备一份短讲义和可以自测的练习题。'
      : query?.has('review')
        ? '根据我这些实际错答，我在哪一步可能有困难？请引用其中一题，给我一道能验证你判断的追问。' : '';
  });
  const sections = useMemo(() => materialSections(source?.text ?? ''), [source?.text]);
  const [excerptIndex, setExcerptIndex] = useState(0);
  const activeExcerptIndex = Math.min(excerptIndex, Math.max(0, sections.length - 1));
  const excerpt = sections[activeExcerptIndex], excerptValid = !source || Boolean(excerpt?.text);
  const scrollRef = useRef<HTMLDivElement>(null), textarea = useRef<HTMLTextAreaElement>(null);
  const lastId = useRef<string | undefined>(initial?.id), appliedScratchRef = useRef('');
  const hintTargetRef = useRef<{ priorTurnId: string | null; target: PaperHintTarget } | null>(null);
  const recordedHintsRef = useRef<Set<string>>(new Set());
  const pending = busy || binding || scratchUi.sending || session?.status === 'pending';
  const { showJumpToLatest, scrollToBottom, pinToBottom } = useAutoScrollFeed(isPage
    ? { threshold: 48, deps: [streamingReply, session?.turns.length] }
    : { containerRef: scrollRef, active, threshold: 48, deps: [session?.turns.length, streamingReply, pending] });
  useEffect(() => {
    if (!sessionId || sessionId === lastId.current) return;
    lastId.current = sessionId;
    remember(openingKey, null);
    onSessionCreated?.(sessionId);
    onReloadChats?.();
  }, [sessionId, openingKey, onSessionCreated, onReloadChats]);
  useEffect(() => {
    if (!isPage || !sessionId || session?.status !== 'ready' || (session.turns.length ?? 0) !== 1) return;
    const timer = window.setTimeout(() => onReloadChats?.(), 2600);
    return () => window.clearTimeout(timer);
  }, [isPage, sessionId, session?.status, session?.turns.length, onReloadChats]);
  useEffect(() => setExcerptIndex(0), [source?.id]);
  const sessionFailed = session?.status === 'failed' || session?.status === 'unknown';
  const fatalLock = Boolean(chat.invalidated), unavailable = sessionFailed || fatalLock;
  const rawDraft = sessionId ? chat.draft : opening;
  const teaching = caseId === 'companion' && !prepare && !attachment && rawDraft.startsWith(teachCompanionMarker);
  const value = teaching ? rawDraft.slice(teachCompanionMarker.length) : rawDraft;
  const maxLength = 4000 - (teaching ? teachCompanionMarker.length : 0);
  const allowBg = (caseId === 'companion' && !turnScoped && !teaching && !motif) || undefined;
  const canBindQuestion = caseId === 'companion' && !prepare && !attachment && !source && !scratchAsk && !teaching;
  const edit = useCallback((text: string) => {
    if (sessionId) chat.editDraft(text);
    else { setOpening(text); if (!curiosity) remember(draftKey, text || null); }
  }, [sessionId, chat.editDraft, draftKey, curiosity]);
  const editText = useCallback((text: string) => edit((teaching ? teachCompanionMarker : '') + text.slice(0, maxLength)),
    [edit, teaching, maxLength]);
  useEffect(() => {
    if (!scratchAsk || appliedScratchRef.current === scratchAsk.id) return;
    appliedScratchRef.current = scratchAsk.id;
    setScratchUi({ sending: false, saving: false, savedId: '', error: '' });
    editText(scratchAsk.userBubble);
    textarea.current?.focus();
  }, [scratchAsk, editText]);

  const bodyWithItems = pickedItems.length > 0 ? formatStudyObjectCompanionContext(pickedItems, value) : value;
  const composedPayload = (teaching ? teachCompanionMarker : '') + [quote, bodyWithItems].filter(Boolean).join('\n\n');
  const privateText = curiosity ? [quote, value].filter(Boolean).join('\n\n') : value;
  const messageTooLong = (turnScoped ? privateText : composedPayload).length > 4000;
  const canSendContent = attachment || turnScoped
    ? Boolean((sessionId ? value : privateText).trim()) : Boolean(value.trim() || pickedItems.length > 0 || quote || scratchAsk);
  const { route, reviewing: reviewingRoute, loading: loadingRoute, error: routeError } = routeState;
  const routeUnavailable = !route || (Boolean(source || shared) && !route.accountRevision);
  const routeChanged = useMemo(() => Boolean(allSettings && !sameRoute(route, chatRoute(allSettings, task))), [allSettings, route, task]);
  const sendBlocked = routeUnavailable || loadingRoute || (chat.accountConflict && !reviewingRoute);
  const mountsByTurnId = useMemo(() => mountsByTurn(session?.mounts), [session?.mounts]);
  const bridgeStatesRef = useRef<BridgeMap>({});
  const turnArtifactCallbacks = useMemo<TurnArtifactCallbacks>(() => ({
    onPivotAction(prompt) {
      const text = prompt.trim();
      if (!text || pending || fatalLock || Boolean(chat.retryOperation)) return;
      editText(appendCanvasSummary(text, bridgeStatesRef.current) ?? text);
      textarea.current?.focus();
    },
    onBridgeStateChange(mountId, patch) { bridgeStatesRef.current[mountId] = { ...(bridgeStatesRef.current[mountId] ?? {}), ...patch }; },
  }), [pending, fatalLock, chat.retryOperation, editText]);
  useEffect(() => { if (session?.status !== 'pending') setSteer(prev => (prev.list.length || prev.error
    ? { ...prev, list: [], error: '' } : prev)); }, [session?.status, session?.currentTurnId]);
  const canSteer = !curiosity && !binding && canSteerCompanionTurn({
    mode: caseId, pending, sessionId, sessionStatus: session?.status, currentTurnId: session?.currentTurnId,
    unavailable, cancelling: chat.cancelling, hasRetry: Boolean(chat.retryOperation),
  });
  const postTurn = (path: string, body: Record<string, unknown>, reqId = requestId()) =>
    api<Session>(path, {
      method: 'POST', body: { requestId: reqId, route, mcpGrants: permitted, allowBackgroundUnderstanding: allowBg, ...body },
    });
  async function submitSteer() {
    const text = steer.draft.trim();
    if (!canSteer || steer.sending || !text || text.length > 4000 || !sessionId || !session?.currentTurnId) return;
    setSteer(prev => ({ ...prev, sending: true, error: '' }));
    const reqId = requestId();
    try {
      const response = await postTurn(`${sessionPath(sessionId)}/answers`, { parentId: session.currentTurnId, answer: text }, reqId);
      if (response.currentTurnId !== session.currentTurnId) {
        setSteer({ draft: '', sending: false, error: '', list: [] });
        chat.reload();
        return;
      }
      setSteer(prev => ({ ...prev, draft: '', sending: false, list: [...prev.list, { id: reqId, text }] }));
      pinToBottom();
    } catch (error) { setSteer(prev => ({ ...prev, sending: false, error: formatLearnerError(error, '中途插话暂时未送达，内容已保留，可重试。') })); }
  }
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
        if (paperTarget) pendingScratchHintTargets.set(created.id, paperTarget);
        onSessionReady?.(created);
        onReloadChats?.();
      }
      onClearScratch?.();
      return true;
    } catch (error) { setScratchUi(prev => ({ ...prev, error: formatLearnerError(error, '暂时未能送出草稿提问，草稿已保留，可重试。') })); return false; }
    finally { setScratchUi(prev => ({ ...prev, sending: false })); }
  }
  // 服务端只从受限材料绑定首轮用途。普通 /answers 即使关闭工具也不会获得仅本轮隔离。
  async function startPrivateTurn(text: string) {
    if (!canBindQuestion || !route?.accountRevision) {
      setBindingError('请在已确认模型账号的空白对话中使用「只聊这一轮」。');
      return false;
    }
    setBinding(true);
    setBindingError('');
    try {
      if (bindingRequest.current?.text !== text) {
        bindingRequest.current = { text, id: submissionId(), controller: new AbortController() };
      }
      const { id, controller } = bindingRequest.current;
      const saved = await submitIntake({
        id, purposePreset: 'turn_only', extraction: 'local', title: '仅本轮提问', question: true,
        text, files: [], signal: controller.signal,
      });
      if (controller.signal.aborted) return false;
      if (saved.purposePreset !== 'turn_only' || !saved.fullText) throw new Error('未确认仅本轮材料，问题没有发送。');
      const bound: StudyAttachment = { id: saved.id, title: saved.title, text: saved.fullText, mode: 'ask' };
      const sent = await chat.start(text, bound, [], route);
      if (sent) bindingRequest.current = null;
      return sent;
    } catch (error) {
      setBindingError(formatLearnerError(error, '仅本轮材料尚未确认，问题没有发送。'));
      return false;
    } finally {
      setBinding(false);
    }
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (canSteer) return void submitSteer();
    if (proposal || pending || sendBlocked || fatalLock || !canSendContent || messageTooLong ||
        chat.retryOperation || chat.outdatedDraft || chat.refreshingConflict) return;
    pinToBottom();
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
    const effectiveRecord = turnScoped ? undefined :
      (activeFocus?.currentObject ?? selectedRecord ?? extractSingleCurrentObject(pickedItems));
    const signals = !turnScoped && caseId === 'companion' ? pacing.metadata() : undefined;
    const learnerAsk = textbookAsk && (textbookAsk.kind === 'text_ask' || (quote && textbookAsk.kind === 'voice_ask')) &&
      !teaching && value.trim()
      ? { ...textbookAsk, purpose: 'learning' as const, question: value.trim() } : undefined;
    const isScratchSubmit = Boolean(scratchAsk && !attachment && !source);
    const preferredHint = isScratchSubmit && scratchAsk
      ? { paperId: scratchAsk.context.paperId, itemId: scratchAsk.context.questionId }
      : quote && quoteHintItem ? quoteHintItem : undefined;
    const paperTarget = !turnScoped ? readPaperHintTarget(preferredHint) : null;
    hintTargetRef.current = paperTarget ? { priorTurnId: session?.currentTurnId ?? null, target: paperTarget } : null;
    let ok = false;
    if (turnScoped && (sessionId || !isTurnOnly)) ok = await startPrivateTurn(privateText.trim());
    else if (isScratchSubmit && scratchAsk) ok = await submitScratchTurn(scratchAsk, effectiveRecord, paperTarget);
    else if (attachment && !sessionId) ok = await chat.start(value.trim(), attachment, undefined, route, undefined, undefined, signals);
    else if (sessionId) {
      const hasExtra = pickedItems.length > 0 || Boolean(quote);
      const override = appendCanvasSummary(hasExtra ? composedPayload : rawDraft,
        bridgeStatesRef.current, 4000) ?? (hasExtra ? composedPayload : undefined);
      ok = await chat.send(permitted, route, effectiveRecord, allowBg, override, signals, learnerAsk);
    } else if (excerptValid) {
      const att: StudyAttachment | undefined = source ? { id: source.id, title: source.title,
        text: excerpt!.text, mode: prepare ? 'prepare' : 'ask' } : undefined;
      ok = await chat.start(turnScoped ? rawDraft : composedPayload, att, permitted, route, effectiveRecord, allowBg, signals, learnerAsk);
    }
    if (ok) {
      pacing.reset();
      bridgeStatesRef.current = {};
      if (!sessionId) { setOpening(''); remember(draftKey, null); }
      if (pickedItems.length > 0) setPickedItems([]);
      if (!curiosity && (quote || attachment)) onClearQuote?.(!turnScoped && !isScratchSubmit);
      if (sessionId && turnScoped) remember(`draft:session:${sessionId}`, null);
      setTurnPurpose('save_only');
    }
    patchRoute({ reviewing: false });
  }
  async function keepScratchAsDraft() {
    if (!scratchAsk?.context.paperId || scratchUi.saving) return;
    setScratchUi(prev => ({ ...prev, saving: true, error: '' }));
    try {
      await saveScratchAsPaperDraft(scratchAsk);
      setScratchUi(prev => ({ ...prev, saving: false, savedId: scratchAsk.id }));
      showUndoToast({ phase: 'success', message: '已留作本题草稿（沿用本题数据用途）', durationMs: 3000 });
    } catch (error) { setScratchUi(prev => ({ ...prev, saving: false, error: formatLearnerError(error, '暂时无法保存本题草稿，请稍后重试。') })); }
  }
  const clearOpeningRecord = () => {
    remember(openingKey, null);
    remember(`free-chat:${caseId}`, opening);
    setOpeningRecord(undefined);
    history.replaceState(null, '', '/companion');
  };
  const turns = session?.turns ?? [];
  useEffect(() => {
    if (!active || isTurnOnly || session?.status !== 'ready') return;
    const last = turns.at(-1);
    if (!last?.turnId) return;
    const fromScratch = session.id ? pendingScratchHintTargets.get(session.id) : undefined;
    const pendingTarget = hintTargetRef.current;
    const target = fromScratch ?? (pendingTarget && pendingTarget.priorTurnId !== last.turnId ? pendingTarget.target : null);
    if (!target) return;
    if (fromScratch && session.id) pendingScratchHintTargets.delete(session.id);
    if (pendingTarget && pendingTarget.priorTurnId !== last.turnId) hintTargetRef.current = null;
    if (last.action !== 'companion_reply' || isCarePauseTurn(last) || !last.message?.trim()) return;
    if (last.hintRung !== 1 && last.hintRung !== 2 && last.hintRung !== 3) return;
    const key = `${last.turnId}:${last.hintRung}`;
    if (recordedHintsRef.current.has(key)) return;
    recordedHintsRef.current.add(key);
    const level = last.hintRung === 1 ? 'hint_l1' : last.hintRung === 2 ? 'hint_l2' : 'solution';
    void recordHintExposure(target.paperId, {
      itemId: target.itemId, paperRev: target.paperRev, level, companionPrompt: true,
    }).catch(() => {});
  }, [active, isTurnOnly, session?.id, session?.status, turns]);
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
  const invitation = turns.findLast(t => t.feynman?.round === 1);
  const closure = canClose && live?.defensePassed && (
    <FeynmanClosureActions key={latest?.turnId} turns={turns} pageId={lastRecord?.kind === 'page' ? lastRecord.id : undefined}
      anchor={teachingSource?.prompt && invitation?.answer?.includes(teachingSource.prompt) ? teachingSource.teachingAnchor : undefined}
      onCheck={prompt => {
        pinToBottom();
        void chat.send(permitted, route, undefined, undefined, prompt);
      }} />
  );
  const pendingMounts = session?.status === 'pending' && session.currentTurnId
    ? (mountsByTurnId.get(session.currentTurnId) ?? EMPTY_MOUNTS) : EMPTY_MOUNTS;
  const toolbarLocked = pending || fatalLock || Boolean(chat.retryOperation);
  const inputLocked = (pending && !canSteer) || fatalLock || Boolean(chat.retryOperation) || (!isPage && !route);
  const activeValue = canSteer ? steer.draft : value;
  const pacing = useLeaveSpaceGate(draftKey, Boolean(activeValue.trim()));
  const activeEdit = (text: string) => {
    pacing.recordEdit(text.length < activeValue.length);
    chat.dismissCorrection();
    if (canSteer) setSteer(prev => ({ ...prev, draft: text.slice(0, 4000) }));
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
  const interruptedAction = <><SmBtn type="button" onClick={() => void copySource(interruptedReply!, '已复制已生成内容')}>复制已生成</SmBtn>
    <SmBtn type="button" onClick={chat.retry}>重试</SmBtn></>;
  const problemAction = chat.retryOperation || chat.problem?.source === 'read'
    ? <SmBtn onClick={chat.retry}>{chat.retryOperation ? '重试原请求' : '重试'}</SmBtn> : undefined;
  const routeHost = attachment && route ? `${URL.canParse(route.baseUrl)
    ? new URL(route.baseUrl).host : route.providerId} / ${route.model}` : '';
  const pickerLabel = pickedItems.length > 0 ? `已选 ${pickedItems.length} 项` : '选学习项';
  const sourcePicker = sections.length > 1 ? (
    <ConnectedGroup ariaLabel="想重点讨论哪一段？" size="sm" className="material-focus-picker" roving
      value={String(activeExcerptIndex)} onChange={value => setExcerptIndex(Number(value))}
      options={sections.map(({ label }, i) => ({ value: String(i), label, disabled: busy || Boolean(chat.retryOperation) }))} />
  ) : <p className="field-help">{excerpt ? '这份材料会一起带给同伴。' : '这份材料暂时没有可读正文，可以先打开原文查看。'}</p>;
  const sourceAsk = activeFocus?.sourceAsk;
  const threadContent = <>
    {sourceAsk && <SourceInquiry source={sourceAsk} busy={pending || fatalLock || Boolean(chat.retryOperation)}
      recipient={route?.accountRevision && !sendBlocked && !routeChanged ? providerDisplayName(allSettings, route) : null}
      onAsk={(prompt, selected) => chat.start(prompt, selected, [], route, undefined, false)} />}
    {isPage && shared && <a className="context-tag" href={materialPath(shared.id)}><Icon name="book" />{shared.title}</a>}
    {isPage && source && !sessionId && (
      <SurfaceCard tone="low" pad="compact" className="source-focus">
        <div className="material-focus-heading">
          <div><h2>{prepare ? '从材料备课' : '带着材料提问'}</h2><a href={materialPath(source.id)}>{source.title}</a></div>
          {excerpt && <Chip tone="sage">{sections.length > 1 ? `第 ${activeExcerptIndex + 1} 段` : '整份材料'}</Chip>}
        </div>
        {sourcePicker}
        {excerpt && <Disclosure className="material-focus-preview" variant="inline" summary="看看将一起发送的摘录"><p>{excerpt.text}</p></Disclosure>}
        <p className="field-help">摘录会发送给{providerDisplayName(allSettings, route) ?? '所选模型'}并保存在这次对话中。</p>
      </SurfaceCard>
    )}
    {!isPage && !route && <CalmEmptyCard compact title="尚未配置可用模型" description="不连模型也能先翻看已有教材、错题与历史对话，配置好模型后即可实时提问。"
      action={onOpenSettings ? <SmBtn v="tonal" onClick={onOpenSettings}>前往学习设置</SmBtn> : undefined}
        offlineAction={onNavigate ? <SmBtn onClick={() => onNavigate('/materials')}>先看材料库</SmBtn> : undefined} />}
    {!sourceAsk && !source && !turns.length && !pending && !unavailable && !interruptedReply && (isPage ? (
      <div className="chat-welcome"><Mark /><h2>{caseId === 'riding' ? '讲义里哪一步想再聊聊？' : '你卡在哪一步？'}</h2>
        <p>{caseId === 'riding' ? '同伴会结合这趟骑行的路程和计时条件回答。' : '写下你的问题，也可以贴出自己的解法。'}</p></div>
    ) : route ? <CalmEmptyCard compact title="随时问同伴" description="直接写下卡住的一步，或点上方「引用」带上当前页面内容。" /> : null)}
    {Boolean(turns.length || pending || interruptedReply) && (
      <TurnArtifactInteractionContext.Provider value={turnArtifactCallbacks}>
        <FeynmanRibbon feynman={live} />
        <ol className={isPage ? 'turns chat-thread' : 'drawer-thread'} data-purpose-mode={isTurnOnly ? 'turn_only' : undefined}>
          {turns.map((turn, i) => (
            <CoreTurnItem closure={i === turns.length - 1 ? closure : undefined}
              key={turn.turnId ?? i} variant={variant} turn={turn} sessionId={session?.id}
              materialId={shared?.id} turnOnly={isTurnOnly || Boolean(curiosity)}
              mounts={turn.turnId ? (mountsByTurnId.get(turn.turnId) ?? EMPTY_MOUNTS) : EMPTY_MOUNTS}
                applySnapshot={chat.applySnapshot} reload={chat.reload} onNavigate={onNavigate}
              onSkip={canRequestHint && i === turns.length - 1 && !quote && !pickedItems.length && !sendBlocked
                ? text => { void chat.send(permitted, route, undefined, false, text); } : undefined}
              onHint={canRequestHint && i === turns.length - 1 ? requestHint : undefined}
              discuss={isPage && !pending && !fatalLock ? (q, a) =>
                { chat.editDraft(`题目：${q}\n我的回答：${a}\n请根据我的回答指出下一步。`); textarea.current?.focus(); } : undefined} />
          ))}
          {pending && <PendingThreadTurn variant={variant} chat={chat}
            pendingMounts={pendingMounts} steers={steer.list} onNavigate={onNavigate}
            progress={reconnecting ? '正在重连…' : progressLabel || (isPage ? '正在连接同伴…' : '同伴正在处理…')} />}
          {!pending && interruptedReply && (
            <li key="interrupted" className={isPage ? 'turn' : 'drawer-turn'}>
              <article className={isPage ? 'companion-turn' : 'companion-drawer-reply'}>
              <Banner tone="amber" onDismiss={chat.clearInterruptedReply} action={interruptedAction}>连接中断，已保留已生成内容</Banner>
              <Message text={companionMarkdown(interruptedReply)} onNavigate={onNavigate} />
            </article></li>
          )}
        </ol>
      </TurnArtifactInteractionContext.Provider>
    )}
    {!pending && !turnScoped && motif && !quote && latest && (
      <MotifNoteConfirmation key={latest.turnId} anchor={motif} turn={latest} />
    )}
    {!pending && session?.pendingAnswer && <div className="learner-message"><span>你</span><p>{session.pendingAnswer}</p></div>}
    <JumpToLatestButton visible={showJumpToLatest} onClick={() => scrollToBottom(true)} />
    <div className={isPage ? 'chat-notices' : 'desk-lens-notices'}>
      {unavailable && <RecoveryGuide status={session?.status === 'unknown' ? 'unknown' : 'failed'}
        detail={session?.error} resendLabel="重新发送" resendDisabled={pending}
        onOpenLink={onNavigate ? href => onNavigate(href) : undefined} onResend={() => {
          if (sessionFailed && session?.pendingAnswer && !sendBlocked && !pending && !chat.retryOperation) {
            pinToBottom();
            if (turnScoped) void startPrivateTurn(session.pendingAnswer);
            else void chat.send(permitted, route, activeFocus?.currentObject ?? selectedRecord, allowBg, session.pendingAnswer);
          } else chat.retry();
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
  const scratchKeepLabel = scratchAsk && scratchUi.savedId === scratchAsk.id ? '已留作本题草稿' : scratchUi.saving ? '保存中…' : '留作本题草稿';
  const settingsBtn = !route ? <Button variant="text" size="sm" {...(onOpenSettings
    ? { onClick: onOpenSettings } : { href: '/me?section=models' })}>打开学习设置</Button> : undefined;
  const confirmHref = shared ? `/companion?material=${encodeURIComponent(shared.id)}${preparing ? '&mode=prepare' : ''}` : '/companion';
  const showRouteReview = isPage && !sessionId && !pending && !chat.retryOperation && !reviewingRoute && route
    && (routeUnavailable || chat.accountConflict || chat.problem?.source === 'write' || routeChanged);
  const composerForm = (
    <form className={isPage ? 'chat-composer' : 'companion-drawer-composer'}
      onSubmit={e => void submit(e)} data-purpose-mode={turnScoped ? 'turn_only' : undefined}>
      {scratchAsk && (
        <div className="pen-scratch-card" data-scratch-preview="true">
          <img src={scratchAsk.imageDataUrl} alt="临时手写草稿快照" className="pen-scratch-thumb" />
          <div className="pen-scratch-meta">
            <span className="pen-scratch-title">{scratchAsk.cropMode === 'lasso' ? '套索局部' : '草稿区域'} · {scratchAsk.context.title}</span>
            <span className="pen-scratch-tags"><Chip tone="neutral">临时草稿 · 不入原件库</Chip>{scratchAsk.context.paperId && (
              <SmBtn type="button" v="tonal" disabled={scratchUi.saving || scratchUi.savedId === scratchAsk.id}
                onClick={() => void keepScratchAsDraft()}>{scratchKeepLabel}</SmBtn>
            )}</span>
          </div>
          {onClearScratch && <div className="pen-scratch-actions"><IconButton label="移除临时草稿"
            size="sm" onClick={onClearScratch}><Icon name="close" /></IconButton></div>}
        </div>
      )}
      {(attachment || (quote && (!turnScoped || curiosity))) && (
        <div className="companion-quote-chip">
          <span>{attachment?.selection?.once ? '仅本轮 · ' : ''}{attachment?.text ?? quote}{routeHost &&
            <small> · 接收方 {routeHost}</small>}</span>
          {onClearQuote && <IconButton label="移除引用" size="sm" onClick={() => onClearQuote()}><Icon name="close" /></IconButton>}
        </div>
      )}
      {isPage && displayedRecord && !turnScoped && (
        <div className="companion-record-bar"><span>{sessionId ? '关联记录：' : '本次关联：'}{recordLabel(displayedRecord)}</span>{sessionId
          ? <label><input type="checkbox" disabled={toolbarLocked} checked={Boolean(selectedRecord)}
            onChange={e => setKeepForTurn(e.target.checked ? choiceKey : undefined)} />下轮继续带上</label>
          : <SmBtn onClick={clearOpeningRecord}>解除关联</SmBtn>}</div>
      )}
      {chat.accountConflict && <Banner tone="amber">模型配置刚刚改过，草稿已保留，确认后用新模型继续。{isPage && sessionId &&
        <> <a href={confirmHref} target="_blank" rel="noreferrer">在新对话中确认</a></>}</Banner>}
      {isPage && routeUnavailable && <Banner tone="info" action={settingsBtn}>{!route
        ? '还没有连接模型，先在学习设置里选一个即可开始对话。' : '模型配置刚刚改过，确认后用新模型继续。'}</Banner>}
      {showRouteReview && <SmBtn disabled={loadingRoute} onClick={() => void reviewNewRoute()}>确认后用新模型继续</SmBtn>}
      {dangerBanners.map((msg, i) => <Banner key={i} tone="danger">{msg}</Banner>)}
      {!turnScoped && turnPurpose === 'save_only' && (
        <div className="field-help">
          草稿只保存在本地，发送后同伴会结合你授权的学习资料来回答。
          {startWithReading && !sessionId && route && (
            <SmBtn type="button" disabled={toolbarLocked} onClick={() => setTurnPurpose('learning')}>
              允许同伴阅读本对话
            </SmBtn>
          )}
        </div>
      )}
      {curiosity && <p className="field-help">这段灵感只随本轮发给所选模型，不进入复习计划。继续聊会另开一轮。</p>}
      {!curiosity && turnScoped && (sessionId || !isTurnOnly) && (
        <p className="field-help">发送会将问题存为仅本人可回看的单轮材料，并另开对话，不带入引用或学习项。</p>
      )}
      {isTurnOnly && <div className="companion-privacy-bar" role="status"><Chip
        tone="amber">🔒 仅本轮隐私模式</Chip><span>本轮不会带入外部工具或写入后台整理。</span></div>}
      <div className="companion-mode-bar" role="toolbar" aria-label="对话模式">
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
      </div>
      {pickedItems.length > 0 && !turnScoped && (
        <StudyObjectChips items={pickedItems} disabled={toolbarLocked}
          onRemove={item => setPickedItems(prev => prev.filter(x => studyObjectKey(x) !== studyObjectKey(item)))} />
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
      <SpeechDictationButton key={draftKey} append={spoken => activeEdit(activeValue + spoken)} disabled={inputLocked} send={sendControl} />
    </form>
  );
  if (isPage) return <section className="personal-chat" aria-label="学习同伴">{threadContent}{composerForm}</section>;
  return <><div ref={scrollRef} className="companion-sheet-scroll">{threadContent}</div>
    <footer className="m3-sheet-footer">{composerForm}</footer></>;
}
export interface CompanionLensSlotProps {
  open: boolean; route: string; pageLabel: string; settings: Settings | undefined; chats: Resource<ChatLink[]>;
  onOpenCompanion: (href: string) => void; onOpenSettings: () => void;
    pendingCitation?: (CompanionCitationPayload & { seq: number }) | undefined;
}
function formatBacktraceCompanionQuote(incoming: BacktraceLensPayload): string {
  if (incoming.curiosity) return `【好奇心旷野 · ${incoming.title}】\n${incoming.prompt}`;
  if (incoming.motif) return `【${incoming.title}】\n${incoming.prompt}`;
  const parts = [
    incoming.mistakeSummary?.trim(),
    incoming.prompt?.trim(),
    incoming.anchorText?.trim() ? `锚点片段：${incoming.anchorText.trim()}` : '',
    incoming.summary?.trim(),
  ].filter(Boolean);
  return `【${incoming.title.trim()}】${parts.length ? `\n${parts.join('\n')}` : ''}`.slice(0, 1200);
}
export function CompanionLensSlot({ open, route, pageLabel, settings, chats, onOpenCompanion,
  onOpenSettings, pendingCitation }: CompanionLensSlotProps) {
  const [cite, setCite] = useState<{
    curiosity?: boolean | undefined;
    motif?: BacktraceLensPayload['motif'];
    quote: string; attachment?: StudyAttachment | undefined; seq: number; hintItem?: PaperHintRef | undefined;
  }>({ quote: '', seq: 0 });
  const [scratchAsk, setScratchAsk] = useState<ScratchAskPayload | null>(() => consumePendingScratchAsk());
  const [contextTitle, setContextTitle] = useState(pageLabel);
  const [activeSession, setActiveSession] = useState<Session | undefined>(undefined);
  const [historyUi, setHistoryUi] = useState({ show: false, loading: false, error: '' });
  const lastCitationSeq = useRef(0), recordedExposureIds = useRef(new Set<string>());
  const [citationFocus, setCitationFocus] = useState<DrawerFocus | null>(null);
  const [dismissedFocusKey, setDismissedFocusKey] = useState('');
  const patchHistory = (p: Partial<typeof historyUi>) => setHistoryUi(prev => ({ ...prev, ...p }));
  const patchCite = (p: Partial<typeof cite>) => setCite(prev => ({ ...prev, ...p }));
  const acceptBacktrace = useCallback((incoming: BacktraceLensPayload) => {
    setDismissedFocusKey('');
    patchHistory({ show: false });
    if (incoming.motif || incoming.curiosity || incoming.sourceAsk) {
      setActiveSession(undefined);
      setScratchAsk(null);
    }
    setCitationFocus({
      label: incoming.conceptTitle?.trim() || incoming.title.trim(),
      textbookAsk: incoming.textbookAsk, sourceAsk: incoming.sourceAsk,
      ...(incoming.teachingAnchor && { teaching: { teachingAnchor: incoming.teachingAnchor, prompt: incoming.prompt } }),
    });
    setCite(previous => ({
      curiosity: incoming.curiosity, attachment: undefined, motif: incoming.motif,
      quote: incoming.sourceAsk ? '' : formatBacktraceCompanionQuote(incoming),
      seq: incoming.sourceAsk || incoming.motif || incoming.curiosity || previous.curiosity ? previous.seq + 1 : previous.seq,
      hintItem: incoming.itemId ? { paperId: incoming.paperId, itemId: incoming.itemId } : undefined,
    }));
  }, []);
  const acceptScratchAsk = useCallback((incoming: ScratchAskPayload) => {
    setDismissedFocusKey('');
    patchHistory({ show: false });
    setCitationFocus({ label: incoming.context.title, textbookAsk: incoming.context.textbookAsk });
    setCite(previous => previous.curiosity ? { quote: '', seq: previous.seq + 1 }
      : previous.motif ? { ...previous, quote: '', motif: undefined } : previous);
    setScratchAsk(incoming);
    if (incoming.context.paperId && incoming.context.questionId && !recordedExposureIds.current.has(incoming.id)) {
      recordedExposureIds.current.add(incoming.id);
      void api(`/papers/${encodeURIComponent(incoming.context.paperId)}/help-exposure`, { method: 'POST',
        body: { itemId: incoming.context.questionId, level: 'hint_l1' } }).catch(() => {});
    }
  }, []);
  useEffect(() => {
    if (scratchAsk) acceptScratchAsk(scratchAsk);
    const pendingBacktrace = consumePendingCompanionBacktrace();
    if (pendingBacktrace) acceptBacktrace(pendingBacktrace);
  }, []);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onOpenLens = (event: Event) => {
      const detail = (event as CustomEvent<OpenDeskLensDetail>).detail;
      if (detail?.slot !== 'companion') return;
      if (detail.scratchAsk) { clearPendingScratchAsk(); acceptScratchAsk(detail.scratchAsk); }
      else if (detail.backtrace) { clearPendingCompanionBacktrace(); acceptBacktrace(detail.backtrace); }
    };
    window.addEventListener(OPEN_DESK_LENS_EVENT, onOpenLens);
    return () => window.removeEventListener(OPEN_DESK_LENS_EVENT, onOpenLens);
  }, [acceptScratchAsk, acceptBacktrace]);
  useEffect(() => { if (open) setContextTitle(document.querySelector<HTMLHeadingElement>(
    '#main-content h1, #main-content h2')?.textContent?.trim() || pageLabel); }, [open, route, pageLabel]);
  useEffect(() => {
    if (!pendingCitation || pendingCitation.seq === lastCitationSeq.current) return;
    lastCitationSeq.current = pendingCitation.seq;
    setDismissedFocusKey('');
    patchHistory({ show: false });
    if (pendingCitation.attachment) {
      setActiveSession(undefined);
      setCitationFocus({ label: pendingCitation.title });
      return setCite({ quote: '', attachment: pendingCitation.attachment, seq: pendingCitation.seq, hintItem: undefined });
    }
    const topic = pendingCitation.topic?.trim(), excerpt = pendingCitation.text.trim() || pendingCitation.title.trim();
    const obj = isValidCurrentObject(pendingCitation.currentObject) ? pendingCitation.currentObject : null;
    const label = pendingCitation.focusLabel?.trim() || pendingCitation.title.trim();
    setCitationFocus(obj || label ? { label: label || '这条学习记录', ...(obj ? { currentObject: obj } : {}) } : null);
    patchCite({
      attachment: undefined, motif: undefined, curiosity: undefined,
      quote: `【引用学习项：${pendingCitation.title.trim()}】${topic ? `\n主题：${topic}` : ''}\n${excerpt.slice(0, 800)}`,
      hintItem: pendingCitation.itemId ? { paperId: pendingCitation.paperId, itemId: pendingCitation.itemId } : undefined,
    });
  }, [pendingCitation]);
  const routePath = route.split(/[?#]/)[0] ?? route, prevRoutePath = useRef(routePath);
  useEffect(() => {
    setDismissedFocusKey('');
    if (prevRoutePath.current === routePath) return;
    prevRoutePath.current = routePath;
    setCitationFocus(prev => prev?.sourceAsk ? null : prev);
    setScratchAsk(null);
    clearPendingScratchAsk();
    clearPendingCompanionBacktrace();
    setCite(prev => prev.curiosity ? { seq: prev.seq + 1, quote: '' } : prev);
  }, [route, routePath]);
  const routeRecordId = RECORD_ROUTE.exec(route)?.[1];
  const recordRes = useLiveResource<FocusableRecord>({ path: routeRecordId
    ? `/workspace/access/records/${encodeURIComponent(routeRecordId)}` : null, enabled: open && Boolean(routeRecordId) });
  const routeFocus = useMemo<DrawerFocus | null>(() => {
    if (routeRecordId) return recordRes.data?.id === routeRecordId &&
      Number.isSafeInteger(recordRes.data.rev) ? focusFromRecord(recordRes.data) : null;
    const label = PAPER_ROUTE.test(route) ? '答题书桌' : SAVED_ROUTE.test(route) ? '这份已保存材料' : null;
    return label ? { label } : null;
  }, [routeRecordId, recordRes.data, route]);
  const activeFocus = citationFocus ?? routeFocus;
  const activeFocusKey = activeFocus?.currentObject
    ? `obj:${activeFocus.currentObject.kind}:${activeFocus.currentObject.id}:${activeFocus.currentObject.rev}`
    : activeFocus ? `label:${routeRecordId ?? route}:${activeFocus.label}` : '';
  const shownFocus = activeFocus && activeFocusKey !== dismissedFocusKey ? activeFocus : null;
  async function openHistory(chatId: string) {
    patchHistory({ loading: true, error: '' });
    try {
      const loaded = await api<Session>(sessionPath(chatId));
      if (!isCompanionCase(loaded.caseId)) return onOpenCompanion(`/classroom?session=${encodeURIComponent(chatId)}`);
      setCite({ seq: cite.seq, quote: cite.motif || cite.curiosity ? '' : cite.quote });
      setCitationFocus(prev => prev?.sourceAsk ? null : prev);
      setActiveSession(loaded);
      setHistoryUi({ show: false, loading: false, error: '' });
    } catch { patchHistory({ loading: false, error: '暂时无法读取这段历史对话。' }); }
  }
  const recentChats = useMemo(() => (chats.data ?? []).filter(i => isCompanionCase(i.caseId)).slice(0, 6), [chats.data]);
  const focusLabelText = shownFocus ? shownFocus.label : contextTitle;
  const fullHref = activeSession ? `/companion?session=${encodeURIComponent(activeSession.id)}` : '/companion';
  const citePage = () => {
    const sel = window.getSelection();
    if (sel?.anchorNode?.parentElement?.closest('[data-ask-scope][data-source-id]')) return;
    const current = readPaperHintTarget();
    patchCite({
      motif: undefined,
      quote: `【引用当前页面：${pageLabel}】\n${(sel?.toString().trim() || contextTitle || pageLabel).slice(0, 800)}`,
      hintItem: current ? { paperId: current.paperId, itemId: current.itemId } : undefined,
    });
    patchHistory({ show: false });
  };
  return (
    <div className="desk-lens-companion-wrap">
      <div className="desk-lens-toolbar">
        <div className="companion-focus-bar">
          <span className={`drawer-focus-dot${shownFocus?.currentObject ? ' drawer-focus-dot--bound' : ''}`} aria-hidden="true" />
          <span className="companion-focus-bar-label" title={focusLabelText}>{shownFocus
            ? `聚焦：${focusLabelText}` : `当前：${focusLabelText}`}</span>
          {shownFocus && <IconButton label="取消聚焦" size="sm"
            onClick={() => setDismissedFocusKey(activeFocusKey)}><Icon name="close" /></IconButton>}
        </div>
        <div className="desk-lens-toolbar-actions">
          {!SAVED_ROUTE.test(route) && !RECORD_ROUTE.test(route) && !cite.attachment && !cite.curiosity && (
            <SmBtn v="tonal" onClick={citePage}>引用</SmBtn>
          )}
          {recentChats.length > 0 &&
            <SmBtn onClick={() => patchHistory({ show: !historyUi.show })}>{historyUi.show ? '返回对话' : '历史'}</SmBtn>}
          {activeSession && !historyUi.show && <SmBtn onClick={() => {
            if (cite.motif || cite.curiosity) {
              setCite({ seq: cite.seq + 1, quote: '' });
              setCitationFocus(null);
            }
            setActiveSession(undefined);
          }}>新对话</SmBtn>}
          <SmBtn onClick={() => onOpenCompanion(fullHref)}>完整页</SmBtn>
        </div>
      </div>
      {historyUi.show ? (
        <div className="companion-sheet-scroll">
          {historyUi.loading && <p className="drawer-hint" role="status">正在读取历史对话…</p>}
          {historyUi.error && <Banner tone="danger">{historyUi.error}</Banner>}
          {chats.error && <Banner tone="amber">暂时无法读取最近对话。</Banner>}
          {recentChats.length > 0 ? <SegmentedList ariaLabel="最近对话">{recentChats.map(item => (
            <SegmentedItem key={item.id}><button type="button" className="companion-history-btn"
              onClick={() => void openHistory(item.id)}><span>{item.title}</span><Icon name="chevron" /></button></SegmentedItem>
          ))}</SegmentedList> : !chats.error ? <CalmEmptyCard compact title="还没有历史对话" description="开始提问后，最近的对话会保存在这里。" /> : null}
        </div>
      ) : (
        <CompanionCorePane key={activeSession?.id ?? `new:${cite.seq}`}
          mode="lens" active={open} initial={activeSession} settings={settings}
          curiosity={cite.curiosity} motif={cite.motif} quote={cite.quote} quoteHintItem={cite.hintItem} attachment={cite.attachment}
          onClearQuote={sent => {
            if (!sent && citationFocus?.textbookAsk) setCitationFocus(null);
            if (cite.curiosity) setCite({ quote: '', seq: cite.seq + 1 });
            else patchCite({ quote: '', attachment: undefined, hintItem: undefined, motif: sent ? cite.motif : undefined });
          }}
          scratchAsk={scratchAsk} onClearScratch={() => { setScratchAsk(null); clearPendingScratchAsk(); }}
          onSessionReady={setActiveSession} onOpenSettings={onOpenSettings} onReloadChats={chats.reload}
            onNavigate={onOpenCompanion} activeFocus={shownFocus ?? undefined} />
      )}
    </div>
  );
}
function BacktraceSlotView(p: {
  payload?: BacktraceLensPayload | undefined; onNavigate: (href: string) => void;
  onAskCompanion: (payload: BacktraceLensPayload) => void; onOpenReference?: ((payload: BacktraceLensPayload) => void) | undefined;
}) {
  const { payload } = p;
  if (!payload) return <EmptySlot title="双轨溯源槽" description="点击任意错题或概念溯源入口，这里会同步呈现作答错因与教材概念脉络，不打断当前书桌进度。" />;
  return (
    <div className="companion-sheet-scroll"><article className="desk-lens-backtrace">
      <header className="desk-lens-backtrace-head">
        <div className="desk-lens-backtrace-chips"><Chip tone="sage">双轨溯源</Chip>{payload.conceptTitle &&
          <Chip tone="neutral">{payload.conceptTitle}</Chip>}</div>
        <h3>{payload.title}</h3>
      </header>
      {(payload.mistakeSummary || payload.anchorText || payload.prompt) && (
        <section className="desk-lens-backtrace-track" aria-label="错题与作答轨"><strong>作答与错因轨</strong>
          {payload.prompt && <p className="desk-lens-backtrace-prompt">{payload.prompt}</p>}{payload.mistakeSummary &&
            <p>{payload.mistakeSummary}</p>}
          {payload.anchorText && <blockquote className="reference-passage">{payload.anchorText}</blockquote>}
        </section>
      )}
      {payload.summary && <section className="desk-lens-backtrace-track"
        aria-label="教材与概念轨"><strong>教材与概念轨</strong><p>{payload.summary}</p></section>}
      <div className="reference-actions">
        <SmBtn v="filled" onClick={() => p.onAskCompanion(payload)}>带着溯源问同伴</SmBtn>
        {payload.conceptId && <SmBtn v="tonal"
          onClick={() => p.onNavigate(`/materials?concept=${encodeURIComponent(payload.conceptId!)}`)}>跳至教材概念 ↗</SmBtn>}
        {payload.conceptId && p.onOpenReference && <SmBtn onClick={() => p.onOpenReference!(payload)}>在参考槽预览</SmBtn>}
        {payload.paperId && <SmBtn onClick={() => p.onNavigate(`/papers/${encodeURIComponent(payload.paperId!)}`)}>打开原卷</SmBtn>}
      </div>
    </article></div>
  );
}
export type UnifiedDeskLensProps = Omit<CompanionLensSlotProps, 'onOpenCompanion'> & {
  slot: DeskLensSlot; onSlotChange: (slot: DeskLensSlot) => void; onClose: () => void; onNavigate: (href: string) => void;
  referenceRequest?: ReferenceRequest | undefined; onNavigateOriginal: (href: string, returnToReading: () => void) => void;
  onReturnNavigate: (href: string) => void; backtrace?: BacktraceLensPayload | undefined;
    onAskFromBacktrace: (payload: BacktraceLensPayload) => void;
  onInspectBacktraceReference?: ((payload: BacktraceLensPayload) => void) | undefined; spoilerShield?: SpoilerShieldState | undefined;
};
export function UnifiedDeskLens(p: UnifiedDeskLensProps) {
  const effectiveShield = resolveSpoilerShield(p.route, p.spoilerShield);
  const refPane = p.referenceRequest ? (
    <EmbeddedDialogContext.Provider value={true}>
      <ReferenceWorkslot open={p.open} request={p.referenceRequest} onClose={p.onClose} onNavigate={p.onNavigate}
        onNavigateOriginal={p.onNavigateOriginal} onReturnNavigate={p.onReturnNavigate} />
    </EmbeddedDialogContext.Provider>
  ) : <EmptySlot title="参考材料槽" description="点击正文引文、教材注脚或先修对读，材料会固定显示在这里，不打断当前学习。" />;
  const panels: Record<DeskLensSlot, ReactNode> = {
    companion: <CompanionLensSlot {...p} onOpenCompanion={p.onNavigate} />,
    reference: refPane,
    backtrace: <BacktraceSlotView payload={p.backtrace} onNavigate={p.onNavigate}
      onAskCompanion={p.onAskFromBacktrace} onOpenReference={p.onInspectBacktraceReference} />,
  };
  const stickySubbar = (
    <div className="desk-lens-subbar">
      <div className="desk-lens-tabs" role="tablist" aria-label="同伴侧栏选项">{LENS_TABS.map(tab => (
        <button key={tab.id} type="button" role="tab" className="desk-lens-tab" aria-selected={p.slot === tab.id}
          data-active={p.slot === tab.id ? 'true' : undefined} onClick={() => p.onSlotChange(tab.id)}>{tab.label}</button>
      ))}</div>
      <SpoilerShieldBanner shield={effectiveShield} />
    </div>
  );
  return (
    <DialogHost open={p.open} variant="side" dockable onClose={p.onClose} showScrim={false} dataSpoilerShield={effectiveShield.active}
      className="desk-lens-sheet companion-sheet" title="同伴侧栏" ariaLabel="同伴侧栏" stickySubbar={stickySubbar}>
      {LENS_TABS.map(tab => <div key={tab.id} className="desk-lens-slot" role="tabpanel"
        aria-label={tab.label} hidden={p.slot !== tab.id}>{panels[tab.id]}</div>)}
    </DialogHost>
  );
}

export function SkipProbe({ onSkip }: { onSkip: (text: string) => void }) {
  const label = '真懂了，先跳过';
  return <button type="button" className="companion-half-step" onClick={() => onSkip(label)}>{label}</button>;
}
