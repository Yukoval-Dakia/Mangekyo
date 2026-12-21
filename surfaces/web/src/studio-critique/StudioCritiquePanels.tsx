import { useState } from 'react';
import { api } from '../api';
import { exploreCuriosity } from '../CuriosityEcho';
import { ProcessTraceAnchorPill, type RevisionPair } from '../ui/ProcessTraceAnchorPill';
import { Button, Chip, ConnectedGroup, SurfaceCard, useLiveResource } from '../ui';
import { CARE_PAUSE_CHANGED_EVENT } from '../shell/care-pause';
import { citeToCompanionDrawer } from '../shell/AppShell';
import { openDeskLens, setPendingCompanionDraft } from '../shell/desk-lens-events';
import {
  degradedGuidance, kindMeta, lensLabel, STUDIO_KIND_OPTIONS,
  type ReaderLens, type StudioDegradedCode, type StudioProjectKind,
} from './studio-kinds';

export type StudioProjectView = {
  rev: number;
  id: string;
  title: string;
  kind?: StudioProjectKind;
  stage: 'brief' | 'spine' | 'draft';
  brief: { goal: string; audience?: string };
  spine: { thesisOrGoal: string; structureNodes: string[] } | null;
  drafts: {
    version: number;
    body: string;
    critiqueLayer?: string;
    critiqueSource?: 'llm' | 'fallback';
    annotations: { id: string; layer: string; quote: string; observation: string; promptQuestion: string }[];
  }[];
  activeLens: ReaderLens | null;
  summaryMarkdown: string;
  revisionPairs?: RevisionPair[];
  allowedNextLayers?: string[];
  latestDiff: { summary: string } | null;
};

export type ProjectEdit = {
  text: string;
  baseRev: number;
  sourceVersion?: number | undefined;
  brief: boolean;
  requestId?: string | undefined;
  saving?: boolean;
  conflict?: { after: number; submitted: string };
};

export type CreateProjectForm = {
  readonly title: string;
  readonly kind: StudioProjectKind;
  readonly goal: string;
  readonly goalTouched: boolean;
};

export type ReaderLensFeedback = {
  readonly projectId: string;
  readonly draftVersion: number;
  readonly lens: ReaderLens;
  readonly note: string;
  readonly source: 'llm' | 'fallback';
  readonly degraded: boolean;
  readonly degradedCode?: StudioDegradedCode | undefined;
  readonly degradedReason?: string | undefined;
};

export type CritiqueFeedbackMeta = {
  readonly projectId: string;
  readonly projectRev: number;
  readonly draftVersion: number;
  readonly layer: string;
  readonly source: 'llm' | 'fallback';
  readonly degraded: boolean;
  readonly degradedCode?: StudioDegradedCode | undefined;
  readonly degradedReason?: string | undefined;
};

type AutonomyView = {
  decision: { calmLabel: string };
  craftFirst: { enabled: boolean; prompt: string };
  selfCheckLens: { id: string; veiledPrompt: string }[];
  soloFlight:
    | { state: 'candidate'; blockedReason: null }
    | { state: 'blocked'; blockedReason: 'care_paused' | 'tired_night' };
};

export const LAYER_LABELS: Record<string, string> = { macro: '结构', meso: '段落', micro: '字句' };

export type CuriosityNoteView = { id: string; topic: string; excerpt: string };
export type RegionRead = { readonly phase: 'loading' | 'ready' | 'failed'; readonly hasSnapshot: boolean };

export function CuriosityNotesList({
  read, notes, hasEcho, hideStaleAlert, onRetry,
}: {
  read: RegionRead;
  notes: CuriosityNoteView[];
  hasEcho: boolean;
  hideStaleAlert: boolean;
  onRetry: () => void;
}) {
  if (!read.hasSnapshot) {
    return read.phase === 'loading' ? (
      <p role="status" className="sc-muted">正在读取好奇心抽屉…</p>
    ) : (
      <div className="sc-read-state" role="alert" data-read-state="failed">
        <span>暂时未能读取好奇心抽屉，请稍后重试。</span>
        <Button size="sm" variant="outlined" onClick={onRetry}>重试读取灵感</Button>
      </div>
    );
  }
  return (
    <>
      {read.phase === 'failed' && !hideStaleAlert && (
        <div className="sc-read-state" role="alert" data-read-state="stale">
          <span>好奇心列表暂时未能刷新，当前保留此前读取的内容（未刷新）。</span>
          <Button size="sm" variant="text" onClick={onRetry}>重试刷新灵感</Button>
        </div>
      )}
      {notes.length > 0 ? (
        notes.map(n => (
          <article key={n.id} className="sc-note">
            <strong>{n.topic}</strong>
            {n.excerpt && <p>{n.excerpt}</p>}
            <Button type="button" size="sm" variant="text" onClick={() => exploreCuriosity(n)}>
              和同伴一起探索
            </Button>
          </article>
        ))
      ) : read.phase === 'ready' && !hasEcho ? (
        <p className="sc-muted" data-empty-state="curiosity">
          好奇心抽屉还是空的，想到什么随时记下来。
        </p>
      ) : null}
    </>
  );
}

const STAGE_LABELS: Record<StudioProjectView['stage'], string> = {
  brief: '开题简报',
  spine: '已定主干',
  draft: '正文打磨',
};

function moveWrappedRadioFocus(event: React.KeyboardEvent<HTMLDivElement>) {
  if (!(event.target instanceof HTMLButtonElement)) return;
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
  const index = buttons.indexOf(event.target);
  const step = event.key === 'ArrowUp' ? -1 : event.key === 'ArrowDown' ? 1 : 0;
  const target = index < 0 || buttons.length < 2 ? undefined
    : step ? buttons[(index + step + buttons.length) % buttons.length]
      : event.key === 'Home' ? buttons[0] : event.key === 'End' ? buttons.at(-1) : undefined;
  if (!target) return;
  event.preventDefault();
  target.focus();
  target.click();
}

export function ProjectSwitcher({
  projects, activeId, edits, disabled, onSelect,
}: {
  projects: StudioProjectView[];
  activeId: string;
  edits: Map<string, ProjectEdit>;
  disabled: boolean;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="sc-project-switcher-wrap" onKeyDown={moveWrappedRadioFocus}>
      <ConnectedGroup
        ariaLabel="选择开放作品"
        className="sc-project-switcher"
        size="sm"
        roving
        value={activeId}
        options={projects.map(p => ({
          value: p.id,
          label: `${p.title} · ${kindMeta(p.kind).label}` +
            `（${edits.has(p.id) ? '未提交' : STAGE_LABELS[p.stage]}）`,
          disabled,
        }))}
        onChange={onSelect}
      />
    </div>
  );
}

function watchCarePause(reload: () => void) {
  const refresh = () => reload();
  window.addEventListener(CARE_PAUSE_CHANGED_EVENT, refresh);
  return () => window.removeEventListener(CARE_PAUSE_CHANGED_EVENT, refresh);
}

export function AutonomyPanel() {
  const { data, error, refreshing } = useLiveResource<AutonomyView>({
    fetcher: signal => {
      const zone = encodeURIComponent(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC');
      return api(`/learner/autonomy-readiness?timeZone=${zone}`, { signal, cache: 'no-store' });
    },
    pollIntervalMs: 60_000,
    refreshOnFocus: true,
    watchDeletionWatermark: true,
    keepStaleOnError: false,
    subscribe: watchCarePause,
  });
  return (
    <SurfaceCard tone="low" className="sc-panel">
      <h2 className="sc-h2">独立演练建议</h2>
      {error ? <p role="alert">暂时无法读取建议，仍可直接求助。</p>
        : !data || refreshing ? <p className="sc-muted">正在读取建议…</p>
        : data.soloFlight.state === 'blocked' ? (
          <p role="status">{data.soloFlight.blockedReason === 'care_paused'
            ? '照护已暂停，暂不安排独立演练。'
            : '夜间暂不安排独立演练，先休息吧。'}</p>
        ) : (
          <>
            <p role="status">建议采用「{data.decision.calmLabel}」。这里只提供建议，不会计时或静音同伴。</p>
            {data.craftFirst.enabled && <p className="sc-note">{data.craftFirst.prompt}</p>}
            {data.selfCheckLens.map(item => <p key={item.id} className="sc-note">{item.veiledPrompt}</p>)}
          </>
        )}
      <Button variant="tonal" size="sm" onClick={() => openDeskLens('companion')}>向同伴求助</Button>
    </SurfaceCard>
  );
}

export function DraftHistory({ project, blocked, resume }: {
  project: StudioProjectView;
  blocked: boolean;
  resume: (draft: StudioProjectView['drafts'][number]) => void;
}) {
  const [index, setIndex] = useState(project.drafts.length - 1);
  const draft = project.drafts[index];
  if (!draft) return null;
  return (
    <details className="sc-history">
      <summary>查看已保存的正文 · 共 {project.drafts.length} 版</summary>
      <div className="sc-note">
        <select
          className="sc-field"
          aria-label="已保存版本"
          value={index}
          onChange={event => setIndex(Number(event.currentTarget.value))}
        >
          {project.drafts.map((item, i) => (
            <option key={item.version} value={i}>
              正文 v{item.version}{i === project.drafts.length - 1 ? '（当前版）' : ''}
            </option>
          ))}
        </select>
        <pre className="sc-body">{draft.body}</pre>
        <span className="sc-muted">
          {blocked ? '请先处理编辑区的未交稿，再从这里接写。' : '接写只载入编辑区。提交后会新增一版，保留原文。'}
        </span>
        <Button size="sm" variant="tonal" disabled={blocked} onClick={() => resume(draft)}>
          从 v{draft.version} 接写
        </Button>
      </div>
    </details>
  );
}

export function ConflictReview({ project, edit, valid, submit, discard }: {
  project: StudioProjectView;
  edit: ProjectEdit;
  valid: boolean;
  submit: (reviewedRev: number) => void;
  discard: () => void;
}) {
  const [checked, setChecked] = useState(false);
  const draft = project.drafts.at(-1);
  const spine = project.spine;
  const meta = kindMeta(project.kind);
  const remote = draft?.body ?? (
    spine ? [spine.thesisOrGoal, ...spine.structureNodes].join('\n') : project.brief.goal
  );
  const sameStage = edit.brief === (project.stage === 'brief');
  return (
    <div className="sc-note">
      <strong>
        远端修订 {project.rev} · {draft ? `正文 v${draft.version}` : spine ? meta.remoteSpineLabel : '作品目标'}
      </strong>
      <textarea className="sc-field" readOnly rows={5} aria-label="远端内容" value={remote} />
      {sameStage
        ? <span>
            {edit.brief
              ? '请核对后再锁定主干。'
              : '可在上方合并修改。另存新版会让你的稿子成为当前稿，旧版仍保留。'}
          </span>
        : <span>作品阶段已改变。请先复制要保留的内容，再放弃本地修改。</span>}
      <label>
        <input
          type="checkbox"
          checked={checked}
          disabled={edit.saving}
          onChange={event => setChecked(event.currentTarget.checked)}
        />
        我已核对本地稿和远端修订 {project.rev}
      </label>
      <div className="sc-row">
        {sameStage && (
          <Button size="sm" disabled={!checked || edit.saving || !valid} onClick={() => submit(project.rev)}>
            {edit.brief
              ? '确认并锁定主干'
              : edit.text === edit.conflict?.submitted ? '以我的稿另存新版' : '提交合并稿'}
          </Button>
        )}
        <Button size="sm" variant="text" disabled={!checked || edit.saving} onClick={discard}>放弃本地修改</Button>
      </div>
    </div>
  );
}

export function CreateProjectFormPanel({
  form, creating, composing, canSubmit,
  onKindChange, onTitleChange, onGoalChange, onCompositionStart, onCompositionEnd, onKeyDown, onSubmit, onCancel,
}: {
  form: CreateProjectForm;
  creating: boolean;
  composing: boolean;
  canSubmit: boolean;
  onKindChange: (kind: StudioProjectKind) => void;
  onTitleChange: (title: string) => void;
  onGoalChange: (goal: string) => void;
  onCompositionStart: () => void;
  onCompositionEnd: () => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  const [extraOpen, setExtraOpen] = useState(() => !form.goal.trim());
  const meta = kindMeta(form.kind);
  const goalEmpty = !form.goal.trim();
  if (goalEmpty && !extraOpen) setExtraOpen(true);
  const showExtra = extraOpen || goalEmpty;
  const defaultLenses = [meta.lensLabels.reviewer, meta.lensLabels.layperson, meta.lensLabels.future_maintainer];

  function askCopilot() {
    const topic = form.title.trim();
    const title = topic ? `精修开题 · ${topic}` : `精修开题 · ${meta.label}`;
    const goalText = form.goal.trim();
    const excerpt = goalText ? `批改重点：${goalText}` : '';
    const draft = topic
      ? `我想打磨一件${meta.label}作品「${topic}」，先别代写，帮我理清核心论点、主干结构与批改重点。`
      : `我想新开一件${meta.label}作品，先别代写，帮我一起把想法收敛成清晰的主干结构。`;
    setPendingCompanionDraft({ title, ...(topic ? { topic } : {}), draft });
    citeToCompanionDrawer({ title, text: excerpt, ...(topic ? { topic } : {}) });
    openDeskLens('companion');
  }

  return (
    <form
      className="sc-create-form"
      aria-label="新建作品表单"
      onSubmit={event => {
        event.preventDefault();
        onSubmit();
      }}
    >
      <input
        autoFocus
        className="sc-field sc-create-prompt"
        aria-label="作品标题"
        placeholder={`贴入一句主题或草稿片段（${meta.titlePlaceholder}）`}
        value={form.title}
        disabled={creating}
        onChange={event => onTitleChange(event.currentTarget.value)}
        onCompositionStart={onCompositionStart}
        onCompositionEnd={onCompositionEnd}
        onKeyDown={onKeyDown}
      />
      <div className="sc-create-strip">
        <ConnectedGroup
          role="radiogroup"
          size="sm"
          ariaLabel="作品类型"
          className="sc-kind-group"
          value={form.kind}
          options={STUDIO_KIND_OPTIONS}
          onChange={onKindChange}
        />
        <div className="sc-create-perspective" aria-label="默认批改视角">
          <span className="sc-muted">默认视角</span>
          {defaultLenses.map(label => (
            <Chip key={label}>{label}</Chip>
          ))}
        </div>
      </div>
      <div className="sc-create-extra">
        <div className="sc-create-extra-head">
          <Button
            type="button"
            variant="text"
            size="sm"
            className="sc-create-extra-toggle"
            disabled={creating || goalEmpty}
            aria-expanded={showExtra}
            onClick={() => { if (!goalEmpty) setExtraOpen(open => !open); }}
          >
            {showExtra && !goalEmpty ? '收起批改要求' : '补充批改要求（选填）'}
          </Button>
          {!showExtra && form.goal.trim() && (
            <span className="sc-muted sc-create-extra-preview">· {form.goal.trim()}</span>
          )}
        </div>
        {showExtra && (
          <>
            <label className="sc-create-field">
              <span>作品目标</span>
              <input
                className="sc-field"
                aria-label="作品目标"
                placeholder={meta.goalPlaceholder}
                value={form.goal}
                disabled={creating}
                onChange={event => {
                  if (!extraOpen) setExtraOpen(true);
                  onGoalChange(event.currentTarget.value);
                }}
                onCompositionStart={onCompositionStart}
                onCompositionEnd={onCompositionEnd}
                onKeyDown={onKeyDown}
              />
            </label>
            {goalEmpty && (
              <p className="sc-muted">请填写作品目标，或切换作品类型使用默认目标。</p>
            )}
          </>
        )}
      </div>
      <div className="sc-row">
        <Button type="submit" size="sm" loading={creating} disabled={!canSubmit || composing}>
          确认创建并开改
        </Button>
        <Button type="button" size="sm" variant="tonal" disabled={creating} onClick={askCopilot}>
          先让 Copilot 帮我理思路
        </Button>
        <Button type="button" size="sm" variant="text" disabled={creating} onClick={onCancel}>
          取消
        </Button>
      </div>
    </form>
  );
}

export function ReaderLensNoteCard({ project, feedback, onRetry }: {
  project: StudioProjectView;
  feedback: ReaderLensFeedback;
  onRetry: (projectId: string, lens: ReaderLens) => void;
}) {
  const isLlm = feedback.source === 'llm' && !feedback.degraded;
  const guide = !isLlm ? degradedGuidance(feedback.degradedCode, feedback.degradedReason) : null;
  return (
    <article className="sc-note sc-lens-note" aria-label="读者视角追问" data-lens-source={feedback.source}>
      <div className="sc-row">
        <Chip tone={isLlm ? 'sage' : 'amber'}>{isLlm ? '模型精评' : '本地检查'}</Chip>
        <span className="sc-muted">
          {project.title} · 正文 v{feedback.draftVersion} · {lensLabel(feedback.lens, project.kind)}
        </span>
      </div>
      <p>{feedback.note}</p>
      {guide && (
        <>
          <p className="sc-muted">{guide.explanation} 本地检查仅提供通用主线追问，不替代真实模型精评。</p>
          <div className="sc-row">
            {guide.settingsAction && (
              <Button size="sm" variant="text" href={guide.settingsAction.href}>
                {guide.settingsAction.label}
              </Button>
            )}
            <Button size="sm" variant="outlined" onClick={() => onRetry(project.id, feedback.lens)}>
              {guide.retryLabel}
            </Button>
          </div>
        </>
      )}
    </article>
  );
}

export function CritiqueAnnotationsAside({
  active, latestDraft, nextLayer, canCritique, currentCritiqueLayer, canReevaluateCritique,
  effectiveCritiqueSource, matchedCritiqueMeta, onRequestCritique,
}: {
  active: StudioProjectView | null;
  latestDraft: StudioProjectView['drafts'][number] | null;
  nextLayer: string | undefined;
  canCritique: boolean;
  currentCritiqueLayer: string | undefined;
  canReevaluateCritique: boolean;
  effectiveCritiqueSource: 'llm' | 'fallback' | 'saved' | null;
  matchedCritiqueMeta: CritiqueFeedbackMeta | null;
  onRequestCritique: (projectId: string, layer: string) => void;
}) {
  const fallbackGuide = effectiveCritiqueSource === 'fallback'
    ? degradedGuidance(matchedCritiqueMeta?.degradedCode, matchedCritiqueMeta?.degradedReason)
    : null;
  return (
    <SurfaceCard as="aside" tone="low" className="sc-panel">
      <h2 className="sc-h2">红笔批注（每轮最多 3 处）</h2>
      {active && (canCritique || canReevaluateCritique) && (
        <div className="sc-row">
          {canCritique && nextLayer && (
            <Button size="sm" variant="tonal" onClick={() => onRequestCritique(active.id, nextLayer)}>
              请求{LAYER_LABELS[nextLayer]}批注
            </Button>
          )}
          {canReevaluateCritique && currentCritiqueLayer && (
            <Button size="sm" variant="outlined" onClick={() => onRequestCritique(active.id, currentCritiqueLayer)}>
              重评{LAYER_LABELS[currentCritiqueLayer] ?? ''}批注
            </Button>
          )}
        </div>
      )}
      {active?.revisionPairs?.map(({ ref, summary }) => (
        <article key={ref.noteId} className="sc-note">
          <p>{summary}</p>
          <ProcessTraceAnchorPill trace={ref} />
        </article>
      ))}
      {latestDraft?.annotations.length ? (
        <>
          {effectiveCritiqueSource === 'llm' ? (
            <div className="sc-row" data-critique-source="llm">
              <Chip tone="sage">模型精评</Chip>
              <span className="sc-muted">正文 v{latestDraft.version} · 来自已授权教学模型</span>
            </div>
          ) : fallbackGuide ? (
            <div className="sc-note sc-source-note" data-critique-source="fallback">
              <div className="sc-row">
                <Chip tone="amber">本地检查</Chip>
                <span className="sc-muted">
                  正文 v{latestDraft.version} · 仅作基础结构锚点提示，不替代模型逐句精评
                </span>
              </div>
              <p className="sc-muted">{fallbackGuide.explanation}</p>
              {fallbackGuide.settingsAction && (
                <Button size="sm" variant="text" href={fallbackGuide.settingsAction.href}>
                  {fallbackGuide.settingsAction.label}
                </Button>
              )}
            </div>
          ) : (
            <div className="sc-row" data-critique-source="saved">
              <Chip>已保存批注</Chip>
              <span className="sc-muted">正文 v{latestDraft.version}</span>
            </div>
          )}
          {latestDraft.annotations.map(note => (
            <article key={note.id} className="sc-note">
              <Chip>{LAYER_LABELS[note.layer.toLowerCase()] ?? '批注'}</Chip>
              <blockquote>{note.quote}</blockquote>
              <p>{note.observation}</p>
              <p className="sc-muted">{note.promptQuestion}</p>
            </article>
          ))}
        </>
      ) : (
        <p className="sc-muted">按「结构 → 段落 → 字句」挑出最值得先改的 3 处。</p>
      )}
    </SurfaceCard>
  );
}
