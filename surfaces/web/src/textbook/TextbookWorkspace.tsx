import { useEffect, useMemo, useRef, useState } from 'react';
import { RecordQuestionLink } from '../current-record';
import { SelectionAskBar } from '../ui/DeepWorkKit.tsx';
import { Disclosure } from '../ui/Disclosure';
import { DisciplineWorkbenchHost } from '../workbook-v2/DisciplineWorkbenchHost.tsx';
import { BlockTree, BodyView, Fields, blockNames, extractBlockThoughtPin, newBodies } from './blocks.tsx';
import { fromHash, link, type Address, type Block, type Edit } from './contract.ts';
import {
  TextbookZoomProvider,
  TextbookZoomRail,
  type ElasticBlockView,
  type TextbookZoomLevel,
} from './ElasticTextbookWidgets.tsx';
import { ExamMinefieldPanel } from './ExamMinefieldPanel.tsx';
import { blockTitle, outline, tocEntryText } from './outline.ts';
import { PageProposals } from './ProposalReview';
import {
  openReadingAid,
  ReadingTocRail,
  readingAidTriggerId,
  useReadingAidBlock,
  useReadingAidLinks,
  type TocHeading,
} from './ReadingOrbitRail.tsx';
import { TextbookPulse } from './TextbookPulse';
import { useEditor } from './useEditor.ts';
import './textbook.css';

type PageRef = { id: string; title: string };
const STATE_RETENTION = { steady: 0.85, decaying: 0.55, fragile: 0.25 } as const;

export function TextbookWorkspace({ pages }: { pages: PageRef[] }) {
  const initialPage = pages[0]?.id ?? '';
  const [address, locate] = useState(() => fromHash(initialPage));
  const [expanded, expand] = useState(false);
  const [query, search] = useState('');
  useEffect(() => {
    const change = () => {
      if (!location.hash.startsWith('#tb-')) locate(fromHash(initialPage));
    };
    window.addEventListener('hashchange', change);
    window.addEventListener('popstate', change);
    return () => {
      window.removeEventListener('hashchange', change);
      window.removeEventListener('popstate', change);
    };
  }, [initialPage]);

  const filtered = pages.filter(p => p.title.includes(query));
  return (
    <section className="tb-workspace" aria-label="个人教材">
      <button className="tb-toggle" aria-expanded={expanded} onClick={() => expand(!expanded)}>
        ☰　教材目录
      </button>
      <nav className={expanded ? 'tb-open' : ''} aria-label="教材目录">
        <div className="tb-book" aria-hidden="true">
          ▤
        </div>
        <h2>个人教材</h2>
        <input type="search" aria-label="查找教材页" placeholder="查找教材页" value={query} onChange={e => search(e.target.value)} />
        {filtered.length > 0 && (
          <section>
            <h3>我的教材页</h3>
            {filtered.map(p => (
              <a key={p.id} aria-current={address.id === p.id ? 'page' : undefined} href={link({ id: p.id })} onClick={() => expand(false)}>
                {p.title}
              </a>
            ))}
          </section>
        )}
      </nav>
      <Editor key={`${address.id}:${address.rev ?? ''}`} pages={pages} address={address} />
    </section>
  );
}

function Editor({ address, pages }: { address: Address; pages: PageRef[] }) {
  const {
    page, draft, edit, ready, busy, pinned, conflict, lastReceipt, notice, undo, save, quickCommit, stage, abandon, rebase, reread,
  } = useEditor(address);
  const { id } = address;
  const [zoomLevel, setZoomLevel] = useState<TextbookZoomLevel>(1);
  const [fontSize, setFontSize] = useState<'sm' | 'md' | 'lg'>('md');
  const [narrow, setNarrow] = useState(false);
  const container = useRef<HTMLElement>(null);
  const form = useRef<HTMLElement>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      const hit = e.code.startsWith('Digit') ? e.code.slice(5) : e.key;
      if (hit === '0' || hit === '1' || hit === '2' || hit === '3') {
        e.preventDefault();
        setZoomLevel(Number(hit) as TextbookZoomLevel);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  useEffect(() => {
    if (edit) form.current?.querySelector<HTMLElement>('textarea, input, select, button')?.focus();
  }, [edit?.blockId]);
  useEffect(() => {
    if (!ready || !address.block) return;
    const block = document.getElementById('tb-' + address.block);
    if (location.hash.startsWith('#textbook=')) block?.scrollIntoView({ block: 'center', behavior: 'instant' });
    block?.focus({ preventScroll: true });
  }, [ready, address.block, id]);

  const start = (change: Edit, original: Block | null) => {
    container.current?.querySelectorAll<HTMLDetailsElement>('.tb-workspace details[open]').forEach(d => {
      d.open = false;
    });
    stage(change, original);
  };
  const current = page?.blocks.find(b => b.id === edit?.blockId);
  const blockLabel = (key: string) => {
    const t = page?.blocks.find(b => b.id === key);
    return t ? blockTitle(t.body).slice(0, 24) : key;
  };
  const editable = !pinned && ready && !draft;
  const calmShield = Boolean(page?.preExamCalmShield || page?.elastic?.suppressDiffs);
  const invalid =
    edit &&
    edit.kind !== 'move' &&
    edit.kind !== 'delete_block' &&
    ((edit.body.kind === 'text' && !edit.body.text.trim()) || (edit.body.kind === 'formula' && !edit.body.latex.trim()));
  const { elasticMap, blockMeta, firstArtifact, pageExcerpt } = useMemo(() => {
    const map = new Map<string, ElasticBlockView>();
    const meta = new Map<string, { readonly kind: string; readonly summary: string }>();
    const serverById = new Map((page?.elastic?.blocks ?? []).map(b => [b.blockId, b]));
    let artifact: unknown;
    const excerpts: string[] = [];
    (page?.blocks ?? []).forEach((b, idx) => {
      const rawTitle = blockTitle(b.body).replace(/\[pin:[^\]]+\]\s*/gu, '').trim();
      const isHeading = b.body.kind === 'text' && /^#{1,4}\s/.test(b.body.text.trim());
      meta.set(b.id, { kind: isHeading ? 'heading' : b.body.kind, summary: rawTitle.slice(0, 72) || blockNames[b.body.kind] });
      if (b.body.kind === 'interaction' && artifact === undefined) artifact = b.body.view;
      if (rawTitle && excerpts.length < 4) excerpts.push(rawTitle);
      const server = serverById.get(b.id);
      if (server) {
        map.set(b.id, server);
      } else {
        const pin = extractBlockThoughtPin(b.body);
        map.set(b.id, {
          blockId: b.id,
          parentId: b.parentId,
          outlineIndex: idx,
          layer: pin ? 'thought_note' : 'skill_scaffold',
          depth: 'expanded',
          ...(rawTitle ? { collapsedInvariantLine: rawTitle.slice(0, 72) } : {}),
          rethickenedByClock: false,
          inlineMeta: pin ? { thoughtPin: pin } : {},
          tripwireMaskCount: 0,
        });
      }
    });
    return { elasticMap: map, blockMeta: meta, firstArtifact: artifact, pageExcerpt: excerpts.join('\n') };
  }, [page]);
  const tocItems: TocHeading[] = page
    ? outline(page.blocks)
        .entries.slice(0, 24)
        .map(({ block: b, depth }) => {
          const st = page.pulse?.initial.get(b.id)?.[0]?.state;
          const entry = tocEntryText(b.body);
          return {
            id: 'tb-' + b.id,
            title: entry.title,
            ...(entry.isFormula ? { isFormula: true } : {}),
            depth,
            ...(st && st !== 'unknown' ? { retention: STATE_RETENTION[st] } : {}),
          };
        })
    : [];

  const blockId = useReadingAidBlock(
    container,
    Boolean(ready && page && zoomLevel !== 3),
    `${page?.id}:${page?.rev}:${page?.accessEpoch}`,
    address.block,
  );
  const aidAddress = page && blockId ? { sourceId: page.id, rev: page.rev, blockId } : undefined;
  const links = useReadingAidLinks(aidAddress);
  const compare = aidAddress && links?.comparison ? { address: aidAddress, refs: links.comparison } : undefined;
  const blocks = page && (
    <TextbookZoomProvider value={{ zoomLevel, pageId: page.id, pageTitle: page.title, blockMeta }}>
      <BlockTree
        page={page}
        editable={editable}
        pinned={pinned}
        stage={start}
        onQuickCommit={quickCommit}
        busy={busy}
        expandAll={zoomLevel === 0}
        {...(compare
          ? {
              readingComparison: {
                blockId: compare.address.blockId,
                trigger: (
                  <button
                    type="button"
                    className="text-button"
                    id={readingAidTriggerId(compare.address, 'comparison')}
                    onClick={e => openReadingAid(compare.address, { mode: 'comparison', refs: compare.refs }, e.currentTarget)}
                  >
                    对读出处
                  </button>
                ),
              },
            }
          : {})}
        elasticBlocks={elasticMap}
      />
    </TextbookZoomProvider>
  );

  return (
    <div className="tb-reading-layout">
      <main
        ref={container}
        data-ask-scope=""
        data-page-rev={page?.rev}
        data-reading-source={id}
        data-zoom-level={`Z${zoomLevel}`}
        data-narrow={narrow || undefined}
        style={{
          fontSize: fontSize === 'sm' ? '0.92em' : fontSize === 'lg' ? '1.12em' : undefined,
        }}
      >
        <header>
          <div className="tb-path">我的教材页</div>
          <h1 id={'reading-heading-' + id}>{page?.title ?? pages.find(p => p.id === id)?.title ?? '教材页'}</h1>
          {page && (
            <div className="tb-meta">
              <span>
                {pinned ? '固定版本' : '当前版本'} {page.rev}
              </span>
              <span>{page.blocks.length} 个块</span>
              {pinned && <a href={link({ id, ...(address.block ? { block: address.block } : {}) })}>打开当前版</a>}
            </div>
          )}
        </header>
        {page && (
          <div className="tb-tools">
            {page.purpose?.some(v => v === 'teaching' || v === 'all') ? (
              <RecordQuestionLink kind="page" record={page} />
            ) : (
              <p className="field-help">尚未进入伴学范围。可在「学习设置 → 模型配置」或「我 → 控制与隐私」统一核对学习记录开放状态。</p>
            )}
            <TextbookZoomRail zoomLevel={zoomLevel} onZoomChange={setZoomLevel} />
            {editable && (
              <Disclosure className="tb-popover" variant="inline" triggerClassName="tb-primary" summary="＋ 添加块">
                <div className="tb-menu">
                  {Object.entries(newBodies).map(([key, body]) => (
                    <button
                      key={key}
                      onClick={() => start({ kind: 'insert', blockId: crypto.randomUUID(), parentId: null, beforeId: null, body }, null)}
                    >
                      {blockNames[body.kind]}
                    </button>
                  ))}
                </div>
              </Disclosure>
            )}
            <Disclosure className="tb-popover" variant="inline" summary={`版本历史 (v${page.rev})`}>
              <div className="tb-menu">
                <button
                  type="button"
                  onClick={() => {
                    location.hash = link({ id: page.id });
                  }}
                >
                  最新当前版 (v{page.rev})
                </button>
                {Array.from({ length: Math.min(page.rev, 12) }, (_, i) => page.rev - i).map(v => (
                  <button
                    key={v}
                    type="button"
                    onClick={() => {
                      location.hash = link({ id: page.id, rev: v });
                    }}
                  >
                    固定版本 v{v}
                  </button>
                ))}
              </div>
            </Disclosure>
            {editable && undo?.rev === page.rev && (
              <button onClick={() => start(undo.edit, page.blocks.find(b => b.id === undo.edit.blockId) ?? null)}>撤销上次修改</button>
            )}
          </div>
        )}
        {draft && edit && (
          <section className="tb-draft" ref={form} aria-label="本机草稿">
            <small>基于版本 {draft.base}</small>
            <h2>{conflict ? '合并版本冲突' : '本机草稿'}</h2>
            {conflict && page && (
              <section className="tb-compare">
                <div>
                  <strong>原基版 {draft.base}</strong>
                  {draft.original ? <BodyView body={draft.original.body} /> : '新增块'}
                </div>
                <div>
                  <strong>当前版 {page.rev}</strong>
                  {current ? (
                    <>
                      <BodyView body={current.body} />
                      {edit.kind === 'move' && (
                        <small>
                          父块 {current.parentId ?? '页内顶层'} · 同级第{' '}
                          {page.blocks.filter(b => b.parentId === current.parentId).findIndex(b => b.id === current.id) + 1} 项
                        </small>
                      )}
                    </>
                  ) : (
                    '此块不存在'
                  )}
                </div>
              </section>
            )}
            {edit.kind === 'move' || edit.kind === 'delete_block' ? (
              <p>
                {edit.kind === 'move'
                  ? `移动「${draft.original ? blockTitle(draft.original.body).slice(0, 24) : edit.blockId}」：` +
                    `${edit.parentId ? `移入「${blockLabel(edit.parentId)}」` : '页内顶层'} · ` +
                    `${edit.beforeId ? `放在「${blockLabel(edit.beforeId)}」前` : '放在同级末尾'}`
                  : `将删除块「${draft.original ? blockTitle(draft.original.body).slice(0, 24) : edit.blockId}」，保存后仍可在历史版本中查看或立即撤销。`}
              </p>
            ) : (
              <>
                {edit.kind === 'insert' && (
                  <label className="field">
                    块类型
                    <select
                      value={edit.body.kind}
                      onChange={e => stage({ ...edit, body: newBodies[e.target.value as keyof typeof newBodies] }, null)}
                    >
                      {Object.entries(newBodies).map(([key, body]) => (
                        <option key={key} value={key}>
                          {blockNames[body.kind]}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                <Fields body={edit.body} change={body => stage({ ...edit, body }, draft.original)} />
              </>
            )}
            <div className="tb-actions">
              {conflict ? (
                <button className="tb-primary" disabled={busy || (edit.kind === 'insert' ? !!current : !current)} onClick={rebase}>
                  在当前版继续编辑
                </button>
              ) : (
                <button className="tb-primary" disabled={!ready || busy || !!invalid} onClick={save}>
                  {busy ? '正在保存' : '保存修改'}
                </button>
              )}
              <button disabled={busy} onClick={abandon}>
                {conflict ? '采用当前版' : '放弃草稿'}
              </button>
            </div>
          </section>
        )}
        <output aria-live="polite">{notice}</output>
        {!ready && <button onClick={reread}>重新读取</button>}
        {address.block && page && !page.blocks.some(b => b.id === address.block) && <p>此版本中找不到指定块。</p>}
        {zoomLevel === 3 && page ? (
          <ExamMinefieldPanel page={page} pinned={pinned} />
        ) : ready && !pinned && page?.pulse ? (
          <TextbookPulse key={`${page.id}:${page.rev}:${page.accessEpoch}`} {...page.pulse}>
            {blocks}
          </TextbookPulse>
        ) : (
          blocks
        )}
        {zoomLevel === 0 && page && (
          <section className="tb-z0-workbench" aria-label="Z0 深度实践母工作台">
            <DisciplineWorkbenchHost
              topicTitle={page.title}
              conceptId={page.id}
              excerpt={pageExcerpt}
              artifactView={firstArtifact}
            />
          </section>
        )}
        {page && !calmShield && <PageProposals key={page.id} id={page.id} />}
        {page && (
          <Disclosure className="tb-receipt" summary={`页面版本与授权回执 · v${page.rev}`}>
            <p>
              页标识 <code>{page.id.slice(-8)}</code> · 当前版次 v{page.rev}
              {page.accessEpoch ? ` · 授权纪元 #${page.accessEpoch}` : ''}
            </p>
            <p>已授权用途：{page.purpose?.length ? page.purpose.join('、') : '仅存储（storage）'}</p>
            {lastReceipt && (
              <p>
                最近操作：{lastReceipt.category}（序号 {lastReceipt.seq} · 基于 v{lastReceipt.base}）
                {lastReceipt.rev && (
                  <>
                    {' '}
                    · <a href={link({ id, rev: lastReceipt.rev, block: lastReceipt.block })}>查看 v{lastReceipt.rev}</a>
                  </>
                )}
              </p>
            )}
            <a className="text-button" href={`/materials/records/${encodeURIComponent(page.id)}`}>
              查看完整记录与流向
            </a>
          </Disclosure>
        )}
        <SelectionAskBar {...(page?.title ? { pageTitle: page.title } : {})} {...(page ? { defaultRev: page.rev } : {})} />
      </main>
      {tocItems.length > 0 && (
        <ReadingTocRail
          items={tocItems}
          {...(blockId || address.block ? { activeId: 'tb-' + (blockId || address.block) } : {})}
          {...(aidAddress && links ? { reading: { address: aidAddress, links } } : {})}
          fontSize={fontSize}
          narrow={narrow}
          zoomLevel={zoomLevel}
          onZoomChange={setZoomLevel}
          onFontSize={setFontSize}
          onNarrowChange={setNarrow}
        />
      )}
    </div>
  );
}
