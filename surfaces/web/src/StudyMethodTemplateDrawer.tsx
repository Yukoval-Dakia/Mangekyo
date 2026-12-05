import { useRef, useState } from 'react';
import { formatLearnerError, remember, remembered, requestId } from './api';
import { observedDeletionWatermark } from './deletion-watermark';
import { safeParseJson } from './shared/safe-values';
import { DialogHost } from './ui';
import {
    createStudyMethodStep, draftFromTemplate, legacyStudyMethodDrafts, MAX_STUDY_METHOD_STEP_MINUTES, MAX_STUDY_METHOD_STEPS,
    saveStudyMethod, STUDY_METHOD_STEP_META, studyMethodStepKinds, undoStudyMethod, validateStudyMethodTemplate,
    type StudyMethodDraft, type StudyMethodStep, type StudyMethodStepKind, type StudyMethodTemplate,
} from './study-method-templates-model';
import './classroom.css';

export function StudyMethodTemplateDrawer({
    templates, selected, useDefault, onSelect, onReceipt, onRefresh, onClose,
}: {
    templates: readonly StudyMethodTemplate[];
    selected: StudyMethodTemplate | undefined;
    useDefault: boolean;
    onSelect: (id: string) => void;
    onReceipt: (id: string, template: StudyMethodTemplate | null) => void;
    onRefresh: () => void;
    onClose: () => void;
}) {
    const [generation] = useState(observedDeletionWatermark);
    const [legacyDrafts] = useState(() => legacyStudyMethodDrafts(generation));
    const draftKey = `study-method-draft:${generation}`;
    const [localDraft, setDraft] = useState(() => safeParseJson<{ draft: StudyMethodDraft; baseVersion?: number }>(remembered(draftKey)));
    const draft = localDraft?.draft ?? (selected ? draftFromTemplate(selected) : undefined);
    const baseVersion = localDraft ? localDraft.baseVersion : selected?.version;
    const undoRequest = useRef<{ token: string; id: string } | undefined>(undefined);
    const [newStepKind, setNewStepKind] = useState<StudyMethodStepKind>('predict');
    const [busy, setBusy] = useState(false);
    const [status, setStatus] = useState('');
    const validation = draft && validateStudyMethodTemplate(draft);

    function storeDraft(nextDraft: StudyMethodDraft, revision?: number) {
        if (observedDeletionWatermark() !== generation) return;
        const next = { draft: nextDraft, ...(revision !== undefined ? { baseVersion: revision } : {}) };
        remember(draftKey, JSON.stringify(next));
        setDraft(next);
    }

    function edit(update: (value: StudyMethodDraft) => StudyMethodDraft) {
        if (draft) storeDraft(update(draft), baseVersion);
    }

    function selectExisting(template: StudyMethodTemplate) {
        onSelect(template.templateId);
        setDraft(null);
        remember(draftKey, null);
        setStatus('');
    }

    function createCustomFork(source: StudyMethodDraft) {
        storeDraft({ ...source, templateId: `custom_${requestId()}`, name: `${source.name}（共创版）`, author: 'co_created' });
        setStatus('已创建共创草稿。');
    }

    async function mutate(operation: () => Promise<void>) {
        if (busy || observedDeletionWatermark() !== generation) return;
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
            if (observedDeletionWatermark() !== generation) return;
            onReceipt(template.templateId, template);
            selectExisting(template);
            setStatus(`已保存 v${template.version}`);
        });
    }

    async function undo() {
        if (!selected?.undoToken) return;
        const previous = undoRequest.current;
        const id = previous?.token === selected.undoToken ? previous.id : requestId();
        undoRequest.current = { token: selected.undoToken, id };
        await mutate(async () => {
            const restored = await undoStudyMethod(selected, generation, id);
            if (observedDeletionWatermark() !== generation) return;
            onReceipt(selected.templateId, restored);
            setStatus(restored ? `已撤回至 v${restored.version}` : '已撤回模板。');
        });
    }

    function clearStepMaxMinutes(index: number) {
        edit((prev) => ({
            ...prev,
            steps: prev.steps.map((step, idx) => {
                if (idx !== index)
                    return step;
                const { maxMinutes: _removed, ...rest } = step;
                return rest;
            }),
        }));
    }
    function updateStep(index: number, patch: Partial<StudyMethodStep>) {
        edit((prev) => ({
            ...prev,
            steps: prev.steps.map((step, idx) => (idx === index ? { ...step, ...patch } : step)),
        }));
    }
    function moveStep(index: number, delta: -1 | 1) {
        edit((prev) => {
            const target = index + delta;
            if (target < 0 || target >= prev.steps.length)
                return prev;
            const nextSteps = [...prev.steps];
            const [moved] = nextSteps.splice(index, 1);
            if (!moved)
                return prev;
            nextSteps.splice(target, 0, moved);
            return { ...prev, steps: nextSteps };
        });
    }
    function removeStep(index: number) {
        edit((prev) => ({
            ...prev,
            steps: prev.steps.filter((_, idx) => idx !== index),
        }));
    }
    function addStep(kind: StudyMethodStepKind) {
        edit((prev) => {
            if (prev.steps.length >= MAX_STUDY_METHOD_STEPS)
                return prev;
            return { ...prev, steps: [...prev.steps, createStudyMethodStep(kind)] };
        });
    }

    return (
      <DialogHost open variant="side" mobileMode="bottom-sheet" className="smt-drawer" title="选择与编排课堂学法" onClose={onClose} dismissible={!busy}
        headerActions={<button type="button" className="smt-ghost-btn" disabled={busy} onClick={onRefresh}>刷新模板库</button>}
        footer={<button type="button" className="primary-button" disabled={busy || !validation?.valid} onClick={() => void save()}>保存为新版本并使用</button>}
      >
        <fieldset className="smt-editor" disabled={busy}>
          {status && <p className="smt-status-note" role="status">{status}</p>}
          <label className="smt-field">
            课堂学法
            <select value={selected?.templateId ?? (useDefault ? '' : '__pending')} onChange={event => {
                const template = templates.find(item => item.templateId === event.currentTarget.value);
                if (template) selectExisting(template);
                else { onSelect(''); setStatus('已选择服务端默认学法。'); }
            }}>
              {!selected && !useDefault && <option value="__pending" disabled>选择已确认的课堂学法</option>}
              <option value="">使用服务端默认课堂学法</option>
              {templates.map(item => <option key={item.templateId} value={item.templateId}>{item.name} · v{item.version}</option>)}
            </select>
          </label>
          <div className="smt-step-controls">
            {draft && <button type="button" className="smt-ghost-btn" onClick={() => createCustomFork(draft)}>基于当前新建共创模板</button>}
            {selected?.undoToken && <button type="button" className="smt-undo-btn" onClick={() => void undo()}>撤回当前版本</button>}
          </div>
          {legacyDrafts.length > 0 && <label className="smt-field">
            从旧版浏览器草稿共创
            <select value="" onChange={event => {
                const item = legacyDrafts.find(value => value.templateId === event.currentTarget.value);
                if (item) createCustomFork(item);
            }}>
              <option value="">选择要恢复的草稿</option>
              {legacyDrafts.map(item => <option key={item.templateId} value={item.templateId}>{item.name}</option>)}
            </select>
          </label>}
          {draft && validation && <>
          {localDraft && <p className="smt-honesty-note">正在编辑本机草稿{baseVersion ? `，基于 v${baseVersion}` : ''}。</p>}
          <section className="smt-section" aria-label="模板目标与观察要求">
            <h3>模板信息与观察要求</h3>
            <div className="smt-meta-grid">
              <label className="smt-field">
                模板名称
                <input type="text" maxLength={80} value={draft.name} onChange={(event) => edit((prev) => ({ ...prev, name: event.currentTarget.value }))} placeholder="例如：先预测 → 构反例 → 独立检查"/>
              </label>
              <label className="smt-field">
                学科标签（用顿号或逗号分隔）
                <input type="text" maxLength={120} key={`${draft.templateId}:${baseVersion ?? 'new'}`} defaultValue={draft.disciplineTags.join('、')} onChange={(event) => edit(prev => ({ ...prev, disciplineTags: event.currentTarget.value.split(/[、,，]/) }))} placeholder="例如：通用、数理推理"/>
              </label>
              <label className="smt-field smt-field--full">
                学法目标
                <textarea rows={2} maxLength={240} value={draft.goal} onChange={(event) => edit((prev) => ({ ...prev, goal: event.currentTarget.value }))} placeholder="说明这套学法想解决什么学习瓶颈…"/>
              </label>
              <label className="smt-field smt-field--full">
                课堂观察要求（每行一条）
                <textarea rows={2} maxLength={400} value={draft.observationRequirements.join('\n')} onChange={(event) => edit(prev => ({ ...prev, observationRequirements: event.currentTarget.value.split('\n') }))} placeholder="每行写一条课堂需记录的观察要点…"/>
              </label>
            </div>
          </section>

          {!validation.valid && (<div className="smt-validation-box" role="alert">
              <strong>保存前需修正以下校验问题：</strong>
              <ul>
                {validation.errors.map((err, idx) => (<li key={idx}>{err}</li>))}
              </ul>
              {validation.teachCompanionViolation && (<p>
                  可在下方「步骤编排」中选择「独立迁移检验」原语补上这一步。
                </p>)}
            </div>)}

          <section className="smt-section" aria-label="受控步骤编排">
            <div className="smt-section-head">
              <h3>步骤编排（仅支持 10 种受控学法原语）</h3>
              <span className="smt-count-pill">共 {draft.steps.length} 步</span>
            </div>

            <div className="smt-add-row">
              <label className="smt-add-select-label">
                <span className="visually-hidden">选择要添加的步骤原语</span>
                <select value={newStepKind} onChange={(event) => setNewStepKind(event.currentTarget.value as StudyMethodStepKind)}>
                  {studyMethodStepKinds.map((kind) => (<option key={kind} value={kind}>
                      {STUDY_METHOD_STEP_META[kind].label}（{kind}）
                    </option>))}
                </select>
              </label>
              <button type="button" className="smt-add-btn" disabled={draft.steps.length >= MAX_STUDY_METHOD_STEPS} onClick={() => addStep(newStepKind)}>
                + 添加步骤
              </button>
            </div>

            <ol className="smt-steps-list">
              {draft.steps.map((step, index) => (<li key={step.stepId} className="smt-step-item">
                  <div className="smt-step-head">
                    <span className="smt-step-index">第 {index + 1} 步</span>
                    <select aria-label={`第 ${index + 1} 步原语类型`} className="smt-step-kind-select" value={step.kind} onChange={(event) => {
                const kind = event.currentTarget.value as StudyMethodStepKind;
                const meta = STUDY_METHOD_STEP_META[kind];
                updateStep(index, {
                    kind,
                    blocksSpoiler: meta.defaultBlocksSpoiler,
                    observationRequired: meta.defaultObservationRequired,
                });
            }}>
                      {studyMethodStepKinds.map((kind) => (<option key={kind} value={kind}>
                          {STUDY_METHOD_STEP_META[kind].label}
                        </option>))}
                    </select>
                    <div className="smt-step-controls" role="group" aria-label={`第 ${index + 1} 步顺序与删除操作`}>
                      <button type="button" className="smt-step-ctrl-btn" disabled={index === 0} aria-label={`上移第 ${index + 1} 步`} onClick={() => moveStep(index, -1)}>
                        上移
                      </button>
                      <button type="button" className="smt-step-ctrl-btn" disabled={index === draft.steps.length - 1} aria-label={`下移第 ${index + 1} 步`} onClick={() => moveStep(index, 1)}>
                        下移
                      </button>
                      <button type="button" className="smt-step-ctrl-btn is-danger" disabled={draft.steps.length <= 1} aria-label={`删除第 ${index + 1} 步`} onClick={() => removeStep(index)}>
                        删除
                      </button>
                    </div>
                  </div>

                  <div className="smt-step-fields">
                    <label className="smt-field">
                      步骤标题
                      <input type="text" maxLength={80} value={step.title} onChange={(event) => updateStep(index, { title: event.currentTarget.value })}/>
                    </label>
                    <label className="smt-field smt-field--minutes">
                      时长上限（分钟）
                      <input type="number" min={1} max={MAX_STUDY_METHOD_STEP_MINUTES} value={step.maxMinutes ?? ''} onChange={(event) => {
                const raw = event.currentTarget.value;
                if (!raw) {
                    clearStepMaxMinutes(index);
                    return;
                }
                const num = Number(raw);
                if (Number.isFinite(num) && num >= 1 && num <= MAX_STUDY_METHOD_STEP_MINUTES) {
                    updateStep(index, { maxMinutes: Math.round(num) });
                }
            }}/>
                    </label>
                    <label className="smt-field smt-field--full">
                      引导提示语（受控文案）
                      <input type="text" maxLength={200} value={step.promptHint} onChange={(event) => updateStep(index, { promptHint: event.currentTarget.value })}/>
                    </label>
                  </div>

                  <div className="smt-step-toggles">
                    <label className="smt-checkbox">
                      <input type="checkbox" checked={step.observationRequired} onChange={(event) => updateStep(index, { observationRequired: event.currentTarget.checked })}/>
                      <span>需要记录学习观察（observationRequired）</span>
                    </label>
                    <label className="smt-checkbox">
                      <input type="checkbox" checked={step.blocksSpoiler} onChange={(event) => updateStep(index, { blocksSpoiler: event.currentTarget.checked })}/>
                      <span>开启防剧透守卫（blocksSpoiler）</span>
                    </label>
                  </div>
                </li>))}
            </ol>
          </section>
          </>}
        </fieldset>
      </DialogHost>
    );
}
