import { useEffect, useMemo, useRef, useState } from 'react';
import { api, formatLearnerError, requestId } from '../api';
import { openDeskLens } from '../shell/desk-lens-events';
import { SideSheet } from '../ui';
import { SelectionAskBar } from '../ui/DeepWorkKit.tsx';
import { Disclosure } from '../ui/Disclosure';
import { showUndoToast } from '../ui/UndoToast.tsx';
import { DisciplineWorkbenchHost } from '../workbook-v2/DisciplineWorkbenchHost.tsx';
import { BlockTree, BodyView, Fields, blockNames, extractBlockThoughtPin, newBodies, type TextbookAssistAction } from './blocks.tsx';
import { fromHash, link, type Address, type Block, type Edit } from './contract.ts';
import {
  TextbookZoomProvider, TextbookZoomRail, readingModeCode, type ElasticBlockView, type TextbookZoomLevel,
} from './ElasticTextbookWidgets.tsx';
import { ExamMinefieldPanel } from './ExamMinefieldPanel.tsx';
import { blockTitle, outline, tocEntryText } from './outline.ts';
import { PageProposals } from './ProposalReview';
import {
  openReadingAid, ReadingTocRail, readingAidTriggerId, useReadingAidBlock, useReadingAidLinks, type TocHeading,
} from './ReadingOrbitRail.tsx';
import { TextbookPulse } from './TextbookPulse';
import { useEditor } from './useEditor.ts';
import './textbook.css';

type PageRef = { id: string; title: string };
type AssistResp = { id: string; rev: number; insertedBlockId: string; action: TextbookAssistAction; undo_token: string };
const STATE_RETENTION = { steady: 0.85, decaying: 0.55, fragile: 0.25 } as const;
const ASSIST_MSG: Record<TextbookAssistAction, string> = {
  analogy: '已补充直觉例子', interactive_lab: '已插入互动图解', micro_check: '已生成随读微检验',
};

export function TextbookWorkspace({ pages }: { pages: PageRef[] }) {
  const initialPage = pages[0]?.id ?? '';
  const [address, locate] = useState(() => fromHash(initialPage));
  useEffect(() => {
    const change = () => { if (!location.hash.startsWith('#tb-')) locate(fromHash(initialPage)); };
    window.addEventListener('hashchange', change);
    window.addEventListener('popstate', change);
    return () => { window.removeEventListener('hashchange', change); window.removeEventListener('popstate', change); };
  }, [initialPage]);
  return (
    <section className="tb-workspace" aria-label="活教材">
      <Editor key={`${address.id}:${address.rev ?? ''}`} pages={pages} address={address} />
    </section>
  );
}

function Editor({ address, pages }: { address: Address; pages: PageRef[] }) {
  const ed = useEditor(address);
  const { page, draft, edit, ready, busy, pinned, conflict, notice, undo } = ed;
  const { id } = address;
  const [zoomLevel, setZoomLevel] = useState<TextbookZoomLevel>(1);
  const [fontSize, setFontSize] = useState<'sm' | 'md' | 'lg'>('md');
  const [narrow, setNarrow] = useState(false);
  const [menu, setMenu] = useState<'chapter' | 'more' | null>(null);
  const [workbenchOpen, setWorkbenchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [assistingId, setAssistingId] = useState<string | null>(null);
  const [scrollTarget, setScrollTarget] = useState<string | null>(null);
  const container = useRef<HTMLElement>(null);
  const form = useRef<HTMLElement>(null);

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
    const targetId = scrollTarget || (ready ? address.block : undefined);
    const el = targetId && page ? document.getElementById('tb-' + targetId) : null;
    if (!el) return;
    if (scrollTarget) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); setScrollTarget(null); }
    else if (location.hash.startsWith('#textbook=')) el.scrollIntoView({ block: 'center', behavior: 'instant' });
    el.focus({ preventScroll: true });
  }, [ready, address.block, id, scrollTarget, page]);

  const start = (change: Edit, original: Block | null) => { setMenu(null); ed.stage(change, original); };
  const handleAssist = async (block: Block, action: TextbookAssistAction) => {
    if (!page || assistingId || busy) return;
    setAssistingId(block.id);
    try {
      const res = await api<AssistResp>('/textbooks/' + encodeURIComponent(page.id) + '/assist', {
        method: 'POST', body: { requestId: requestId(), blockId: block.id, action },
      });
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

  const { elasticMap, blockMeta, firstArtifact, pageExcerpt, readMinutes, interactiveCount, tocItems } = useMemo(() => {
    const map = new Map<string, ElasticBlockView>();
    const meta = new Map<string, { readonly kind: string; readonly summary: string }>();
    const serverById = new Map((page?.elastic?.blocks ?? []).map(b => [b.blockId, b]));
    let artifact: unknown;
    let chars = 0;
    let labs = 0;
    const excerpts: string[] = [];
    (page?.blocks ?? []).forEach((b, idx) => {
      const rawTitle = blockTitle(b.body).replace(/\[pin:[^\]]+\]\s*/gu, '').trim();
      chars += rawTitle.length;
      const isHeading = b.body.kind === 'text' && /^#{1,4}\s/.test(b.body.text.trim());
      meta.set(b.id, { kind: isHeading ? 'heading' : b.body.kind, summary: rawTitle.slice(0, 72) || blockNames[b.body.kind] });
      if (b.body.kind === 'interaction') { labs += 1; if (artifact === undefined) artifact = b.body.view; }
      if (rawTitle && excerpts.length < 4) excerpts.push(rawTitle);
      const pin = extractBlockThoughtPin(b.body);
      map.set(b.id, serverById.get(b.id) ?? {
        blockId: b.id, parentId: b.parentId, outlineIndex: idx, layer: pin ? 'thought_note' : 'skill_scaffold',
        depth: 'expanded', ...(rawTitle ? { collapsedInvariantLine: rawTitle.slice(0, 72) } : {}),
        rethickenedByClock: false, inlineMeta: pin ? { thoughtPin: pin } : {}, tripwireMaskCount: 0,
      });
    });
    const toc: TocHeading[] = page ? outline(page.blocks).entries.slice(0, 24).map(({ block: b, depth }) => {
      const st = page.pulse?.initial.get(b.id)?.[0]?.state;
      const entry = tocEntryText(b.body);
      return {
        id: 'tb-' + b.id, title: entry.title, ...(entry.isFormula ? { isFormula: true } : {}),
        depth, ...(st && st !== 'unknown' ? { retention: STATE_RETENTION[st] } : {}),
      };
    }) : [];
    return {
      elasticMap: map, blockMeta: meta, firstArtifact: artifact, pageExcerpt: excerpts.join('\n'),
      readMinutes: Math.max(1, Math.round(chars / 320)), interactiveCount: labs, tocItems: toc,
    };
  }, [page]);

  const blockId = useReadingAidBlock(
    container, Boolean(ready && page && zoomLevel !== 3), `${page?.id}:${page?.rev}:${page?.accessEpoch}`, address.block,
  );
  const aidAddress = page && blockId ? { sourceId: page.id, rev: page.rev, blockId } : undefined;
  const links = useReadingAidLinks(aidAddress);
  const compare = aidAddress && links?.comparison ? { address: aidAddress, refs: links.comparison } : undefined;
  const blocks = page && (
    <TextbookZoomProvider value={{ zoomLevel, pageId: page.id, pageTitle: page.title, blockMeta }}>
      <BlockTree
        page={page} editable={editable} pinned={pinned} stage={start} onQuickCommit={ed.quickCommit}
        onAssist={handleAssist} assistingBlockId={assistingId} busy={busy} expandAll={zoomLevel === 0}
        {...(compare ? {
          readingComparison: {
            blockId: compare.address.blockId,
            trigger: (
              <button type="button" className="text-button" id={readingAidTriggerId(compare.address, 'comparison')}
                onClick={e => openReadingAid(compare.address, { mode: 'comparison', refs: compare.refs }, e.currentTarget)}>对读出处</button>
            ),
          },
        } : {})}
        elasticBlocks={elasticMap}
      />
    </TextbookZoomProvider>
  );

  return (
    <>
      <div className="tb-topbar" role="region" aria-label="章节导航与阅读模式">
        <div className="tb-topbar-left">
          <a className="tb-crumb-back" href="/textbooks">‹ 活教材书架</a>
          {pages.length > 1 && (
            <Disclosure className="tb-popover" variant="inline" summary="切换章节" triggerClassName="tb-bar-btn"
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
        <TextbookZoomRail zoomLevel={zoomLevel} onZoomChange={setZoomLevel} />
        <div className="tb-topbar-actions">
          <button type="button" className="m3-btn m3-btn--tonal m3-btn--sm" disabled={!page} onClick={() => page && openDeskLens(
            'companion', { title: page.title, conceptId: page.id, conceptTitle: page.title, summary: pageExcerpt.slice(0, 180) },
          )}>问同伴</button>
          <button type="button" className="m3-btn m3-btn--outlined m3-btn--sm" aria-pressed={workbenchOpen} disabled={!page}
            onClick={() => setWorkbenchOpen(v => !v)}>演算台</button>
          {page && (
            <Disclosure className="tb-popover tb-popover--end" variant="inline" summary="⋯" triggerLabel="更多章节工具"
              triggerClassName="m3-btn m3-btn--text m3-btn--sm" open={menu === 'more'} onOpenChange={o => setMenu(o ? 'more' : null)}>
              <div className="tb-menu">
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
                <button type="button" onClick={() => { setMenu(null); location.hash = link({ id: page.id }); }}>
                  最新当前版 (v{page.rev})
                </button>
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
      </div>
      <div className="tb-reading-layout">
        <main ref={container} data-ask-scope="" data-page-rev={page?.rev} data-reading-source={id}
          data-reading-mode={readingModeCode(zoomLevel)} data-narrow={narrow || undefined}
          style={{ fontSize: fontSize === 'sm' ? '0.92em' : fontSize === 'lg' ? '1.12em' : undefined }}>
          <header className="tb-cover">
            <div className="tb-path">活教材</div>
            <h1 id={'reading-heading-' + id}>{page?.title ?? pages.find(p => p.id === id)?.title ?? '活教材'}</h1>
            {page && (
              <div className="tb-meta">
                <span>约 {readMinutes} 分钟精读</span>
                {interactiveCount > 0 && <span>含 {interactiveCount} 个互动实验</span>}
                {pinned && <span>历史固定版 · <a href={link({ id, ...(address.block ? { block: address.block } : {}) })}>返回最新</a></span>}
              </div>
            )}
          </header>
          {page && !page.purpose?.some(v => v === 'teaching' || v === 'all') && (
            <p className="field-help">本章节尚未开放给伴学，可在「我 → 控制与隐私」统一开启。</p>
          )}
          {draft && edit && (
            <section className="tb-draft" ref={form} aria-label="本机草稿">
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
          {zoomLevel === 3 && page ? (
            <ExamMinefieldPanel page={page} pinned={pinned} />
          ) : ready && !pinned && page?.pulse ? (
            <TextbookPulse key={`${page.id}:${page.rev}:${page.accessEpoch}`} {...page.pulse}>{blocks}</TextbookPulse>
          ) : blocks}
          {page && !calmShield && <PageProposals key={page.id} id={page.id} />}
          <SelectionAskBar {...(page?.title ? { pageTitle: page.title } : {})} {...(page ? { defaultRev: page.rev } : {})} />
        </main>
        {tocItems.length > 0 && (
          <ReadingTocRail items={tocItems} {...(blockId || address.block ? { activeId: 'tb-' + (blockId || address.block) } : {})}
            {...(aidAddress && links ? { reading: { address: aidAddress, links } } : {})}
            fontSize={fontSize} narrow={narrow} onFontSize={setFontSize} onNarrowChange={setNarrow} />
        )}
      </div>
      {page && (
        <SideSheet open={workbenchOpen} onClose={() => setWorkbenchOpen(false)}
          title={`演算台 · ${page.title}`} subtitle="交互图解、仿真验证与深度推导" mobileMode="bottom-sheet">
          {workbenchOpen && (
            <DisciplineWorkbenchHost
              topicTitle={page.title} conceptId={page.id} excerpt={pageExcerpt} artifactView={firstArtifact} compact
            />
          )}
        </SideSheet>
      )}
    </>
  );
}
