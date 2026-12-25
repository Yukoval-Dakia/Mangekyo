import { MasteryEvidence } from '../memory-overview/MasteryEvidence';
import { ConceptTraces } from '../ui/ProcessTraceAnchorPill';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api, assistPersonalTextbook, formatLearnerError, issueGraphQuickPaper, linkTextbookConcept, requestId, unlinkTextbookConcept,
  type TextbookLinkedConcept,
} from '../api';
import { CuriosityEcho, SaveCuriosity } from '../CuriosityEcho';
import { subscribeDeletionWatermark } from '../deletion-watermark';
import { feynmanCore, QuietFeynmanInvite } from '../feynman-ui.tsx';
import { normalizeKnowledgeGraphResponse } from '../knowledge-graph/normalize';
import { PageDocStateProvider } from '../presentation/page-doc-state.ts';
import { navigateSpa } from '../shared/safe-navigation';
import { isUlid, parseQuickPaperResponse } from '../shared/safe-values';
import { openDeskLens } from '../shell/desk-lens-events';
import { isImeComposing } from '../ui';
import { SelectionAskBar } from '../ui/DeepWorkKit.tsx';
import { DESKTOP_QUERY } from '../ui/DialogHost';
import { Disclosure } from '../ui/Disclosure';
import { showUndoToast } from '../ui/UndoToast.tsx';
import {
  BlockTree, BodyView, Fields, blockNames, buildThoughtPinEdit, extractBlockThoughtPin, newBodies, type TextbookAssistAction,
} from './blocks.tsx';
import { fromHash, link, type Address, type Block, type Edit, type Page } from './contract.ts';
import {
  TextbookZoomProvider, TextbookZoomRail, readingModeCode, type ElasticBlockView, type TextbookZoomLevel,
} from './ElasticTextbookWidgets.tsx';
import { ExamMinefieldPanel } from './ExamMinefieldPanel.tsx';
import { MotifFooter } from './MotifFooter';
import { MasteredBridgeStrip } from './MasteredBridgeStrip.tsx';
import { blockTitle, outline, stripSymMarkup, tocEntryText } from './outline.ts';
import { PageProposals } from './ProposalReview';
import {
  openReadingAid, ReadingTocRail, readingAidTriggerId, useReadingAidBlock, useReadingAidLinks, type TocHeading,
} from './ReadingOrbitRail.tsx';
import { TextbookPulse } from './TextbookPulse';
import { TransitionPrimerStrip } from './TransitionPrimerStrip.tsx';
import {
  TextbookSpeechSession, createCloudSpeechTransport, normalizeTextbookBlockForSpeech,
  textbookSpeechGate, type SpeechQueueItem, type SpeechStatus,
} from './textbook-speech.ts';
import { useEditor } from './useEditor.ts';
import './textbook.css';

const FONT_LABELS = { sm: ['A-', '缩小字号'], md: ['A', '标准字号'], lg: ['A+', '放大字号'] } as const;
type PageRef = { id: string; title: string };
const ASSIST_MSG: Record<TextbookAssistAction, string> = {
  analogy: '已补充直觉例子', interactive_lab: '已插入互动图解',
};
const conceptHref = (conceptId: string) => '/materials?tab=concepts&concept=' + encodeURIComponent(conceptId);

export function CoverConceptStrip({
  page, concepts, editable, pickerAnchor, blockLabel, onOpenPicker, onConceptsChange, onCorrection,
}: {
  page: Page; concepts: readonly TextbookLinkedConcept[]; editable: boolean;
  pickerAnchor: string | null | undefined; blockLabel: (id: string) => string;
  onOpenPicker: (anchor: string | null | undefined) => void;
  onCorrection?: () => void;
  onConceptsChange: (next: readonly TextbookLinkedConcept[]) => void;
}) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [search, setSearch] = useState('');
  const [graphState, setGraphState] = useState<'loading' | readonly { id: string; title: string }[] | null>(null);
  const [candidateLimit, setCandidateLimit] = useState(8);
  const stripRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pickerOpen = pickerAnchor !== undefined;

  useEffect(() => {
    if (!pickerOpen) return;
    setActiveId(null);
    if (pickerAnchor) stripRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    requestAnimationFrame(() => inputRef.current?.focus());
    setCandidateLimit(8);
    const ctrl = new AbortController();
    setGraphState('loading');
    void api<unknown>('/knowledge/graph', { signal: ctrl.signal, cache: 'no-store' })
      .then(raw => {
        if (!ctrl.signal.aborted) setGraphState(normalizeKnowledgeGraphResponse(raw).nodes.map(n => ({ id: n.id, title: n.title })));
      })
      .catch(() => { if (!ctrl.signal.aborted) setGraphState([]); });
    return () => ctrl.abort();
  }, [pickerOpen, pickerAnchor]);

  useEffect(() => {
    if (!activeId && !pickerOpen) return;
    const closeAll = () => { setActiveId(null); onOpenPicker(undefined); };
    const onPointerDown = (e: PointerEvent) => { if (!stripRef.current?.contains(e.target as Node)) closeAll(); };
    const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') closeAll(); };
    document.addEventListener('pointerdown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => { document.removeEventListener('pointerdown', onPointerDown); window.removeEventListener('keydown', onKeyDown); };
  }, [activeId, pickerOpen, onOpenPicker]);

  const uniqueConcepts = useMemo(() => {
    const map = new Map<string, TextbookLinkedConcept>();
    for (const c of concepts) if (!map.get(c.id) || (!c.blockId && map.get(c.id)?.blockId)) map.set(c.id, c);
    return [...map.values()];
  }, [concepts]);

  if (!uniqueConcepts.length && !editable) return null;
  const graphLoading = graphState === 'loading';
  const graphNodes = Array.isArray(graphState) ? graphState : [];
  const query = search.trim();
  const lower = query.toLowerCase();
  const candidates = graphNodes.filter(n =>
    !concepts.some(c => c.id === n.id && (pickerAnchor ? c.blockId === pickerAnchor : true))
    && (!lower || n.title.toLowerCase().includes(lower)),
  );
  const exactMatch = Boolean(query) && [...graphNodes, ...concepts].some(n => n.title.trim().toLowerCase() === lower);

  const runBusy = async (fallback: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    try { await fn(); }
    catch (err) { showUndoToast({ phase: 'error', message: formatLearnerError(err, fallback) }); }
    finally { setBusy(false); }
  };
  const drawPaper = (c: TextbookLinkedConcept) => runBusy('暂时无法抽出巩固题，请稍后重试。', async () => {
    const emptyMsg = '该知识点暂无可直接抽出的题目，可先在知识点页补充';
    const parsed = parseQuickPaperResponse(await issueGraphQuickPaper(c.id, requestId()), emptyMsg);
    setActiveId(null);
    if (parsed.kind === 'paper') return navigateSpa('/papers/' + encodeURIComponent(parsed.paperId));
    showUndoToast({ phase: 'success', message: emptyMsg, durationMs: 4200 });
    navigateSpa(conceptHref(c.id));
  });
  const unlink = (c: TextbookLinkedConcept) => runBusy('暂时无法取消关联，请稍后重试。', async () => {
    const res = await unlinkTextbookConcept(page.id, c.edgeId);
    onConceptsChange(res.linkedConcepts);
    setActiveId(null);
    showUndoToast({ phase: 'success', message: `已取消关联「${c.title}」`, durationMs: 2800 });
  });
  const bind = (target: { conceptId: string } | { title: string }) => runBusy('暂时无法关联知识点，请稍后重试。', async () => {
    const res = await linkTextbookConcept(page.id, {
      requestId: requestId(), ...target, ...(pickerAnchor ? { blockId: pickerAnchor } : {}),
    });
    onConceptsChange(res.linkedConcepts);
    setGraphState(prev => (Array.isArray(prev) && !prev.some(n => n.id === res.id) ? [...prev, { id: res.id, title: res.title }] : prev));
    setSearch('');
    onOpenPicker(undefined);
    showUndoToast({ phase: 'success', message: `已关联知识点「${res.title}」`, durationMs: 2800 });
  });

  return (
    <div ref={stripRef} className="tb-concept-strip" aria-label="关联知识点">
      {uniqueConcepts.map(c => {
        const open = activeId === c.id;
        return (
          <div key={c.id} className="tb-popover">
            <button type="button" className="tb-concept-pill" aria-expanded={open}
              onClick={() => { onOpenPicker(undefined); setActiveId(open ? null : c.id); }}>
              <i className={`tb-concept-dot is-${c.masteryState ?? 'unknown'}`} aria-hidden="true" />
              <span>{c.title}</span>
            </button>
            {open && (
              <div className="tb-menu" role="menu">
                <MasteryEvidence conceptId={c.id} onChange={onCorrection} />
                <ConceptTraces key={c.id} id={c.id} />
                <button type="button" disabled={busy} onClick={() => void drawPaper(c)}>{busy ? '正在抽题…' : '抽巩固题'}</button>
                <a href={conceptHref(c.id)} onClick={() => setActiveId(null)}>进入知识点与错题</a>
                <button type="button" onClick={() => {
                  openDeskLens('backtrace', { title: c.title, conceptId: c.id, conceptTitle: c.title, summary: c.summary || page.title });
                  setActiveId(null);
                }}>侧栏对读 / 问同伴</button>
                {editable && <button type="button" disabled={busy} onClick={() => void unlink(c)}>取消关联</button>}
              </div>
            )}
          </div>
        );
      })}
      {editable && (
        <div className="tb-popover">
          <button type="button" className="tb-concept-pill tb-concept-add" aria-expanded={pickerOpen}
            onClick={() => onOpenPicker(pickerOpen ? undefined : null)}>＋ 关联知识点</button>
          {pickerOpen && (
            <div className="tb-menu tb-concept-picker">
              {pickerAnchor && <div className="tb-menu-label">关联至段落：{blockLabel(pickerAnchor)}</div>}
              <input ref={inputRef} type="search" value={search} aria-label="搜索或新建知识点"
                placeholder="搜索已有知识点，或输入新名称回车新建" onChange={e => setSearch(e.target.value)}
                onKeyDown={e => {
                  if (isImeComposing(e) || e.key !== 'Enter' || !query || busy) return;
                  e.preventDefault();
                  const hit = candidates.find(n => n.title.trim().toLowerCase() === lower);
                  if (hit) void bind({ conceptId: hit.id });
                  else if (!exactMatch) void bind({ title: query });
                }} />
              {graphLoading && <div className="tb-menu-label">正在读取知识图谱…</div>}
              {!graphLoading && candidates.slice(0, candidateLimit).map(n => (
                <button key={n.id} type="button" disabled={busy} onClick={() => void bind({ conceptId: n.id })}>{n.title}</button>
              ))}
              {!graphLoading && candidates.length > candidateLimit && (
                <button type="button" onClick={() => setCandidateLimit(n => n + 8)}>
                  显示更多（已显示 {candidateLimit} / {candidates.length}）
                </button>
              )}
              {query && !exactMatch && (
                <button type="button" className="tb-primary" disabled={busy} onClick={() => void bind({ title: query })}>
                  新建并关联「{query}」
                </button>
              )}
              {!graphLoading && !candidates.length && !query && <div className="tb-menu-label">输入知识点名称即可新建并关联</div>}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function TextbookWorkspace({ pages }: { pages: PageRef[] }) {
  const initialPage = pages[0]?.id ?? '';
  const [address, locate] = useState(() => fromHash(initialPage));
  useEffect(() => {
    const change = () => { if (!location.hash.startsWith('#tb-')) locate(fromHash(initialPage)); };
    window.addEventListener('hashchange', change);
    window.addEventListener('popstate', change);
    return () => { window.removeEventListener('hashchange', change); window.removeEventListener('popstate', change); };
  }, [initialPage]);
  if (!isUlid(address.id) || (address.rev !== undefined && (!Number.isSafeInteger(address.rev) || address.rev < 1))) {
    return <p role="alert">无法打开指定章节或版本。<a href="/textbooks">返回书架</a></p>;
  }
  return (
    <section className="tb-workspace" aria-label="活教材">
      <PageDocStateProvider scopeId={`textbook:${address.id}:${address.rev ?? 'live'}`}>
        <Editor key={`${address.id}:${address.rev ?? ''}`} pages={pages} address={address} />
      </PageDocStateProvider>
    </section>
  );
}

export function WarmStartPractice({ conceptId }: { conceptId: string }) {
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState('');
  async function practice() {
    if (busy) return;
    setBusy(true);
    setHint('');
    const empty = '暂时没有合适的小题，读到这里就好。';
    try {
      const result = parseQuickPaperResponse(await issueGraphQuickPaper(conceptId, { count: 1 }), empty);
      if (result.kind === 'paper') navigateSpa('/papers/' + encodeURIComponent(result.paperId));
      else setHint(empty);
    } catch (error) {
      setHint(formatLearnerError(error, empty));
    } finally { setBusy(false); }
  }
  return (
    <aside>
      <button className="text-button" type="button" disabled={busy} onClick={() => void practice()}>手热了，做 1 道小题试试</button>
      {hint && <p role="status">{hint}</p>}
    </aside>
  );
}

function Editor({ address, pages }: { address: Address; pages: PageRef[] }) {
  const ed = useEditor(address);
  const { page, draft, edit, ready, busy, pinned, conflict, notice, undo } = ed;
  const { id } = address;
  const [manualZoom, setZoomLevel] = useState<TextbookZoomLevel>();
  const validWarmStart = !!address.warmStart && !pinned && page?.rev === address.warmRev &&
    page?.blocks.some(b => b.id === address.block) && page.linkedConcepts?.some(c => c.id === address.warmStart);
  const zoomLevel = manualZoom ?? (validWarmStart ? 0 : page?.elastic?.recommendedZoom ?? 1);
  const autoThinNote = manualZoom === undefined ? page?.elastic?.autoThinSummary : undefined;
  const canAnchor = !pinned && page?.purpose?.some(p => p === 'teaching' || p === 'all');
  const [fontSize, setFontSize] = useState<keyof typeof FONT_LABELS>('md');
  const [narrow, setNarrow] = useState(false);
  const [menu, setMenu] = useState<'chapter' | 'more' | null>(null);
  const [query, setQuery] = useState('');
  const [assistingId, setAssistingId] = useState<string | null>(null);
  const [scrollTarget, setScrollTarget] = useState<string | null>(null);
  const [concepts, setConcepts] = useState<readonly TextbookLinkedConcept[]>([]);
  const [pickerAnchor, setPickerAnchor] = useState<string | null | undefined>(undefined);
  const topbar = useRef<HTMLDivElement>(null);
  const container = useRef<HTMLElement>(null);
  const form = useRef<HTMLElement>(null);
  const [speech, setSpeech] = useState<{ status: SpeechStatus; anchor: SpeechQueueItem | null; hint: string }>({
    status: 'idle', anchor: null, hint: '',
  });
  const speaking = useRef<HTMLElement | null>(null);
  const voice = useMemo(() => new TextbookSpeechSession(createCloudSpeechTransport(), {
    onActive: anchor => setSpeech(prev => ({ ...prev, anchor })),
    onStatus: status => setSpeech(prev => ({ ...prev, status })),
    onError: hint => setSpeech(prev => ({ ...prev, status: 'idle', hint })),
  }), []);

  useEffect(() => {
    if (!menu) return;
    const popover = topbar.current?.querySelector('.tb-popover[data-open]');
    const closeOutside = (event: Event) => {
      if (event.target instanceof Node && !popover?.contains(event.target)) setMenu(null);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.isComposing) return;
      setMenu(null);
      popover?.querySelector('button')?.focus();
    };
    document.addEventListener('pointerdown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [menu]);

  useEffect(() => () => voice.stop(), [voice]);
  useEffect(() => {
    voice.stop();
    setSpeech({ status: 'idle', anchor: null, hint: '' });
  }, [voice, page?.id, page?.rev, page?.accessEpoch]);
  useEffect(() => subscribeDeletionWatermark(() => voice.stop()), [voice]);
  useEffect(() => {
    speaking.current?.classList.remove('is-speaking');
    speaking.current = null;
    const anchor = speech.anchor;
    const root = container.current;
    if (!anchor || !root) return;
    const attach = () => {
      const article = [...root.querySelectorAll<HTMLElement>('article[data-block-id]')]
        .find(node => node.dataset.blockId === anchor.blockId);
      if (!article) return false;
      article.classList.add('is-speaking');
      article.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      speaking.current = article;
      return true;
    };
    if (attach()) return;
    const observer = new MutationObserver(() => {
      if (attach()) observer.disconnect();
    });
    observer.observe(root, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [speech.anchor]);
  useEffect(() => () => speaking.current?.classList.remove('is-speaking'), []);

  useEffect(() => { setConcepts(page?.linkedConcepts ?? []); }, [page?.linkedConcepts]);
  const conceptTitles = useMemo(() => new Map(concepts.map(c => [c.id, c.title])), [concepts]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      const t = e.target as HTMLElement | null;
      if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
      const hit = e.code.startsWith('Digit') ? e.code.slice(5) : e.key;
      if (hit === '0' || hit === '1' || hit === '2' || hit === '3') { e.preventDefault(); setZoomLevel(Number(hit) as TextbookZoomLevel); }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
  useEffect(() => { if (edit) form.current?.querySelector<HTMLElement>('textarea, input, select, button')?.focus(); }, [edit?.blockId]);
  useEffect(() => {
    const targetId = scrollTarget || (ready && (!address.warmStart || validWarmStart) ? address.block : undefined);
    const el = targetId && page ? document.getElementById('tb-' + targetId) : null;
    if (!el) return;
    if (scrollTarget) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); setScrollTarget(null); }
    else if (address.block) el.scrollIntoView({ block: 'center', behavior: 'instant' });
    el.focus({ preventScroll: true });
  }, [ready, address.block, address.warmStart, validWarmStart, id, scrollTarget, page?.rev]);

  const start = (change: Edit, original: Block | null) => { setMenu(null); ed.stage(change, original); };
  const handleAssist = async (block: Block, action: TextbookAssistAction) => {
    if (!page || assistingId || busy) return;
    setAssistingId(block.id);
    try {
      const res = await assistPersonalTextbook(page.id, { requestId: requestId(), blockId: block.id, action });
      setScrollTarget(res.insertedBlockId);
      ed.reread();
      showUndoToast({
        phase: 'success', message: ASSIST_MSG[action], undoToken: res.undo_token, undoLabel: '撤销',
        onUndo: async token => {
          try {
            await api('/textbooks/' + encodeURIComponent(page.id) + '/undo', {
              method: 'POST', body: { undo_token: token ?? res.undo_token },
            });
            ed.reread();
            showUndoToast({ phase: 'success', message: '已撤销刚才的补强', durationMs: 2800 });
          } catch (err) { showUndoToast({ phase: 'error', message: formatLearnerError(err, '暂时无法撤销，请稍后重试。') }); }
        },
      });
    } catch (error) { showUndoToast({ phase: 'error', message: formatLearnerError(error, '暂时无法补强这一节，请稍后重试。') }); }
    finally { setAssistingId(null); }
  };

  const current = page?.blocks.find(b => b.id === edit?.blockId);
  const blockLabel = (key: string) => { const t = page?.blocks.find(b => b.id === key); return t ? blockTitle(t.body).slice(0, 24) : key; };
  const editable = !pinned && ready && !draft;
  const calmShield = Boolean(page?.preExamCalmShield || page?.elastic?.suppressDiffs);
  const invalid = edit && edit.kind !== 'move' && edit.kind !== 'delete_block' &&
    ((edit.body.kind === 'text' && !edit.body.text.trim()) || (edit.body.kind === 'formula' && !edit.body.latex.trim()));

  const { elasticMap, blockMeta, pageExcerpt, readMinutes, interactiveCount, tocItems } = useMemo(() => {
    const map = new Map<string, ElasticBlockView>();
    const meta = new Map<string, { readonly kind: string; readonly summary: string }>();
    const serverById = new Map((page?.elastic?.blocks ?? []).map(b => [b.blockId, b]));
    let chars = 0;
    let labs = 0;
    const excerpts: string[] = [];
    (page?.blocks ?? []).forEach((b, idx) => {
      const rawTitle = stripSymMarkup(blockTitle(b.body)).replace(/\[pin:[^\]]+\]\s*/gu, '').trim();
      chars += rawTitle.length;
      const isHeading = b.body.kind === 'text' && /^#{1,4}\s/.test(b.body.text.trim());
      meta.set(b.id, { kind: isHeading ? 'heading' : b.body.kind, summary: rawTitle.slice(0, 72) || blockNames[b.body.kind] });
      if (b.body.kind === 'interaction' || b.body.kind === 'mkx') labs += 1;
      if (rawTitle && excerpts.length < 4) excerpts.push(rawTitle);
      const pin = extractBlockThoughtPin(b.body);
      map.set(b.id, serverById.get(b.id) ?? {
        blockId: b.id, parentId: b.parentId, outlineIndex: idx, layer: pin ? 'thought_note' : 'skill_scaffold',
        depth: 'expanded', ...(rawTitle ? { collapsedInvariantLine: rawTitle.slice(0, 72) } : {}),
        rethickenedByClock: false, inlineMeta: pin ? { thoughtPin: pin } : {}, tripwireMaskCount: 0,
      });
    });
    const allEntries = page ? outline(page.blocks).entries : [];
    const keyEntries = allEntries.filter(({ block: b }) =>
      b.body.kind === 'interaction' || b.body.kind === 'mkx' ||
      (b.body.kind === 'text' &&
        /^#{1,4}\s|^>\s*\[!(?:example|experiment|theorem|summary|warning|tip|pitfall)\]/i.test(b.body.text.trim())),
    );
    const toc: TocHeading[] = (keyEntries.length >= 2 ? keyEntries : allEntries).slice(0, 24).map(({ block: b, depth }) => {
      const st = page?.pulse?.initial.get(b.id)?.[0]?.state;
      const entry = tocEntryText(b.body);
      return {
        id: 'tb-' + b.id, title: entry.title, ...(entry.isFormula ? { isFormula: true } : {}),
        depth, state: st ?? 'unknown',
      };
    });
    return {
      elasticMap: map, blockMeta: meta, pageExcerpt: excerpts.join('\n'),
      readMinutes: Math.max(1, Math.round(chars / 320)), interactiveCount: labs, tocItems: toc,
    };
  }, [page]);

  const blockId = useReadingAidBlock(
    container, Boolean(ready && page && zoomLevel !== 3), `${page?.id}:${page?.rev}:${page?.accessEpoch}`, address.block,
  );
  const aidBlock = blockId ?? (ready && zoomLevel !== 3 && canAnchor ? page?.blocks[0]?.id : undefined);
  const aidAddress = page && aidBlock ? { sourceId: page.id, rev: page.rev, blockId: aidBlock } : undefined;
  const links = useReadingAidLinks(aidAddress);
  const compare = aidAddress && links?.comparison ? { address: aidAddress, refs: links.comparison } : undefined;

  const speechQueue = (from?: string) => {
    if (!page) return [];
    const ids = page.blocks.map(block => block.id);
    const start = from ? Math.max(0, ids.indexOf(from)) : 0;
    return page.blocks.slice(start).flatMap(block => normalizeTextbookBlockForSpeech(block));
  };
  const startSpeech = () => {
    if (!page || !ready || pinned) return;
    const gate = textbookSpeechGate(page.purpose);
    if (!gate.ok) {
      setSpeech(prev => ({ ...prev, hint: gate.message }));
      return;
    }
    const items = speechQueue(speech.anchor?.blockId ?? blockId ?? address.block);
    if (!items.length) {
      setSpeech(prev => ({ ...prev, hint: '这页还没有可以朗读的正文。' }));
      return;
    }
    setSpeech(prev => ({ ...prev, hint: gate.policy.cacheAudio ? '' : '隐私模式：语音只在内存中播放，不留缓存。' }));
    voice.start(items, { cacheScope: `${page.id}:${page.rev}:${page.accessEpoch ?? ''}`, policy: gate.policy });
  };
  const interruptSpeech = () => {
    const at = voice.interrupt();
    // A modal companion would cover the resume and pin actions on smaller screens.
    if (at && window.matchMedia?.(DESKTOP_QUERY).matches) askAboutSegment(at);
  };
  const askAboutSegment = (at: SpeechQueueItem) => {
    if (!page) return;
    const block = page.blocks.find(item => item.id === at.blockId);
    openDeskLens('companion', {
      title: page.title, conceptId: page.id, conceptTitle: page.title, itemId: at.blockId,
      summary: `段落摘要：${block ? stripSymMarkup(blockTitle(block.body)).slice(0, 72) : '当前段落'}`,
      anchorText: at.text.slice(0, 180),
      prompt: '我从这一段暂停下来，想先问清楚再继续听。',
      ...(canAnchor && page.accessEpoch && { textbookAsk: {
        kind: 'voice_ask', pageId: page.id, rev: page.rev, accessEpoch: page.accessEpoch, blockId: at.blockId,
      } }),
    });
  };
  const pinSpeechSegment = async () => {
    const at = speech.anchor;
    const block = at && page?.blocks.find(item => item.id === at.blockId);
    if (!page || !at || !block || pinned || !editable || busy) return;
    const pinEdit = buildThoughtPinEdit(block, at.text);
    const inverse: Edit = block.body.kind === 'text'
      ? { kind: 'rewrite', blockId: block.id, body: block.body }
      : { kind: 'delete_block', blockId: pinEdit.blockId };
    if (!await ed.quickCommit(pinEdit, block.body.kind === 'text' ? block : null)) return;
    showUndoToast({
      phase: 'success', message: '已把这一段钉回图钉', undoLabel: '撤销',
      onUndo: async () => { await ed.quickCommit(inverse, null); },
    });
  };
  const warm = validWarmStart && !calmShield && canAnchor && address.block && concepts.some(c => c.id === address.warmStart)
    ? address.warmStart : undefined;
  const core = warm ? address.block : page && feynmanCore(page);
  const blocks = page && (
    <TextbookZoomProvider value={{
      zoomLevel, pageId: page.id, pageTitle: page.title, blockMeta, conceptTitles,
      prereqMicroPatches: canAnchor ? links?.prereqMicroPatches : undefined,
    }}>
      <BlockTree
        page={page} editable={editable} pinned={pinned} stage={start} onQuickCommit={ed.quickCommit}
        onAssist={handleAssist} assistingBlockId={assistingId} busy={busy} expandAll={zoomLevel === 0}
        linkedConcepts={concepts} {...(editable ? { onLinkBlockConcept: (b: Block) => setPickerAnchor(b.id) } : {})}
        {...(aidAddress && (compare || links?.masteredBridge || links?.ambientBacklinks?.length) ? {
          readingComparison: {
            blockId: aidAddress.blockId,
            trigger: <>
              {compare && (
                <button type="button" className="text-button" id={readingAidTriggerId(compare.address, 'comparison')}
                  onClick={e => openReadingAid(compare.address, { mode: 'comparison', refs: compare.refs }, e.currentTarget)}>
                  对读出处
                </button>
              )}
              <MasteredBridgeStrip bridge={links?.masteredBridge} />
              {links?.ambientBacklinks?.slice(0, 2).map(({ ref, relationLabel }) => (
                <button key={ref} type="button" className="text-button" id={readingAidTriggerId(aidAddress, ref)}
                  onClick={e => openReadingAid(aidAddress, { mode: 'ambient', refs: [ref] }, e.currentTarget)}>
                  历史回响 · {relationLabel}
                </button>
              ))}
            </>,
          },
        } : {})}
        elasticBlocks={elasticMap} guided={zoomLevel === 1}
        activeBlockId={speech.anchor?.blockId}
        dogEars={pinned ? undefined : ed.dogEars}
        conceptFooter={editable && zoomLevel !== 3 && core ? {
          blockId: core,
          content: warm ? <WarmStartPractice key={warm} conceptId={warm} /> :
            <QuietFeynmanInvite title={page.title} source="textbook" suppressed={calmShield}
            anchor={{ kind: 'page', pageId: page.id, blockId: core, rev: page.rev }} />,
        } : undefined}
      />
    </TextbookZoomProvider>
  );

  return (
    <>
      <div ref={topbar} className="tb-topbar" role="region" aria-label="章节导航与阅读模式">
        <div className="tb-topbar-left">
          <a className="tb-crumb-back" href="/textbooks" aria-label="‹ 活教材书架">
            ‹ <span className="tb-long-label">活教材</span>书架
          </a>
          {pages.length > 1 && (
            <Disclosure className="tb-popover" variant="inline" triggerClassName="tb-bar-btn"
              triggerLabel="切换章节" summary={<><span className="tb-long-label">切换</span>章节</>}
              open={menu === 'chapter'} onOpenChange={o => setMenu(o ? 'chapter' : null)}>
              <div className="tb-menu tb-chapter-menu">
                <input type="search" aria-label="查找章节" placeholder="搜索章节…" value={query} onChange={e => setQuery(e.target.value)} />
                {pages.filter(p => p.title.includes(query)).map(p => (
                  <a key={p.id} aria-current={address.id === p.id ? 'page' : undefined} href={link({ id: p.id })}
                    onClick={() => setMenu(null)}>{p.title}</a>
                ))}
              </div>
            </Disclosure>
          )}
        </div>
        <TextbookZoomRail compact zoomLevel={zoomLevel} onZoomChange={setZoomLevel} />
        <div className="tb-topbar-actions">
          <button type="button" className="m3-btn m3-btn--tonal m3-btn--sm" disabled={!page} onClick={() => page && openDeskLens(
            'companion', { title: page.title, conceptId: page.id, conceptTitle: page.title, summary: pageExcerpt.slice(0, 180) },
          )}>问同伴</button>
          {page && (
            <Disclosure className="tb-popover tb-popover--end" variant="inline" summary="⋯" triggerLabel="更多章节工具"
              triggerClassName="m3-btn m3-btn--text m3-btn--sm" open={menu === 'more'} onOpenChange={o => setMenu(o ? 'more' : null)}>
              <div className="tb-menu">
                <div className="tb-menu-label">阅读排版</div>
                <div className="tb-typeset" role="group" aria-label="字号与栏宽">
                  {(['sm', 'md', 'lg'] as const).map(size => (
                    <button key={size} type="button" aria-label={FONT_LABELS[size][1]} aria-pressed={fontSize === size}
                      onClick={() => setFontSize(size)}>{FONT_LABELS[size][0]}</button>
                  ))}
                  <button type="button" aria-label="切换窄栏阅读" aria-pressed={narrow}
                    onClick={() => setNarrow(!narrow)}>窄栏</button>
                </div>
                {speech.status === 'idle' && (
                  <button type="button" disabled={!ready || pinned} title="只朗读屏幕上的教材，不写入掌握度"
                    onClick={() => { setMenu(null); startSpeech(); }}>语音伴读</button>
                )}
                {editable && <div className="tb-menu-label">插入段落</div>}
                {editable && Object.entries(newBodies).map(([key, body]) => (
                  <button key={key} type="button" onClick={() => start(
                    { kind: 'insert', blockId: crypto.randomUUID(), parentId: null, beforeId: null, body }, null,
                  )}>插入{blockNames[body.kind]}</button>
                ))}
                {editable && undo?.rev === page.rev && (
                  <button type="button" onClick={() => start(undo.edit, page.blocks.find(b => b.id === undo.edit.blockId) ?? null)}>
                    撤销上次修改
                  </button>
                )}
                <div className="tb-menu-label">版本历史 (v{page.rev})</div>
                <button type="button" onClick={() => { setMenu(null); location.hash = link({ id: page.id }); }}>最新当前版 (v{page.rev})</button>
                {Array.from({ length: Math.min(page.rev, 8) }, (_, i) => page.rev - i).map(v => (
                  <button key={v} type="button" onClick={() => { setMenu(null); location.hash = link({ id: page.id, rev: v }); }}>
                    固定版本 v{v}
                  </button>
                ))}
                <a href={`/materials/records/${encodeURIComponent(page.id)}`} onClick={() => setMenu(null)}>页面授权与记录</a>
              </div>
            </Disclosure>
          )}
        </div>
        {(speech.status !== 'idle' || speech.hint) && (
          <div className="tb-speech" role="group" aria-label="语音伴读">
            {speech.status === 'playing' ? (
              <button type="button" className="m3-btn m3-btn--tonal m3-btn--sm" onClick={interruptSpeech}>暂停 · 插话</button>
            ) : speech.status === 'interrupted' && (
              <button type="button" className="m3-btn m3-btn--text m3-btn--sm" disabled={!ready || pinned}
                onClick={() => voice.resume()}>继续伴读</button>
            )}
            {speech.status === 'interrupted' && speech.anchor && <>
              <button type="button" className="m3-btn m3-btn--text m3-btn--sm" disabled={!editable || busy}
                onClick={() => void pinSpeechSegment()}>钉回该段</button>
              <button type="button" className="tb-speech-ask m3-btn m3-btn--text m3-btn--sm"
                onClick={() => speech.anchor && askAboutSegment(speech.anchor)}>就此插话</button>
            </>}
            {speech.hint && <span className="tb-speech-hint" role="status">{speech.hint}</span>}
          </div>
        )}
      </div>
      <div className="tb-reading-layout">
        <main ref={container} data-ask-scope="" data-page-rev={page?.rev} data-reading-source={id}
          data-textbook-epoch={canAnchor ? page?.accessEpoch : undefined}
          data-reading-mode={readingModeCode(zoomLevel)} data-narrow={narrow || undefined}
          data-font-size={fontSize}>
          <header className="tb-cover">
            <div className="tb-path">活教材</div>
            <h1 id={'reading-heading-' + id}>{page?.title ?? '活教材'}</h1>
            {page && (
              <div className="tb-meta">
                <span>约 {readMinutes} 分钟精读</span>
                {interactiveCount > 0 && <span>含 {interactiveCount} 个互动实验</span>}
                {pinned && <span>历史固定版 · <a href={link({ id, ...(address.block ? { block: address.block } : {}) })}>返回最新</a></span>}
              </div>
            )}
            {page && (
              <CoverConceptStrip
                page={page} concepts={concepts} editable={editable} pickerAnchor={pickerAnchor}
                blockLabel={blockLabel} onOpenPicker={setPickerAnchor} onConceptsChange={setConcepts} onCorrection={ed.refreshConcepts}
              />
            )}
          </header>
          {autoThinNote && (
            <p className="tb-autothin" role="status">
              <span>{autoThinNote}</span>
              <button type="button" className="text-button" onClick={() => setZoomLevel(0)}>全部展开</button>
            </p>
          )}
          {page && !address.warmStart && !calmShield && page.transitionPrimer && (
            <TransitionPrimerStrip key={`${page.id}:${page.rev}`} primer={page.transitionPrimer} />
          )}
          {page && !page.purpose?.some(v => v === 'teaching' || v === 'all') && (
            <p className="field-help">本章节尚未开放给伴学，可在「我 → 偏好与隐私」统一开启。</p>
          )}
          {ed.pendingDrafts.map((saved, index) => (
            <button key={saved.conflictId} type="button" className="text-button" onClick={() => ed.restore(saved)}>
              有一份未合并的草稿 · 核对第 {index + 1} 份
            </button>
          ))}
          {ed.conflicts.error && <button className="text-button" onClick={() => ed.conflicts.reload()}>
            重新核实未合并的草稿
          </button>}
          {draft && edit && (
            <section className="tb-draft" ref={form} aria-label={conflict ? '合并版本冲突' : '本机草稿'}>
              <small>基于版本 {draft.base}</small>
              <h2>{conflict ? '合并版本冲突' : '本机草稿'}</h2>
              {conflict && page && (
                <section className="tb-compare">
                  <div><strong>原基版 {draft.base}</strong>{draft.original ? <BodyView body={draft.original.body} /> : '新增段落'}</div>
                  <div><strong>当前版 {page.rev}</strong>{current ? <BodyView body={current.body} /> : '该段已不存在'}</div>
                </section>
              )}
              {edit.kind === 'move' || edit.kind === 'delete_block' ? (
                <p>{edit.kind === 'move'
                  ? `移动「${draft.original ? blockTitle(draft.original.body).slice(0, 24) : edit.blockId}」：` +
                    `${edit.parentId ? `移入「${blockLabel(edit.parentId)}」` : '页内顶层'} · ` +
                    `${edit.beforeId ? `放在「${blockLabel(edit.beforeId)}」前` : '放在同级末尾'}`
                  : `将删除「${draft.original ? blockTitle(draft.original.body).slice(0, 24) : edit.blockId}」，保存后仍可恢复或撤销。`}</p>
              ) : (
                <>
                  {edit.kind === 'insert' && (
                    <label className="field">段落类型
                      <select value={edit.body.kind}
                        onChange={e => ed.stage({ ...edit, body: newBodies[e.target.value as keyof typeof newBodies] }, null)}>
                        {Object.entries(newBodies).map(([key, body]) => <option key={key} value={key}>{blockNames[body.kind]}</option>)}
                      </select>
                    </label>
                  )}
                  <Fields body={edit.body} change={body => ed.stage({ ...edit, body }, draft.original)} />
                </>
              )}
              <div className="tb-actions">
                <button className="tb-primary"
                  disabled={conflict ? (busy || (edit.kind === 'insert' ? !!current : !current)) : (!ready || busy || !!invalid)}
                  onClick={conflict ? ed.rebase : ed.save}>
                  {conflict ? '在当前版继续编辑' : busy ? '正在保存' : '保存修改'}
                </button>
                <button disabled={busy} onClick={ed.abandon}>{conflict ? '采用当前版' : '放弃草稿'}</button>
              </div>
            </section>
          )}
          <output aria-live="polite">{notice}</output>
          {!ready && <button onClick={ed.reread}>重新读取</button>}
          {address.block && page && !page.blocks.some(b => b.id === address.block) && <p>此版本中找不到对应段落。</p>}
          {zoomLevel === 3 && page ? <ExamMinefieldPanel page={page} pinned={pinned} />
            : ready && !pinned && page?.pulse ? (
              <TextbookPulse key={`${page.id}:${page.rev}:${page.accessEpoch}`} {...page.pulse} conceptTitles={conceptTitles}>
                {blocks}
              </TextbookPulse>
            ) : blocks}
          {page && editable && !calmShield && zoomLevel <= 1 && concepts.length > 0 && (
            <MotifFooter key={`${page.id}:${page.rev}:${page.accessEpoch}:${concepts.map(c => c.id).join()}`} pageId={page.id} />
          )}
          {page && !calmShield && <PageProposals
            key={'proposals-' + page.id} id={page.id} onChange={ed.refreshAfterReview} />}
          {ready && !pinned && zoomLevel !== 3 && page?.curiosityEcho && (
            <CuriosityEcho key={page.curiosityEcho.noteId} echo={page.curiosityEcho} context={page.title} />
          )}
          <SelectionAskBar key={'selection-' + page?.id} {...(page?.title ? { pageTitle: page.title } : {})} {...(page ? { defaultRev: page.rev } : {})}
            extraAction={(text, onReviewChange) => <SaveCuriosity key={text} text={text} onReviewChange={onReviewChange} />} />
        </main>
        {(tocItems.length > 0 || canAnchor) && (
          <ReadingTocRail {...(page && canAnchor && !calmShield && { pageId: page.id })}
            items={tocItems} {...(blockId || address.block ? { activeId: 'tb-' + (blockId || address.block) } : {})}
            {...(aidAddress && links ? { reading: { address: aidAddress, links } } : {})}
          />
        )}
      </div>
    </>
  );
}
