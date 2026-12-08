import { useRef, useState } from 'react';
import { formatLearnerError, remember, remembered, requestId } from './api';
import { observedDeletionWatermark } from './deletion-watermark';
import { safeParseJson } from './shared/safe-values';
import { Banner, Button, Chip, DialogHost } from './ui';
import {
  createStudyMethodStep, draftFromTemplate, MAX_STUDY_METHOD_STEP_MINUTES, MAX_STUDY_METHOD_STEPS,
  saveStudyMethod, STUDY_METHOD_STEP_META, studyMethodStepKinds, undoStudyMethod, validateStudyMethodTemplate,
  type StudyMethodDraft, type StudyMethodStep, type StudyMethodStepKind, type StudyMethodTemplate,
} from './study-method-templates-model';
import './classroom.css';

type StepPatch = Partial<Omit<StudyMethodStep, 'maxMinutes'>> & { maxMinutes?: number | null };

function StepCard({
  step, index, total, onUpdate, onMove, onDelete,
}: {
  step: StudyMethodStep; index: number; total: number;
  onUpdate: (patch: StepPatch) => void; onMove: (delta: -1 | 1) => void; onDelete: () => void;
}) {
  return (
    <li className="smt-step-item">
      <div className="smt-step-head">
        <Chip tone="sage">第 {index + 1} 步</Chip>
        <select aria-label={`第 ${index + 1} 步原语类型`} className="smt-step-kind-select" value={step.kind} onChange={e => {
          const kind = e.currentTarget.value as StudyMethodStepKind;
          const { blocksSpoiler, observationRequired } = STUDY_METHOD_STEP_META[kind];
          onUpdate({ kind, blocksSpoiler, observationRequired });
        }}>
          {studyMethodStepKinds.map(kind => <option key={kind} value={kind}>{STUDY_METHOD_STEP_META[kind].label}</option>)}
        </select>
        <div className="smt-step-controls" role="group" aria-label={`第 ${index + 1} 步顺序与删除操作`}>
          <Button variant="text" size="sm" disabled={index === 0} aria-label={`上移第 ${index + 1} 步`} onClick={() => onMove(-1)}>上移</Button>
          <Button variant="text" size="sm" disabled={index === total - 1} aria-label={`下移第 ${index + 1} 步`} onClick={() => onMove(1)}>下移</Button>
          <Button variant="danger" size="sm" disabled={total <= 1} aria-label={`删除第 ${index + 1} 步`} onClick={onDelete}>删除</Button>
        </div>
      </div>
      <div className="smt-step-fields">
        <label className="smt-field">
          步骤标题
          <input type="text" maxLength={80} value={step.title} onChange={e => onUpdate({ title: e.currentTarget.value })} />
        </label>
        <label className="smt-field">
          时长上限（分钟）
          <input type="number" min={1} max={MAX_STUDY_METHOD_STEP_MINUTES} value={step.maxMinutes ?? ''} onChange={e => {
            const raw = e.currentTarget.value;
            if (!raw) return onUpdate({ maxMinutes: null });
            const num = Number(raw);
            if (Number.isFinite(num) && num >= 1 && num <= MAX_STUDY_METHOD_STEP_MINUTES) onUpdate({ maxMinutes: Math.round(num) });
          }} />
        </label>
        <label className="smt-field smt-field--full">
          引导提示语（受控文案）
          <input type="text" maxLength={200} value={step.promptHint} onChange={e => onUpdate({ promptHint: e.currentTarget.value })} />
        </label>
      </div>
      <div className="smt-step-toggles">
        <label className="smt-checkbox">
          <input type="checkbox" checked={step.observationRequired} onChange={e => onUpdate({ observationRequired: e.currentTarget.checked })} />
          <span>需要记录学习观察（observationRequired）</span>
        </label>
        <label className="smt-checkbox">
          <input type="checkbox" checked={step.blocksSpoiler} onChange={e => onUpdate({ blocksSpoiler: e.currentTarget.checked })} />
          <span>开启防剧透守卫（blocksSpoiler）</span>
        </label>
      </div>
    </li>
  );
}

export function StudyMethodTemplateDrawer({
  templates, selected, useDefault, onSelect, onReceipt, onRefresh, onClose,
}: {
  templates: readonly StudyMethodTemplate[]; selected: StudyMethodTemplate | undefined; useDefault: boolean;
  onSelect: (id: string) => void; onReceipt: (id: string, template: StudyMethodTemplate | null) => void;
  onRefresh: () => void; onClose: () => void;
}) {
  const [generation] = useState(observedDeletionWatermark);
  const draftKey = `study-method-draft:${generation}`;
  const [localDraft, setDraft] = useState(() => safeParseJson<{ draft: StudyMethodDraft; baseVersion?: number }>(remembered(draftKey)));
  const draft = localDraft?.draft ?? (selected ? draftFromTemplate(selected) : undefined);
  const baseVersion = localDraft ? localDraft.baseVersion : selected?.version;
  const undoRequest = useRef<{ token: string; id: string } | undefined>(undefined);
  const [newStepKind, setNewStepKind] = useState<StudyMethodStepKind>('predict');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const validation = draft && validateStudyMethodTemplate(draft);
  const isStale = () => observedDeletionWatermark() !== generation;

  function storeDraft(nextDraft: StudyMethodDraft, revision?: number) {
    if (isStale()) return;
    const next = { draft: nextDraft, ...(revision !== undefined ? { baseVersion: revision } : {}) };
    remember(draftKey, JSON.stringify(next));
    setDraft(next);
  }
  const edit = (update: (value: StudyMethodDraft) => StudyMethodDraft) => {
    if (draft) storeDraft(update(draft), baseVersion);
  };
  function selectExisting(template: StudyMethodTemplate) {
    onSelect(template.templateId);
    setDraft(null);
    remember(draftKey, null);
    setStatus('');
  }
  async function mutate(operation: () => Promise<void>) {
    if (busy || isStale()) return;
    setBusy(true);
    setStatus('');
    try { await operation(); }
    catch (error) { setStatus(formatLearnerError(error, '操作结果待核对，请刷新模板库。')); }
    finally { setBusy(false); }
  }
  async function save() {
    if (!draft || !validation?.valid) return;
    await mutate(async () => {
      const template = await saveStudyMethod(draft, baseVersion, generation);
      if (isStale()) return;
      onReceipt(template.templateId, template);
      selectExisting(template);
      setStatus(`已保存 v${template.version}`);
    });
  }
  async function undo() {
    if (!selected?.undoToken) return;
    const id = undoRequest.current?.token === selected.undoToken ? undoRequest.current.id : requestId();
    undoRequest.current = { token: selected.undoToken, id };
    await mutate(async () => {
      const restored = await undoStudyMethod(selected, generation, id);
      if (isStale()) return;
      onReceipt(selected.templateId, restored);
      setStatus(restored ? `已撤回至 v${restored.version}` : '已撤回模板。');
    });
  }

  return (
    <DialogHost
      open variant="side" mobileMode="bottom-sheet" className="smt-drawer" title="选择与编排课堂学法" onClose={onClose} dismissible={!busy}
      headerActions={<Button variant="text" size="sm" disabled={busy} onClick={onRefresh}>刷新模板库</Button>}
      footer={<Button variant="filled" size="sm" disabled={busy || !validation?.valid} onClick={() => void save()}>保存为新版本并使用</Button>}
    >
      <fieldset className="smt-editor" disabled={busy}>
        {status && <p className="smt-status-note" role="status">{status}</p>}
        <label className="smt-field">
          课堂学法
          <select value={selected?.templateId ?? (useDefault ? '' : '__pending')} onChange={e => {
            const template = templates.find(item => item.templateId === e.currentTarget.value);
            if (template) selectExisting(template);
            else {
              onSelect('');
              setStatus('已选择服务端默认学法。');
            }
          }}>
            {!selected && !useDefault && <option value="__pending" disabled>选择已确认的课堂学法</option>}
            <option value="">使用服务端默认课堂学法</option>
            {templates.map(item => <option key={item.templateId} value={item.templateId}>{item.name} · v{item.version}</option>)}
          </select>
        </label>
        <div className="smt-step-controls">
          {draft && (
            <Button variant="tonal" size="sm" onClick={() => {
              storeDraft({ ...draft, templateId: `custom_${requestId()}`, name: `${draft.name}（共创版）`, author: 'co_created' });
              setStatus('已创建共创草稿。');
            }}>基于当前新建共创模板</Button>
          )}
          {selected?.undoToken && <Button variant="text" size="sm" onClick={() => void undo()}>撤回当前版本</Button>}
        </div>
        {draft && validation && (
          <>
            {localDraft && <p className="smt-honesty-note">正在编辑本机草稿{baseVersion ? `，基于 v${baseVersion}` : ''}。</p>}
            <section className="smt-section" aria-label="模板目标与观察要求">
              <h3>模板信息与观察要求</h3>
              <div className="smt-meta-grid">
                <label className="smt-field">
                  模板名称
                  <input type="text" maxLength={80} value={draft.name}
                    onChange={e => edit(p => ({ ...p, name: e.currentTarget.value }))} placeholder="例如：先预测 → 构反例 → 独立检查" />
                </label>
                <label className="smt-field">
                  学科标签（用顿号或逗号分隔）
                  <input type="text" maxLength={120} key={`${draft.templateId}:${baseVersion ?? 'new'}`} defaultValue={draft.disciplineTags.join('、')}
                    onChange={e => edit(p => ({ ...p, disciplineTags: e.currentTarget.value.split(/[、,，]/) }))} placeholder="例如：通用、数理推理" />
                </label>
                <label className="smt-field smt-field--full">
                  学法目标
                  <textarea rows={2} maxLength={240} value={draft.goal}
                    onChange={e => edit(p => ({ ...p, goal: e.currentTarget.value }))} placeholder="说明这套学法想解决什么学习瓶颈…" />
                </label>
                <label className="smt-field smt-field--full">
                  课堂观察要求（每行一条）
                  <textarea rows={2} maxLength={400} value={draft.observationRequirements.join('\n')}
                    onChange={e => edit(p => ({ ...p, observationRequirements: e.currentTarget.value.split('\n') }))} placeholder="每行写一条课堂需记录的观察要点…" />
                </label>
              </div>
            </section>
            {!validation.valid && (
              <Banner tone="danger">
                <strong>保存前需修正以下校验问题：</strong>
                <ul className="smt-validation-list">{validation.errors.map((err, idx) => <li key={idx}>{err}</li>)}</ul>
                {validation.teachCompanionViolation && <p>可在下方「步骤编排」中选择「独立迁移检验」原语补上这一步。</p>}
              </Banner>
            )}
            <section className="smt-section" aria-label="受控步骤编排">
              <div className="smt-section-head">
                <h3>步骤编排（仅支持 10 种受控学法原语）</h3>
                <Chip tone="neutral">共 {draft.steps.length} 步</Chip>
              </div>
              <div className="smt-add-row">
                <label className="smt-add-select-label">
                  <span className="visually-hidden">选择要添加的步骤原语</span>
                  <select value={newStepKind} onChange={e => setNewStepKind(e.currentTarget.value as StudyMethodStepKind)}>
                    {studyMethodStepKinds.map(kind => <option key={kind} value={kind}>{STUDY_METHOD_STEP_META[kind].label}（{kind}）</option>)}
                  </select>
                </label>
                <Button variant="tonal" size="sm" disabled={draft.steps.length >= MAX_STUDY_METHOD_STEPS}
                  onClick={() => edit(p => (p.steps.length >= MAX_STUDY_METHOD_STEPS ? p : { ...p, steps: [...p.steps, createStudyMethodStep(newStepKind)] }))}>
                  + 添加步骤
                </Button>
              </div>
              <ol className="smt-steps-list">
                {draft.steps.map((step, index) => (
                  <StepCard
                    key={step.stepId} step={step} index={index} total={draft.steps.length}
                    onUpdate={patch => edit(prev => ({
                      ...prev,
                      steps: prev.steps.map((s, idx) => {
                        if (idx !== index) return s;
                        const { maxMinutes, ...restPatch } = patch;
                        const { maxMinutes: _old, ...baseStep } = s;
                        const nextMax = maxMinutes === null ? undefined : maxMinutes ?? s.maxMinutes;
                        return { ...baseStep, ...restPatch, ...(nextMax !== undefined ? { maxMinutes: nextMax } : {}) };
                      }),
                    }))}
                    onMove={delta => edit(prev => {
                      const target = index + delta;
                      if (target < 0 || target >= prev.steps.length) return prev;
                      const steps = [...prev.steps];
                      [steps[index], steps[target]] = [steps[target]!, steps[index]!];
                      return { ...prev, steps };
                    })}
                    onDelete={() => edit(prev => ({ ...prev, steps: prev.steps.filter((_, idx) => idx !== index) }))}
                  />
                ))}
              </ol>
            </section>
          </>
        )}
      </fieldset>
    </DialogHost>
  );
}
