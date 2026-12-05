import { outline, blockTitle } from './outline.ts';
import { useEffect, useRef, useState } from 'react';
import { Disclosure } from '../components/Disclosure.tsx';
import { fromHash, link, type Address, type Block, type Chapter, type Edit, type Page, type Slots, type Transport } from './contract.ts';
import { TextbookPulse } from './TextbookPulse';
import { ExamMinefieldPanel } from './ExamMinefieldPanel.tsx';
import { BlockTree, BodyView, Fields, blockNames, newBodies } from './blocks.tsx';
import { ClassroomPatchBar, MasteryMirrorCard, type ClassroomParkedPatchView, type ElasticBlockView, type MasteryMirrorCardProps } from './ElasticTextbookWidgets.tsx';
import { OrbitSalienceStrip, ReadingTocRail, type OrbitPrompt, type TocHeading } from './ReadingOrbitRail.tsx';
import { SelectionAskBar } from '../ui/DeepWorkKit.tsx';
import './textbook.css';
import { useEditor } from './useEditor.ts';

type ExtendedPage = Page & {
  elastic?: { blocks?: readonly ElasticBlockView[]; preExamCalmShield?: boolean };
  parkedPatches?: readonly ClassroomParkedPatchView[];
  classroomPatches?: { l1Undo?: { undoToken: string; count: number }; parked?: readonly ClassroomParkedPatchView[] };
  masteryMirror?: MasteryMirrorCardProps['card'];
  orbitSalience?: { blockId: string; marginalExpectedForgetting: number; prompts: readonly OrbitPrompt[] };
};
const STATE_RETENTION = { steady: 0.85, decaying: 0.55, fragile: 0.25 } as const;

type Props = {
  chapters: Chapter[];
  initialPage: string;
  draftScope: string;
  transport: Transport;
  slots?: Slots;
};
export function TextbookWorkspace(props: Props) {
  const [address, locate] = useState(() => fromHash(props.initialPage));
  useEffect(() => {
    const change = () => { if (!location.hash.startsWith('#tb-')) locate(fromHash(props.initialPage)); };
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, [props.initialPage]);
  const [expanded, expand] = useState(false);
  const [query, search] = useState('');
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
        <input
          type="search"
          aria-label="查找教材页"
          placeholder="查找教材页"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
        {props.chapters.map((c) => {
          const pages = c.pages.filter((p) => (c.title + p.title).includes(query));
          return (
            pages.length > 0 && (
              <section key={c.title}>
                <h3>{c.title}</h3>
                {pages.map((p) => (
                  <a
                    key={p.id}
                    aria-current={address.id === p.id ? 'page' : undefined}
                    href={link({ id: p.id })}
                    onClick={() => expand(false)}
                  >
                    {p.title}
                  </a>
                ))}
              </section>
            )
          );
        })}
      </nav>
      <Editor
        key={JSON.stringify([props.draftScope, address.id, address.rev])}
        {...props}
        address={address}
      />
    </section>
  );
}
function Editor({ address, transport, draftScope, slots, chapters }: Props & { address: Address }) {
  const { page, draft, edit, ready, busy, pinned, conflict, lastReceipt, notice, undo, save, stage, abandon, rebase, reread } = useEditor(address, transport, draftScope);
  const { id } = address;
  const [filter, filterBy] = useState('');
  const [minefieldMode, setMinefieldMode] = useState(false);
  const [expandAll, setExpandAll] = useState(false);
  const [fontSize, setFontSize] = useState<'sm' | 'md' | 'lg'>('md');
  const [narrow, setNarrow] = useState(false);
  const [dismissedPatches, setDismissedPatches] = useState<string[]>([]);
  const container = useRef<HTMLElement>(null);
  const form = useRef<HTMLElement>(null);
  useEffect(() => {
    if (edit) form.current?.querySelector<HTMLElement>('textarea, input, select, button')?.focus();
  }, [edit?.blockId]);
  function start(change: Edit, original: Block | null) {
    container.current?.querySelectorAll<HTMLDetailsElement>('.tb-workspace details[open]').forEach((d) => {
      d.open = false;
    });
    stage(change, original);
  }
  const current = page?.blocks.find((b) => b.id === edit?.blockId);
  function describeMove(parent: string | null, before: string | null) {
    const name = (key: string) => {
      const target = page?.blocks.find((b) => b.id === key);
      return target ? blockTitle(target.body).slice(0, 24) : key;
    };
    return (
      (parent ? '移入「' + name(parent) + '」' : '页内顶层') +
      ' · ' +
      (before ? '放在「' + name(before) + '」前' : '放在同级末尾')
    );
  }
  const editable = !pinned && ready && !draft;
  const chapter = chapters.find((c) => c.pages.some((p) => p.id === id));
  const invalid =
    edit &&
    edit.kind !== 'move' &&
    edit.kind !== 'delete_block' &&
    ((edit.body.kind === 'text' && !edit.body.text.trim()) ||
      (edit.body.kind === 'formula' && !edit.body.latex.trim()));
  const ext = page as ExtendedPage | undefined;
  const elasticMap = ext?.elastic?.blocks ? new Map(ext.elastic.blocks.map((b) => [b.blockId, b])) : undefined;
  const parkedPatches = (ext?.parkedPatches ?? ext?.classroomPatches?.parked ?? []).filter((p) => !dismissedPatches.includes(p.patchId));
  const tocItems: TocHeading[] = page ? outline(page.blocks).entries.slice(0, 24).map(({ block: b, depth }) => {
    const st = page.pulse?.initial.get(b.id)?.[0]?.state;
    const retention = st && st !== 'unknown' ? STATE_RETENTION[st] : undefined;
    return { id: 'tb-' + b.id, title: blockTitle(b.body).slice(0, 36), depth, ...(retention !== undefined ? { retention } : {}) };
  }) : [];
  const blocks = page && (
    <BlockTree page={page} editable={editable} pinned={pinned} slots={slots} stage={start} expandAll={expandAll} {...(elasticMap ? { elasticBlocks: elasticMap } : {})} />
  );
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: '16px', minWidth: 0 }}>
    <main ref={container} data-ask-scope="" data-page-rev={page?.rev} style={{ maxWidth: narrow ? '680px' : undefined, fontSize: fontSize === 'sm' ? '0.92em' : fontSize === 'lg' ? '1.12em' : undefined }}>
      <header>
        <div className="tb-path">{chapter?.title ?? '个人教材'}</div>
        <h1>{page?.title ?? chapter?.pages.find((p) => p.id === id)?.title ?? '教材页'}</h1>
        {page && (
          <div className="tb-meta">
            <span>
              {pinned ? '固定版本' : '当前版本'} {page.rev}
            </span>
            <span>{page.blocks.length} 个块</span>
            {pinned && (
              <a href={link({ id, ...(address.block ? { block: address.block } : {}) })}>打开当前版</a>
            )}
          </div>
        )}
      </header>
      {page && (
        <div className="tb-tools">
          {slots?.practice?.(page)}
          <button type="button" aria-pressed={minefieldMode} onClick={() => setMinefieldMode((v) => !v)}>
            {minefieldMode ? '退出 5 秒雷区视图' : '考前 5 秒雷区视图'}
          </button>
          <button type="button" aria-pressed={expandAll} onClick={() => setExpandAll((v) => !v)}>
            {expandAll ? '恢复弹性折叠' : '全展开查表'}
          </button>
          {editable && (
            <Disclosure className="tb-popover" variant="inline" triggerClassName="tb-primary" summary="＋ 添加块">
              <div className="tb-menu">
                {Object.entries(newBodies).map(([key, body]) => (
                  <button
                    key={key}
                    onClick={() =>
                      start(
                        {
                          kind: 'insert',
                          blockId: crypto.randomUUID(),
                          parentId: null,
                          beforeId: null,
                          body,
                        },
                        null,
                      )
                    }
                  >
                    {blockNames[body.kind]}
                  </button>
                ))}
              </div>
            </Disclosure>
          )}
          <Disclosure className="tb-popover" variant="inline" summary="页内目录">
            <div className="tb-menu tb-index">
              <input
                aria-label="查找块"
                placeholder="查找块"
                value={filter}
                onChange={(e) => filterBy(e.target.value)}
              />
              {outline(page.blocks).entries.map(({ block: b, depth }) => {
                const label = blockTitle(b.body);
                return (
                  (label + b.id).includes(filter) && (
                    <a
                      key={b.id}
                      style={{ paddingInlineStart: 10 + Math.min(depth, 5) * 10 }}
                      href={link({ ...address, block: b.id })}
                      onClick={(e) => {
                        e.currentTarget.closest('details')!.open = false;
                        document.getElementById('tb-' + b.id)?.focus();
                      }}
                    >
                      {label}
                    </a>
                  )
                );
              })}
            </div>
          </Disclosure>
          {page &&
            slots?.revisions?.(page, (a) => {
              location.hash = link(a);
            })}
          {editable && undo?.rev === page.rev && (
            <button
              onClick={() => start(undo.edit, page.blocks.find((b) => b.id === undo.edit.blockId) ?? null)}
            >
              撤销上次修改
            </button>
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
                        {page.blocks
                          .filter((b) => b.parentId === current.parentId)
                          .findIndex((b) => b.id === current.id) + 1}{' '}
                        项
                      </small>
                    )}
                  </>
                ) : (
                  '此块不存在'
                )}
              </div>
            </section>
          )}
          {edit.kind === 'move' ? (
            <p>
              移动「{draft.original ? blockTitle(draft.original.body).slice(0, 24) : edit.blockId}」：
              {describeMove(edit.parentId, edit.beforeId)}
            </p>
          ) : edit.kind === 'delete_block' ? (
            <p>
              将删除块「{draft.original ? blockTitle(draft.original.body).slice(0, 24) : edit.blockId}」，保存后仍可在历史版本中查看或立即撤销。
            </p>
          ) : (
            <>
              {edit.kind === 'insert' && (
                <label>
                  块类型
                  <select
                    value={edit.body.kind}
                    onChange={(e) =>
                      stage({ ...edit, body: newBodies[e.target.value as keyof typeof newBodies] }, null)
                    }
                  >
                    {Object.entries(newBodies).map(([key, body]) => (
                      <option key={key} value={key}>
                        {blockNames[body.kind]}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <Fields body={edit.body} change={(body) => stage({ ...edit, body }, draft.original)} />
            </>
          )}
          <div className="tb-actions">
            {conflict ? (
              <button
                className="tb-primary"
                disabled={busy || (edit.kind === 'insert' ? !!current : !current)}
                onClick={rebase}
              >
                在当前版继续编辑
              </button>
            ) : (
              <button
                className="tb-primary"
                disabled={
                  !ready ||
                  busy ||
                  !!invalid ||
                  (lastReceipt?.seq === draft.seq && lastReceipt.category === '已形成提议')
                }
                onClick={save}
              >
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
      {address.block && page && !page.blocks.some((b) => b.id === address.block) && (
        <p>此版本中找不到指定块。</p>
      )}
      <MasteryMirrorCard card={ext?.masteryMirror ?? null} />
      <ClassroomPatchBar {...(ext?.classroomPatches?.l1Undo ? { l1Undo: ext.classroomPatches.l1Undo } : {})} parkedPatches={parkedPatches} preExamCalmShield={Boolean(ext?.elastic?.preExamCalmShield)} onDismissPatch={(pid) => setDismissedPatches((d) => [...d, pid])} />
      {minefieldMode && page ? (
        <ExamMinefieldPanel page={page} pinned={pinned} />
      ) : ready && !pinned && page?.pulse ? (
        <TextbookPulse key={JSON.stringify([page.id, page.rev, page.accessEpoch])} {...page.pulse}>
          {blocks}
        </TextbookPulse>
      ) : (
        blocks
      )}
      {page && <OrbitSalienceStrip blockId={ext?.orbitSalience?.blockId ?? page.blocks.at(-1)?.id ?? ''} marginalExpectedForgetting={ext?.orbitSalience?.marginalExpectedForgetting ?? 0} prompts={ext?.orbitSalience?.prompts ?? []} />}
      {page && slots?.review?.(page)}
      {lastReceipt && (
        <Disclosure className="tb-receipt" summary={`最近操作回执 · ${lastReceipt.category}`}>
          <p>
            编辑序号 {lastReceipt.seq} · 基于版本 {lastReceipt.base}
          </p>
          {lastReceipt.rev && (
            <a href={link({ id, rev: lastReceipt.rev, block: lastReceipt.block })}>
              查看回执版本 {lastReceipt.rev}
            </a>
          )}
        </Disclosure>
      )}
      {page && slots?.receipts?.(page)}
      <SelectionAskBar {...(page?.title ? { pageTitle: page.title } : {})} {...(page ? { defaultRev: page.rev } : {})} />
    </main>
    {tocItems.length > 0 && <ReadingTocRail items={tocItems} {...(address.block ? { activeId: 'tb-' + address.block } : {})} fontSize={fontSize} narrow={narrow} onFontSize={setFontSize} onNarrowChange={setNarrow} onSelect={(tid) => document.getElementById(tid)?.focus()} />}
    </div>
  );
}
