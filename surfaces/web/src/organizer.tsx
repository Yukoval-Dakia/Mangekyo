import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, requestId } from './api';
import { Icon } from './icons';
import MathText from './math-text';
import { RefreshIcon } from './materials-v2/ProvenanceWidgets';
import { observedDeletionWatermark, subscribeDeletionWatermark } from './deletion-watermark';
import { creationDigest, keepDraft, noteDraftPrefix, openNoteDrafts, sameContent, type NoteDraft } from './organizer-drafts';
import { Disclosure } from './research';
import { citeToCompanionDrawer } from './shell/AppShell';
import { openDeskLens, setPendingCompanionDraft } from './shell/desk-lens-events';
import {
  Banner, Chip, DialogHost, EmptyState, isImeComposing, StudyObjectChips, StudyObjectPickerTrigger,
  type StudyObjectItem,
} from './ui';
import type { StudyObjectKind } from './ui/StudyObjectPicker';
import { PageTitle, ReadState, useResource } from './workspace';
import './organizer.css';

export type OrganizerMaterial = { readonly id: string; readonly title: string; readonly text: string };
export type OrganizerNoteSource = { readonly id: string; readonly title: string };
export type OrganizerNoteVersion = {
  readonly rev: number;
  readonly title: string;
  readonly markdown: string;
  readonly source: OrganizerNoteSource | null;
};
export type OrganizerNote = OrganizerNoteVersion & {
  readonly id: string;
  readonly versions: readonly OrganizerNoteVersion[];
};
type OrganizerSnapshot = { readonly notes: readonly OrganizerNote[] };
type SaveResult = { readonly id: string; readonly rev: number };

const STATUS_ERRORS: Record<number, string> = {
  400: '内容不符合要求，请检查后重试。',
  403: '链接的材料当前无法使用。',
  404: '这条记录不存在，请刷新后重试。',
  409: '这条记录已在别处更新，或同一请求已用于不同内容。请刷新后重试。',
};
const problemText = (error: unknown) => (error instanceof ApiError && STATUS_ERRORS[error.status]) || '操作暂时无法完成，请重试。';
const CREATED_STATUS = '已创建笔记。';
const DRAFT_WRITE_ERROR = '暂时无法在本标签页保留草稿，请先不要离开。';
const DRAFT_CLEAN_ERROR = '暂时无法清理本标签页的旧草稿，再次提交前请核对已有笔记。';
const MATERIAL_ONLY: readonly StudyObjectKind[] = ['material'];
const QUICK_TAGS = ['#易错点', '#概念辨析', '#解题关键'] as const;

function deriveNoteTitle(markdown: string, fallback = '速记笔记'): string {
  const firstLine = markdown
    .split(/\r?\n/)
    .map(line => line.trimStart().replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)+/, '').trim())
    .find(Boolean);
  if (!firstLine) return fallback;
  const chars = [...firstLine];
  return chars.length > 48 ? chars.slice(0, 48).join('') : firstLine;
}

function hasQuickTag(markdown: string, tag: string): boolean {
  return markdown.split(/\s+/).includes(tag);
}

function toggleQuickTag(markdown: string, tag: string): string {
  if (hasQuickTag(markdown, tag)) {
    const nextLines: string[] = [];
    for (const line of markdown.split(/\r?\n/)) {
      const tokens = line.split(/\s+/).filter(Boolean);
      if (!tokens.includes(tag)) {
        nextLines.push(line);
        continue;
      }
      const remaining = tokens.filter(token => token !== tag);
      if (remaining.length > 0) {
        const indent = line.match(/^\s*/)?.[0] ?? '';
        nextLines.push(`${indent}${remaining.join(' ')}`);
      }
    }
    return nextLines.join('\n');
  }
  const base = markdown.trimEnd();
  return base ? `${base}\n${tag}` : `${tag} `;
}

function openMnemonicCopilot(
  rawTitle: string,
  rawMarkdown: string,
  currentObject?: { kind: 'page'; id: string; rev: number },
) {
  const topic = rawTitle.trim() || deriveNoteTitle(rawMarkdown, '笔记速记');
  const title = `口诀提炼 · ${topic}`;
  const excerpt = rawMarkdown.trim().slice(0, 800);
  const draft = excerpt
    ? '请把这段笔记整理成好记、准确的 2–4 句口诀，并标出最容易记反的边界条件。'
    : `我想把「${topic}」整理成好记的口诀，请先问我最容易混淆的一步，再一起提炼。`;
  setPendingCompanionDraft({ title, topic, draft });
  citeToCompanionDrawer({
    title,
    text: excerpt || topic,
    topic,
    ...(currentObject ? { currentObject } : {}),
  });
  openDeskLens('companion');
}

type EditorProps = {
  note: OrganizerNote | null;
  materials: readonly OrganizerMaterial[];
  initialMaterialId: string | null;
  writes: Map<string, Promise<void>>;
  onEdit: () => void;
  onReload: () => void;
  onSaved: (created: string | null, cleaned: boolean) => void;
};

// Wait for the last editor of this draft to settle before opening its storage.
// Once opened, the editor keeps its identity even if the material list changes.
function NoteSlot(props: EditorProps & { onDetach: () => void }) {
  const { note, initialMaterialId, materials, writes, onDetach } = props;
  const draftKey = noteDraftPrefix + (note?.id ?? initialMaterialId ?? 'new');
  const [prior, setPrior] = useState(() => writes.get(draftKey));
  const [opened, setOpened] = useState(false);
  const ready = Boolean(note) || !initialMaterialId || materials.some(m => m.id === initialMaterialId);
  useLayoutEffect(() => {
    if (ready && !prior) setOpened(true);
  }, [ready, prior]);
  useEffect(() => {
    if (prior) void prior.then(() => setPrior(undefined));
  }, [prior]);
  if (prior) return <p role="status">正在核对上次保存的结果…</p>;
  if (!opened && !ready) {
    return (
      <section className="m3-card organizer-card">
        <p role="status">尚未找到要关联的材料。可以等待材料加载，或先写一份独立笔记。</p>
        <button type="button" className="tonal-button" onClick={onDetach}>写独立笔记</button>
      </section>
    );
  }
  return <NoteEditor {...props} draftKey={draftKey} />;
}

function NoteEditor({
  note, materials, initialMaterialId, writes, draftKey, onEdit, onReload, onSaved,
}: EditorProps & { draftKey: string }) {
  const [storage] = useState(() => openNoteDrafts(draftKey));
  const saved = {
    title: note?.title ?? '', markdown: note?.markdown ?? '',
    sourceId: note ? note.source?.id ?? '' : initialMaterialId ?? '', base: note?.rev ?? 0,
  };
  const [active, setActive] = useState(() => {
    const draft = storage.initial.active;
    return draft && (!note || !sameContent(draft, saved)) ? draft : null;
  });
  const [draftPersisted, setDraftPersisted] = useState(() => Boolean(active));
  const [kept, setKept] = useState(storage.initial.kept);
  const [creation, setCreation] = useState(storage.initial.creation);
  const retryRequest = useMemo(() => !note && active && creation && creationDigest(active) === creation.digest
    ? creation.request : undefined, [note, active, creation]);
  const [editing, setEditing] = useState(!note || Boolean(active));
  const [showMeta, setShowMeta] = useState(false);
  const [showPreview, setShowPreview] = useState(false);
  const [selection, setPreview] = useState<OrganizerNoteVersion | null>(null);
  const [resolution, setResolution] = useState<{ note: OrganizerNote; load: boolean } | null>(null);
  // A refresh replaces version objects. A confirmation belongs to the exact snapshot shown.
  const preview = selection && note?.versions.includes(selection) ? selection : null;
  const [sending, setSending] = useState(false);
  const [committedRev, setCommittedRev] = useState(0);
  const syncing = Boolean(note) && saved.base < committedRev;
  const busy = sending || syncing;
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [draftError, setDraftError] = useState('');
  const [previewError, setPreviewError] = useState('');
  function report(reason: string) {
    if (preview) setPreviewError(reason);
    else setError(reason);
  }
  const pending = useRef<{ payload: string; request: string } | null>(null);
  const writing = useRef(false);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const draft = active ?? saved;
  const dirty = !sameContent(draft, saved);
  const { title, markdown, sourceId, base: expectedRev } = draft;
  const materialItems = useMemo(
    () => materials.map<StudyObjectItem>(m => ({ id: m.id, kind: 'material', title: m.title })),
    [materials],
  );
  const linkedMaterial = sourceId
    ? (materialItems.find(m => m.id === sourceId) ?? { id: sourceId, kind: 'material' as const, title: '已关联材料' })
    : null;

  function edit(patch: Partial<NoteDraft>) {
    if (busy || writing.current) return;
    const next = { ...draft, ...patch };
    const matchesSaved = Boolean(note) && next.base === saved.base && sameContent(next, saved);
    const nextActive = matchesSaved ? null : next;
    setActive(nextActive);
    setMessage('');
    onEdit();
    if (storage.write({ active: nextActive, kept, creation })) {
      setDraftError('');
      setDraftPersisted(!matchesSaved);
    } else {
      setDraftPersisted(false);
      setDraftError(DRAFT_WRITE_ERROR);
    }
  }

  function recover(item: NoteDraft) {
    if (busy || writing.current) return;
    const remaining = kept.filter(other => other !== item);
    const next = dirty && !sameContent(draft, item) ? keepDraft(remaining, draft) : remaining;
    if (!storage.write({ active: item, kept: next })) {
      setDraftError('无法安全切换草稿，已保留当前内容。');
      return;
    }
    setKept(next);
    setActive(item);
    setEditing(true);
    setDraftError('');
    setDraftPersisted(true);
    setMessage(!sameContent(item, saved) || item.base !== saved.base ? '已找回草稿，尚未提交。' : '');
    onEdit();
  }

  async function write(version?: OrganizerNoteVersion) {
    if (busy || writing.current || (note && note.rev !== expectedRev)) return;
    if (!storage.current()) {
      setMessage('');
      report('删除记录已变化或无法核实，请刷新后再操作。');
      return;
    }
    if (version && (version !== preview || note?.rev !== expectedRev)) return;
    const copies = version && dirty ? keepDraft(kept, draft) : kept;
    // Even an edit reverted to the saved text must not resurface after a restore.
    if (version && (active || storage.initial.active) && !storage.write({ active: null, kept: copies })) {
      report('无法安全更新本标签页的草稿，已停止恢复。请取消后继续编辑。');
      return;
    }
    const completion = Promise.withResolvers<void>();
    writes.set(draftKey, completion.promise);
    writing.current = true;
    setPreviewError('');
    setSending(true);
    setMessage('');
    setError('');
    onEdit();
    try {
      const resolvedTitle = title.trim() || deriveNoteTitle(markdown);
      const fields = version
        ? { restoreRev: version.rev }
        : { title: resolvedTitle, markdown, materialId: sourceId || null };
      const payload = note ? { id: note.id, expectedRev, ...fields } : fields;
      const data = JSON.stringify(payload);
      if (!note) {
        const attempt = { request: retryRequest ?? requestId(), digest: creationDigest(draft) };
        setCreation(attempt);
        if (storage.write({ active: draft, kept, creation: attempt })) {
          setDraftError('');
          setDraftPersisted(true);
        } else {
          setDraftPersisted(false);
          setDraftError(DRAFT_WRITE_ERROR);
        }
        pending.current = { payload: data, request: attempt.request };
      } else if (pending.current?.payload !== data) {
        pending.current = { payload: data, request: requestId() };
      }
      const result = await api<SaveResult>('/organizer/notes', {
        method: 'POST', body: { ...payload, requestId: pending.current.request },
      });
      if (!storage.current()) {
        report('删除记录已变化或无法核实，请刷新核对保存结果。');
        return;
      }
      if (!result.id || result.rev !== expectedRev + 1 || (note && result.id !== note.id)) throw new Error();
      const cleaned = Boolean(version) || storage.write({ active: null, kept: copies });
      onSaved(!note && mounted.current ? result.id : null, cleaned);
      if (!mounted.current) return;
      pending.current = null;
      setKept(copies);
      setActive(null);
      setPreview(null);
      setEditing(false);
      setDraftPersisted(false);
      setDraftError(cleaned ? '' : DRAFT_CLEAN_ERROR);
      if (note) {
        setCommittedRev(result.rev);
        setMessage(cleaned ? (version ? `已将历史 #${version.rev} 恢复为第 ${result.rev} 版。` : '已保存修改。') : '');
      }
    } catch (err) {
      if (!storage.current()) {
        report('删除记录已变化或无法核实，请刷新核对保存结果。');
        return;
      }
      // The editor still owns the active draft. If rollback fails, the protected
      // copy remains in storage for reopening, not a second item in this editor.
      if (version && dirty) {
        if (storage.write({ active: draft, kept })) setDraftPersisted(true);
        else {
          setDraftPersisted(false);
          setDraftError(DRAFT_WRITE_ERROR);
        }
      }
      if (err instanceof ApiError && err.status === 409) {
        setPreview(null);
        setError(problemText(err));
        onReload();
      } else {
        report(problemText(err));
      }
    } finally {
      writes.delete(draftKey);
      completion.resolve();
      writing.current = false;
      setSending(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (markdown.trim() && !preview) void write();
  }

  const recovery = note && kept.length > 0 && (
    <details className="organizer-kept">
      <summary>找回保留的草稿（{kept.length}）</summary>
      <p>关闭标签页或永久删除任何记录后，旧草稿将失效。找回后可继续编辑，不会自动保存到笔记。{dirty && '当前修改也会保留为草稿。'}</p>
      {kept.map((item, index) => (
        <div key={index}>
          <strong>{item.title || '未命名草稿'}</strong>
          <p>基于第 {item.base} 版 · {item.sourceId ? materials.find(m => m.id === item.sourceId)?.title ?? '已关联材料' : '独立笔记'}</p>
          <p className="organizer-plain">{item.markdown}</p>
          <button type="button" className="tonal-button" disabled={busy} onClick={() => recover(item)}>找回并编辑</button>
        </div>
      ))}
    </details>
  );

  const history = note && (
    <Disclosure title="来源与历史记录">
      <p className="muted">{note.source ? `关联材料：${note.source.title}` : '独立笔记'}</p>
      <ol className="organizer-version-list">
        {[...note.versions].reverse().map(v => (
          <li key={v.rev} className={v.rev === note.rev ? 'is-current' : undefined}>
            <span>{v.rev === note.rev ? '当前' : `历史 #${v.rev}`}</span>
            <small>{v.title || '未命名笔记'}</small>
            {v.source && (
              <a className="organizer-source-link" href={`/materials/saved/${encodeURIComponent(v.source.id)}`}>
                查看材料
              </a>
            )}
            {v.rev < note.rev && (
              <button className="text-button" type="button" disabled={busy} onClick={() => {
                setPreviewError('');
                setPreview(v);
              }}>
                预览历史 #{v.rev}
              </button>
            )}
          </li>
        ))}
      </ol>
      {preview && (
        <DialogHost
          open title={`预览历史 #${preview.rev}`} onClose={() => setPreview(null)} dismissible={!busy}
          footer={
            <div className="organizer-note-actions">
              <button type="button" className="text-button" disabled={busy} onClick={() => setPreview(null)}>取消</button>
              <button
                type="button" className="primary-button"
                disabled={busy || expectedRev !== note.rev}
                onClick={() => void write(preview)}
              >
                {dirty ? '保留草稿并确认恢复' : '确认恢复'} #{preview.rev}
              </button>
            </div>
          }
        >
          <div className="organizer-history-preview">
            <h3>{preview.title}</h3>
            <p>{preview.source ? `关联材料：${preview.source.title}` : '独立笔记'}</p>
            <p className="organizer-plain">{preview.markdown}</p>
            <p>恢复后，以上标题、正文和关联材料将成为第 {note.rev + 1} 版，现有版本仍可查看。</p>
            {dirty && <p>未保存的修改将尝试留在本标签页，恢复后可从「找回保留的草稿」继续编辑。关闭标签页或永久删除任何记录后，旧草稿将失效。</p>}
            {expectedRev !== note.rev && <Banner tone="amber">笔记已有更新，请返回编辑页核对后再恢复。</Banner>}
            {previewError && <Banner tone="danger">{previewError}</Banner>}
          </div>
        </DialogHost>
      )}
    </Disclosure>
  );

  const conflict = note && note.rev !== expectedRev;
  const updateBanner = conflict && note && (
    <div className="organizer-history-preview">
      <Banner tone="amber">笔记已更新。可以继续改本地稿，核对新版后再保存。</Banner>
      <h3>最新第 {note.rev} 版 · {note.title}</h3>
      <p>{note.source?.title ?? '独立笔记'}</p>
      <p className="organizer-plain">{note.markdown}</p>
      <h3>本地稿 · {title || deriveNoteTitle(markdown)}</h3>
      <p>{linkedMaterial?.title ?? '独立笔记'}</p>
      <p className="organizer-plain">{markdown}</p>
      <div className="organizer-note-actions">
        <button type="button" className="text-button" disabled={busy}
          onClick={() => setResolution({ note, load: true })}>载入新版</button>
        <button type="button" className="tonal-button" disabled={busy}
          onClick={() => setResolution({ note, load: false })}>保留本地稿，手动合并</button>
      </div>
      {resolution?.note === note && (
        <DialogHost open title={resolution.load ? '舍弃本地修改？' : '已核对新版？'}
          onClose={() => setResolution(null)} footer={
            <div className="organizer-note-actions">
              <button type="button" className="text-button" onClick={() => setResolution(null)}>取消</button>
              <button type="button" className="primary-button" disabled={busy} onClick={() => {
                edit(resolution.load ? saved : { base: note.rev });
                setError('');
                setResolution(null);
                setEditing(true);
              }}>{resolution.load ? '舍弃修改并载入' : '已核对，继续编辑'}</button>
            </div>
          }>
          {resolution.load ? '本地稿的标题、正文和关联材料会被新版替换。'
            : '不会自动合并。请将新版需要保留的内容补入本地稿。之后保存时，草稿的标题、正文和关联材料会替代当前版本，历史仍可查看。'}
        </DialogHost>
      )}
    </div>
  );
  const draftKeptText = !draftError && draftPersisted ? '，草稿已暂留本标签页。' : '，尚未保存到笔记。';
  const draftPrefix = message === '已找回草稿，尚未提交。' ? '已找回草稿；' : '';
  const draftLabel = note ? `基于已保存第 ${expectedRev} 版` : '创建后才会保存';
  const draftBanner = dirty && !sending && !syncing && (
    <Banner tone="amber">
      {editing
        ? `${draftPrefix}本页未提交草稿（${draftLabel}）${draftKeptText}`
        : `当前展示的是已保存第 ${note?.rev} 版；${draftPrefix}本页另有未提交草稿${draftKeptText}`}
    </Banner>
  );
  const savedStatus = !sending && !error && !draftError && !dirty && (!note || note.rev === expectedRev) && (
    syncing ? (
      <Banner tone="sage">{message ? `${message} 正在同步最新内容…` : `已保存第 ${committedRev} 版，正在同步最新内容…`}</Banner>
    ) : message ? (
      <Banner tone="sage">{message}</Banner>
    ) : note && editing ? (
      <Banner tone="info">当前内容与已保存第 {note.rev} 版一致，暂无未提交修改。</Banner>
    ) : null
  );

  if (note && !editing) {
    return (
      <article className="m3-card organizer-card organizer-note-reading">
        <h2>{note.title}</h2>
        <div className="organizer-note-actions">
          <button
            type="button"
            className="primary-button"
            onClick={() =>
              citeToCompanionDrawer({
                title: note.title,
                text: note.title,
                currentObject: { kind: 'page', id: note.id, rev: note.rev },
              })
            }
          >
            问同伴
          </button>
          <button
            type="button"
            className="tonal-button"
            onClick={() => openMnemonicCopilot(
              note.title,
              note.markdown,
              { kind: 'page', id: note.id, rev: note.rev },
            )}
          >
            让 Copilot 帮我整理成口诀
          </button>
          <button type="button" className="text-button" disabled={busy} onClick={() => setEditing(true)}>
            编辑笔记
          </button>
        </div>
        {recovery}
        {updateBanner}
        {error && <Banner tone="danger">{error}</Banner>}
        {draftError && <Banner tone="danger">{draftError}</Banner>}
        {draftBanner}
        {savedStatus}
        <div className="organizer-preview">
          <MathText text={note.markdown} />
        </div>
        {history}
      </article>
    );
  }

  const derivedTitle = markdown.trim() ? deriveNoteTitle(markdown) : '';

  return (
    <section className="m3-card organizer-card organizer-editor">
      <div className="organizer-editor-heading">
        <div>
          <h2>{note ? '编辑速记' : '一句话速记'}</h2>
          <p>{note ? '改完直接保存新版本，历史版本都会保留。' : '写下一句理解、易错点或摘录，直接输入即可保存。'}</p>
        </div>
        {note && (
          <button className="text-button" type="button" disabled={busy} onClick={() => setEditing(false)}>
            阅读笔记
          </button>
        )}
      </div>
      {recovery}
      {updateBanner}
      {retryRequest && !sending && (
        <Banner tone="sage">这份草稿已尝试创建笔记，请先核对列表。原样重试会沿用上一次请求。</Banner>
      )}
      <form className="organizer-editor-form" onSubmit={submit}>
        <textarea
          className="organizer-quick-input"
          aria-label="一句话速记"
          disabled={busy}
          maxLength={8000}
          required
          rows={5}
          placeholder="写下一句理解、易错点或摘录，支持 Markdown 与公式（Ctrl/⌘+Enter 直接保存）"
          value={markdown}
          onChange={e => edit({ markdown: e.target.value })}
          onKeyDown={e => {
            if (
              !isImeComposing(e) && (e.metaKey || e.ctrlKey) && e.key === 'Enter' &&
              markdown.trim() && !preview && !busy
            ) {
              e.preventDefault();
              void write();
            }
          }}
        />
        <div className="organizer-meta-chips" role="group" aria-label="笔记快捷属性">
          {QUICK_TAGS.map(tag => (
            <Chip
              key={tag}
              selected={hasQuickTag(markdown, tag)}
              onClick={() => { if (!busy) edit({ markdown: toggleQuickTag(markdown, tag) }); }}
            >
              {tag}
            </Chip>
          ))}
          <Chip
            selected={showMeta || Boolean(title.trim())}
            onClick={() => setShowMeta(v => !v)}
          >
            {title.trim() ? `标题：${title.trim()}` : '自定义标题（选填）'}
          </Chip>
          <StudyObjectPickerTrigger
            selected={linkedMaterial ? [linkedMaterial] : []}
            onChange={next => edit({ sourceId: next[0]?.id ?? '' })}
            allowedKinds={MATERIAL_ONLY}
            multiple={false}
            label={linkedMaterial?.title ?? '关联材料'}
            title="选择这份笔记关联的材料"
            extraItems={materialItems}
            disabled={busy || !materials.length}
          />
          {linkedMaterial && (
            <StudyObjectChips
              items={[linkedMaterial]}
              disabled={busy}
              onRemove={() => edit({ sourceId: '' })}
            />
          )}
          <Chip selected={showPreview} onClick={() => setShowPreview(v => !v)}>
            排版预览
          </Chip>
        </div>
        {showMeta && (
          <label className="field organizer-meta-field">
            <span>标题（留空则自动取首句）</span>
            <input
              aria-label="笔记标题"
              disabled={busy}
              maxLength={240}
              placeholder={derivedTitle || '留空将自动从速记首句生成'}
              value={title}
              onChange={e => edit({ title: e.target.value })}
            />
          </label>
        )}
        {error && <Banner tone="danger">{error}</Banner>}
        {draftError && <Banner tone="danger">{draftError}</Banner>}
        {sending && <Banner tone="info">正在保存…</Banner>}
        {draftBanner}
        {savedStatus}
        {showPreview && (
          <div className="organizer-preview">
            <span>{dirty ? '预览（未提交草稿）' : '预览'}</span>
            {markdown.trim() ? <MathText text={markdown} /> : <p className="muted">开始写后这里会显示排版效果。</p>}
          </div>
        )}
        <div className="organizer-editor-actions">
          <button
            className="tonal-button"
            type="button"
            disabled={busy}
            onClick={() => openMnemonicCopilot(
              title,
              markdown,
              note ? { kind: 'page', id: note.id, rev: note.rev } : undefined,
            )}
          >
            让 Copilot 帮我整理成口诀
          </button>
          <button className="primary-button" type="submit" disabled={busy || conflict || !markdown.trim()}>
            {busy ? '保存中…' : note ? '保存新版本' : '直接保存'}
          </button>
        </div>
      </form>
      {history}
    </section>
  );
}

export function Organizer({
  materials,
  embedded = false,
  refreshSignal,
}: {
  section?: 'plan' | 'notes';
  materials: readonly OrganizerMaterial[];
  embedded?: boolean;
  refreshSignal?: number;
}) {
  const query = useState(() => new URLSearchParams(location.search))[0];
  const [selectedId, setSelectedId] = useState(query.get('id'));
  const resource = useResource<OrganizerSnapshot>('/organizer');
  const [newDraft, setNewDraft] = useState(0);
  const [materialParam, setMaterialParam] = useState(query.get('material'));
  const [waitingFor, setWaitingFor] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const notes = resource.data?.notes ?? [];
  const selectedNote = notes.find(n => n.id === selectedId) ?? null;
  const [writes] = useState(() => new Map<string, Promise<void>>());
  const live = useRef(false);
  useLayoutEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  useEffect(() => {
    let previous = observedDeletionWatermark();
    return subscribeDeletionWatermark(() => {
      const current = observedDeletionWatermark();
      if (current === previous) return;
      previous = current;
      setStatus('删除记录已更新。为防止已删除内容重新出现，本标签页中此前的笔记草稿和保留稿已失效。');
    });
  }, []);

  useEffect(() => {
    const url = new URL(location.href);
    if (selectedId) url.searchParams.set('id', selectedId);
    else url.searchParams.delete('id');
    if (url.searchParams.toString() !== location.search) history.replaceState(history.state, '', url);
  }, [selectedId]);
  useEffect(() => {
    if (waitingFor && notes.some(n => n.id === waitingFor)) setWaitingFor(null);
  }, [waitingFor, notes]);
  useEffect(() => {
    if (refreshSignal !== undefined) resource.reload();
  }, [refreshSignal]);

  const select = (note: string | null) => {
    setSelectedId(note);
    setStatus(prev => (prev === CREATED_STATUS ? '' : prev));
    if (note === null) setNewDraft(v => v + 1);
  };
  const reloadBtn = (
    <button className="text-button" disabled={!resource.data} onClick={resource.reload}>
      <RefreshIcon /> 刷新
    </button>
  );

  return (
    <>
      {embedded ? (
        <div className="organizer-embedded-head">
          <h2>个人笔记</h2>
          {reloadBtn}
        </div>
      ) : (
        <PageTitle title="笔记" meta="保存 Markdown，保留每一版">
          {reloadBtn}
        </PageTitle>
      )}
      <ReadState resource={resource} />
      {status && <Banner tone={status === CREATED_STATUS ? 'sage' : 'amber'}>{status}</Banner>}
      <div className="organizer-notes-layout">
        {!selectedNote ? (
          <section className="m3-card organizer-card organizer-note-list">
            <div className="organizer-list-heading">
              <h2>全部笔记</h2>
              <button className="tonal-button" onClick={() => select(null)} type="button">
                <Icon name="plus" /> 新建
              </button>
            </div>
            {notes.length ? (
              <ul>
                {notes.map(note => (
                  <li key={note.id}>
                    <a
                      aria-current={selectedId === note.id ? 'true' : undefined}
                      href={`/notes?id=${encodeURIComponent(note.id)}`}
                      onClick={e => {
                        e.preventDefault();
                        select(note.id);
                      }}
                    >
                      <strong>{note.title || '未命名笔记'}</strong>
                      <small>{note.source ? note.source.title : '独立笔记'}</small>
                    </a>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="organizer-empty-text">还没有笔记。写下第一段理解。</p>
            )}
            {materials.length > 0 && (
              <div className="organizer-material-links">
                <span>从材料开始</span>
                {materials.map(m => (
                  <button
                    key={m.id}
                    className="tonal-button organizer-material-pill"
                    type="button"
                    onClick={() => {
                      setSelectedId(null);
                      setMaterialParam(m.id);
                      setNewDraft(v => v + 1);
                      const url = new URL('/notes', location.origin);
                      url.searchParams.set('material', m.id);
                      history.replaceState(history.state, '', url);
                    }}
                  >
                    <span className="organizer-material-pill-text">{m.title}</span>
                  </button>
                ))}
              </div>
            )}
          </section>
        ) : (
          <div className="organizer-note-actions">
            <button className="text-button" type="button" onClick={() => select(null)}>
              全部笔记
            </button>
          </div>
        )}
        {resource.error || !resource.data ? (
          <section className="m3-card organizer-card">
            <ReadState resource={resource} />
          </section>
        ) : selectedId && !selectedNote && waitingFor !== selectedId ? (
          <EmptyState title="未找到这份笔记" description="它可能已被删除，或链接不属于当前学习记录。" />
        ) : selectedId && !selectedNote ? (
          <section className="m3-card organizer-card">
            <p className="muted" role="status">
              正在打开新笔记…
            </p>
          </section>
        ) : (
          <NoteSlot
            key={selectedId ?? `new-${newDraft}`}
            note={selectedNote}
            materials={materials}
            initialMaterialId={materialParam || null}
            writes={writes}
            onDetach={() => {
              const url = new URL(location.href);
              url.searchParams.delete('material');
              history.replaceState(history.state, '', url);
              setMaterialParam(null);
              setNewDraft(v => v + 1);
            }}
            onEdit={() => setStatus(prev => (prev === CREATED_STATUS ? '' : prev))}
            onReload={() => { if (live.current) resource.reload(); }}
            onSaved={(created, cleaned) => {
              if (!live.current) return;
              if (created) {
                setSelectedId(created);
                setWaitingFor(created);
              }
              setStatus(cleaned ? (created ? CREATED_STATUS : '') : '笔记已保存，但本地草稿未清理。再次提交前请核对已有笔记。');
              resource.reload();
            }}
          />
        )}
      </div>
    </>
  );
}
