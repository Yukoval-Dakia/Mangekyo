import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, requestId } from './api';
import { Icon } from './icons';
import MathText from './math-text';
import { RefreshIcon } from './materials-v2/ProvenanceWidgets';
import { ConceptVisualStage, type BuiltinConceptVisual } from './presentation/ConceptVisualStage';
import { Disclosure } from './research';
import { citeToCompanionDrawer } from './shell/AppShell';
import { Banner, EmptyState, StudyObjectChips, StudyObjectPickerTrigger, type StudyObjectItem } from './ui';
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
  readonly conceptVisual?: BuiltinConceptVisual;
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
const MATERIAL_ONLY: readonly StudyObjectKind[] = ['material'];

function NoteEditor({
  note,
  materials,
  initialMaterialId,
  onReload,
  onCreated,
}: {
  note: OrganizerNote | null;
  materials: readonly OrganizerMaterial[];
  initialMaterialId: string | null;
  onReload: () => void;
  onCreated: (id: string) => void;
}) {
  const draftKey = 'mangekyo:note-draft:' + (note?.id ?? initialMaterialId ?? 'new');
  const [draft] = useState(() => {
    try {
      const raw = JSON.parse(sessionStorage.getItem(draftKey) ?? 'null');
      if (
        raw &&
        typeof raw.title === 'string' &&
        typeof raw.markdown === 'string' &&
        typeof raw.sourceId === 'string' &&
        Number.isInteger(raw.base) &&
        (!note || raw.title !== note.title || raw.markdown !== note.markdown || raw.sourceId !== (note.source?.id ?? ''))
      ) {
        return raw as { title: string; markdown: string; sourceId: string; base: number };
      }
    } catch {
      /* ignore */
    }
    return null;
  });
  const [title, setTitle] = useState(draft?.title ?? note?.title ?? '');
  const [markdown, setMarkdown] = useState(draft?.markdown ?? note?.markdown ?? '');
  const [sourceId, setSourceId] = useState(draft?.sourceId ?? note?.source?.id ?? initialMaterialId ?? '');
  const [expectedRev, setExpectedRev] = useState(draft?.base ?? note?.rev ?? 0);
  const [editing, setEditing] = useState(!note || Boolean(draft));
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const pending = useRef<{ payload: string; request: string } | null>(null);
  const sourceTouched = useRef(Boolean(draft));
  const materialItems = useMemo(
    () => materials.map<StudyObjectItem>(m => ({ id: m.id, kind: 'material', title: m.title })),
    [materials],
  );
  const linkedMaterial = sourceId
    ? (materialItems.find(m => m.id === sourceId) ?? { id: sourceId, kind: 'material' as const, title: '已关联材料' })
    : null;

  useEffect(() => {
    if (!editing) return;
    try {
      sessionStorage.setItem(draftKey, JSON.stringify({ title, markdown, sourceId, base: expectedRev }));
    } catch {
      /* ignore */
    }
  }, [title, markdown, sourceId, expectedRev, draftKey, editing]);
  useEffect(() => {
    if (!note && initialMaterialId && !sourceTouched.current) setSourceId(initialMaterialId);
  }, [initialMaterialId, note]);

  async function runWrite(fn: () => Promise<void>) {
    setBusy(true);
    setMessage('');
    setError('');
    try {
      await fn();
    } catch (err) {
      if (err instanceof ApiError && err.status === 409) onReload();
      setError(problemText(err));
    } finally {
      setBusy(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!title.trim() || !markdown.trim() || busy) return;
    const payload = note
      ? { id: note.id, expectedRev, title, markdown, materialId: sourceId || null }
      : { title, markdown, materialId: sourceId || null };
    const data = JSON.stringify(payload);
    const operation = pending.current?.payload === data ? pending.current.request : requestId();
    if (pending.current?.payload !== data) pending.current = { payload: data, request: operation };
    void runWrite(async () => {
      const saved = await api<SaveResult>('/organizer/notes', { method: 'POST', body: { ...payload, requestId: operation } });
      pending.current = null;
      try {
        sessionStorage.removeItem(draftKey);
      } catch {
        /* ignore */
      }
      if (note) {
        setExpectedRev(saved.rev);
        setEditing(false);
        setMessage('已保存修改。');
        onReload();
      } else {
        setMessage('已创建笔记。');
        onCreated(saved.id);
      }
    });
  }

  const restore = (version: OrganizerNoteVersion) =>
    note &&
    !busy &&
    void runWrite(async () => {
      const restored = await api<SaveResult>('/organizer/notes', {
        method: 'POST',
        body: { requestId: requestId(), id: note.id, expectedRev, restoreRev: version.rev },
      });
      setExpectedRev(restored.rev);
      setTitle(version.title);
      setMarkdown(version.markdown);
      setSourceId(version.source?.id ?? '');
      setMessage('已恢复选中的历史记录。');
      onReload();
    });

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
              <button className="text-button" type="button" disabled={busy} onClick={() => restore(v)}>
                恢复这份内容
              </button>
            )}
          </li>
        ))}
      </ol>
    </Disclosure>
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
              citeToCompanionDrawer({ title: note.title, text: note.title, currentObject: { kind: 'page', id: note.id, rev: note.rev } })
            }
          >
            问同伴
          </button>
          <button type="button" className="text-button" onClick={() => setEditing(true)}>
            编辑笔记
          </button>
        </div>
        {error && <Banner tone="danger">{error}</Banner>}
        {message && <Banner tone="sage">{message}</Banner>}
        <div className="organizer-preview">
          <MathText text={note.markdown} />
        </div>
        {note.conceptVisual?.source === 'builtin-reference' && (
          <ConceptVisualStage enhancement={note.conceptVisual} object={{ id: note.id, rev: note.rev }} />
        )}
        {history}
      </article>
    );
  }

  return (
    <section className="m3-card organizer-card organizer-editor">
      <div className="organizer-editor-heading">
        <div>
          <h2>{note ? '编辑笔记' : '新建笔记'}</h2>
          <p>{note ? '编辑后可保存新版本。' : '使用 Markdown 写下理解、疑问和摘录。'}</p>
        </div>
        {note && (
          <button className="text-button" type="button" onClick={() => setEditing(false)}>
            阅读笔记
          </button>
        )}
      </div>
      {note && note.rev !== expectedRev && (
        <Banner
          tone="sage"
          action={
            <button className="text-button" onClick={() => setExpectedRev(note.rev)}>
              已核对，以最新内容继续修改
            </button>
          }
        >
          原笔记已有更新。你的草稿仍在下面，请在历史记录里核对新内容。
        </Banner>
      )}
      <form className="organizer-editor-form" onSubmit={submit}>
        <label className="field">
          <span>标题</span>
          <input disabled={busy} maxLength={240} required value={title} onChange={e => setTitle(e.target.value)} />
        </label>
        <div className="field">
          <span>关联材料</span>
          <div className="study-actions">
            <StudyObjectPickerTrigger
              selected={linkedMaterial ? [linkedMaterial] : []}
              onChange={next => { sourceTouched.current = true; setSourceId(next[0]?.id ?? ''); }}
              allowedKinds={MATERIAL_ONLY} multiple={false}
              label={linkedMaterial?.title ?? '选择材料'}
              title="选择这份笔记关联的材料"
              extraItems={materialItems}
              disabled={busy || !materials.length}
            />
            {linkedMaterial && (
              <StudyObjectChips items={[linkedMaterial]} disabled={busy}
                onRemove={() => { sourceTouched.current = true; setSourceId(''); }} />
            )}
          </div>
        </div>
        {error && <Banner tone="danger">{error}</Banner>}
        {message && <Banner tone="sage">{message}</Banner>}
        <div className="organizer-editor-grid">
          <label className="field">
            <span>Markdown</span>
            <textarea disabled={busy} maxLength={8000} required rows={16} value={markdown} onChange={e => setMarkdown(e.target.value)} />
          </label>
          <div className="organizer-preview">
            <span>预览</span>
            {markdown.trim() ? <MathText text={markdown} /> : <p className="muted">开始写后这里会显示排版效果。</p>}
          </div>
        </div>
        <div className="organizer-editor-actions">
          <button className="primary-button" disabled={busy || !title.trim() || !markdown.trim()}>
            {busy ? '保存中…' : note ? '保存新版本' : '创建笔记'}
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
  const resource = useResource<OrganizerSnapshot>(selectedId ? `/organizer?visualNoteId=${encodeURIComponent(selectedId)}` : '/organizer');
  const [newDraft, setNewDraft] = useState(0);
  const [materialParam, setMaterialParam] = useState(query.get('material'));
  const [waitingFor, setWaitingFor] = useState<string | null>(null);
  const [status, setStatus] = useState('');
  const notes = resource.data?.notes ?? [];
  const selectedNote = notes.find(n => n.id === selectedId) ?? null;
  const unknownMaterial = materials.length > 0 && Boolean(materialParam) && !materials.some(m => m.id === materialParam);
  const initialMaterial = materials.some(m => m.id === materialParam) ? materialParam : null;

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
      {status && <Banner tone="sage">{status}</Banner>}
      {unknownMaterial && <Banner tone="danger">找不到要链接的材料。</Banner>}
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
          <NoteEditor
            key={selectedId ?? `new-${newDraft}`}
            note={selectedNote}
            materials={materials}
            initialMaterialId={initialMaterial}
            onReload={resource.reload}
            onCreated={id => {
              setSelectedId(id);
              setWaitingFor(id);
              setStatus('已创建笔记。');
              resource.reload();
            }}
          />
        )}
      </div>
    </>
  );
}
