import { lazy, Suspense, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, type DiscoveredModel, type DiscoverModelsResponse, type ModelCapabilities, type Settings } from './api';
import { CloudTtsSettings } from './CloudTtsSettings';
import { Icon } from './icons';
import { McpToolPicker } from './mcp-tool-picker';
import { taskDescriptions, taskLabels, type ModelTask } from './model-route';
import { writeStoredVisualMode } from './presentation/visual-mode';
import {
  allEnabledModels,
  DEFAULT_CAPS,
  draftFromSettings,
  effortChoicesFor,
  formatEffortOption,
  formatTokenCount,
  modelTargets,
  newLocalId,
  newMcpServer,
  newVendor,
  parseAllowedTools,
  remoteReasoningLevelsFor,
  sameEndpoint,
  settingsPayload,
  tokenConfigured,
  validateSettingsDraft,
  VENDOR_PRESETS,
  vendorKeyConfigured,
  withUpdatedVendors,
  type McpDraft,
  type SettingsDraft,
  type VendorDraft,
  type VendorModelDraft,
} from './settings-draft';
import { useUpdates } from './shell/update-signal';
import { Banner, Button, Chip, Disclosure, isImeComposing } from './ui';
import { PdfReturnShortcutSettings } from './workbook-v2/PdfExportReturnControls-settings';
import { loadWorkspaceProviders, updateWorkspaceProvider, type WorkspaceProvider } from './workspace-access';
import './settings.css';

export const SETTINGS_SAVED_EVENT = 'mangekyo:settings-saved';

const NotionSettings = lazy(() => import('./notion-settings').then(m => ({ default: m.NotionSettings })));
const SECTIONS = [
  { id: 'models', label: '模型配置', icon: 'activity' },
  { id: 'tts', label: '云端语音', icon: 'today' },
  { id: 'vendors', label: '供应商', icon: 'chat' },
  { id: 'search', label: '联网搜索', icon: 'search' },
  { id: 'tools', label: '连接器', icon: 'settings' },
  { id: 'pdf', label: 'iPad 快捷指令', icon: 'settings' },
] as const;

type SettingsSection = (typeof SECTIONS)[number]['id'];
type EndpointId = Pick<WorkspaceProvider, 'id' | 'model' | 'baseUrl' | 'protocol'>;
type AccessState = {
  providers?: WorkspaceProvider[] | undefined;
  attempt: number;
  error: string;
  busy: boolean;
  confirm?: WorkspaceProvider | undefined;
};

const matchesRecipient = (a: EndpointId, b: EndpointId) =>
  b.id === a.id && b.model.trim() === a.model.trim() && sameEndpoint(b.baseUrl, a.baseUrl) && b.protocol === a.protocol;

function patchRecord<K extends string>(record: Partial<Record<K, string>> | undefined, key: K, value: string): Partial<Record<K, string>> {
  const next: Partial<Record<K, string>> = { ...record };
  if (value) next[key] = value;
  else delete next[key];
  return next;
}

const SectionHeading = ({ id, title, help, action }: { id: string; title: string; help: string; action?: ReactNode }) => (
  <div className="settings-section-heading">
    <div>
      <h3 id={id}>{title}</h3>
      <p className="field-help">{help}</p>
    </div>
    {action}
  </div>
);

const SmartHint = ({ text, actionLabel, onAction }: { text: ReactNode; actionLabel: string; onAction: () => void }) => (
  <div className="settings-smart-hint">
    <span>{text}</span>
    <Button variant="tonal" size="sm" onClick={onAction}>
      {actionLabel}
    </Button>
  </div>
);

function ExpandableCard(p: {
  inactive?: boolean;
  head: ReactNode;
  badges?: ReactNode;
  open: boolean;
  closedLabel: string;
  disabled: boolean;
  onToggle: () => void;
  removeLabel?: string | undefined;
  onRemove?: (() => void) | undefined;
  children: ReactNode;
}) {
  return (
    <div className={`settings-card${p.inactive ? ' inactive' : ''}`}>
      <div className="settings-card-head">
        {p.head}
        <div className="settings-card-actions">
          {p.badges}
          <Button variant="text" size="sm" aria-expanded={p.open} disabled={p.disabled} onClick={p.onToggle}>
            {p.open ? '收起' : p.closedLabel}
          </Button>
        </div>
      </div>
      <div className="m3e-collapse" data-open={p.open} inert={!p.open}>
        <div className="m3e-collapse-inner">
          <div className="settings-card-body">
            {p.children}
            {p.removeLabel && p.onRemove && (
              <Button variant="danger" size="sm" disabled={p.disabled} onClick={p.onRemove}>
                {p.removeLabel}
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

function SecretField(p: {
  label: string;
  removeLabel: string;
  maxLength: number;
  value: string;
  placeholder: string;
  disabled: boolean;
  configured: boolean;
  markedRemove: boolean;
  allowReveal?: boolean;
  describedBy?: string;
  onChange: (v: string) => void;
  onToggleRemove: () => void;
  extra?: ReactNode;
}) {
  const [revealed, setRevealed] = useState(false);
  return (
    <>
      <label className="field">
        <span>{p.label}</span>
        <div className="settings-secret-row">
          <input
            type={p.allowReveal && revealed ? 'text' : 'password'}
            maxLength={p.maxLength}
            autoComplete="new-password"
            aria-describedby={p.describedBy}
            value={p.value}
            disabled={p.disabled || p.markedRemove}
            placeholder={p.placeholder}
            onChange={e => p.onChange(e.target.value)}
          />
          {p.allowReveal && p.value.length > 0 && (
            <Button variant="text" size="sm" onClick={() => setRevealed(v => !v)}>
              {revealed ? '隐藏' : '显示'}
            </Button>
          )}
        </div>
      </label>
      {p.extra}
      {(p.configured || p.markedRemove) && (
        <Button variant="text" size="sm" disabled={p.disabled} onClick={p.onToggleRemove}>
          {p.markedRemove ? `保留已有${p.removeLabel}` : `移除已有${p.removeLabel}`}
        </Button>
      )}
    </>
  );
}

const VendorModelOptions = ({ draft }: { draft: SettingsDraft }) =>
  draft.vendors
    .filter(v => v.models.length > 0)
    .map(vendor => (
      <optgroup key={vendor.id} label={vendor.name || '自定义供应商'}>
        {vendor.models.map(m => (
          <option key={m.id} value={m.id}>
            {m.model}
            {m.capabilities ? `（${formatTokenCount(m.capabilities.contextWindow)}）` : ''}
          </option>
        ))}
      </optgroup>
    ));

function ReasoningSelect({ item, disabled, onChange }: { item: VendorModelDraft; disabled: boolean; onChange: (v: string) => void }) {
  const info = remoteReasoningLevelsFor(item);
  return (
    <select
      value={info.supported ? item.reasoningEffort : 'default'}
      disabled={disabled || !info.supported}
      onChange={e => onChange(e.target.value)}
    >
      {!info.supported ? (
        <option value="default">该模型无可选思考档位</option>
      ) : (
        effortChoicesFor(item).map(e => (
          <option key={e} value={e}>
            {formatEffortOption(e)}
          </option>
        ))
      )}
    </select>
  );
}

function ModelBadges({ model, detailed = false, suffix }: { model: VendorModelDraft; detailed?: boolean; suffix?: ReactNode }) {
  const caps = model.capabilities;
  if (!caps) return null;
  const content = (
    <>
      <Chip tone="sage">
        {formatTokenCount(caps.contextWindow)}
        {detailed ? '' : ' 上下文'}
      </Chip>
      <Chip>{formatTokenCount(caps.maxOutputTokens)} 输出</Chip>
      {caps.supportsVision && <Chip>视觉</Chip>}
      {caps.supportsReasoning && <Chip>{detailed ? '思考' : '深度思考'}</Chip>}
      {!detailed && caps.supportsTools && <Chip>工具</Chip>}
      {caps.reasoningLevels?.length ? (
        <span className="settings-cap-source">
          {detailed ? '档位：' : `${caps.source === 'endpoint' ? '远程档位' : '支持档位'}：`}
          {caps.reasoningLevels.join(detailed ? '/' : ' / ')}
        </span>
      ) : null}
      {detailed && caps.source && (
        <span className="settings-cap-source">
          {caps.source === 'endpoint' ? '自动同步' : caps.source === 'manual' ? '已微调' : '标准目录'}
        </span>
      )}
      {suffix}
    </>
  );
  return detailed ? (
    content
  ) : (
    <div className="settings-cap-badges" aria-label="默认模型能力">
      {content}
    </div>
  );
}

export function SettingsDialog({
  onClose,
  onSave,
  onOpenResearch,
}: {
  onOpenResearch: () => void;
  onClose: () => void;
  onSave: (settings: Settings) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const discardFocusRef = useRef<HTMLButtonElement>(null);
  const pane = useRef<HTMLDivElement>(null);
  const updates = useUpdates();
  const [draft, setDraft] = useState<SettingsDraft>();
  const [original, setOriginal] = useState<SettingsDraft>();
  const [editing, setEditing] = useState<{ vendor?: string | undefined; tool?: string | undefined }>({});
  const [section, setSection] = useState<SettingsSection>('models');
  const [load, setLoad] = useState({ attempt: 0, failed: false });
  const [confirmDiscard, setConfirmDiscard] = useState<() => void>();
  const [saving, setSaving] = useState(false);
  const [access, setAccess] = useState<AccessState>({ attempt: 0, error: '', busy: false });
  const [approvedDraft, setApprovedDraft] = useState<SettingsDraft>();
  const [error, setError] = useState('');

  const dirty = useMemo(() => Boolean(draft && original && JSON.stringify(draft) !== JSON.stringify(original)), [draft, original]);
  const patchAccess = (p: Partial<AccessState>) => setAccess(prev => ({ ...prev, ...p }));
  const changeSection = (next: SettingsSection) => {
    setSection(next);
    pane.current?.scrollTo(0, 0);
  };
  const leave = (action: () => void) => {
    if (saving) return;
    if (dirty) setConfirmDiscard(() => action);
    else action();
  };
  const close = () => {
    dialog.current?.close();
    onClose();
  };

  useEffect(() => dialog.current?.showModal(), []);
  useEffect(() => {
    if (confirmDiscard) discardFocusRef.current?.focus();
  }, [confirmDiscard]);

  useEffect(() => {
    const controller = new AbortController();
    api<Settings>('/settings', { signal: controller.signal })
      .then(result => {
        if (controller.signal.aborted) return;
        const initial = draftFromSettings(result);
        setDraft(initial);
        setOriginal(initial);
        const first = initial.vendors[0];
        if (first && (!first.baseUrl.trim() || !first.models.length)) {
          setSection('vendors');
          setEditing({ vendor: first.id });
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setLoad(prev => ({ ...prev, failed: true }));
      });
    return () => controller.abort();
  }, [load.attempt]);

  useEffect(() => {
    const controller = new AbortController();
    patchAccess({ error: '', providers: undefined });
    loadWorkspaceProviders(controller.signal)
      .then(res => !controller.signal.aborted && patchAccess({ providers: res.providers }))
      .catch(() => !controller.signal.aborted && patchAccess({ error: '暂时读不到模型访问状态。' }));
    return () => controller.abort();
  }, [access.attempt]);

  async function changeProviderAccess(provider: WorkspaceProvider) {
    if (access.busy || saving) return;
    patchAccess({ busy: true, error: '' });
    try {
      const fresh = await loadWorkspaceProviders();
      const current = fresh.providers.find(item => matchesRecipient(provider, item));
      if (!current || current.authorized !== provider.authorized) {
        patchAccess({ providers: fresh.providers, confirm: undefined, error: '模型访问状态已更新，请核对后再试。' });
        return;
      }
      const result = await updateWorkspaceProvider(current, !current.authorized);
      patchAccess({ providers: result.providers, confirm: undefined });
    } catch (failure) {
      patchAccess({ error: failure instanceof ApiError ? failure.message : '暂时无法更新模型访问状态。' });
    } finally {
      patchAccess({ busy: false });
    }
  }

  const enabledModels = useMemo(() => (draft ? allEnabledModels(draft) : []), [draft]);
  const activeModel = enabledModels.find(m => m.id === draft?.activeProviderId) ?? enabledModels[0];
  const targets = modelTargets(draft);
  const previousTargets = modelTargets(original);
  const previousModels = original ? allEnabledModels(original) : [];
  const recipients = enabledModels.map(model => {
    const vendor = draft?.vendors.find(v => v.id === model.vendorId);
    const changedKey = Boolean(vendor?.removeKey || vendor?.apiKey.trim());
    return { model, changedKey, current: changedKey ? undefined : access.providers?.find(p => matchesRecipient(model, p)) };
  });
  const routed = recipients.filter(({ model }) => targets.includes(model.id));
  const other = recipients.filter(({ model }) => !targets.includes(model.id));
  const newRecipients = routed.filter(
    ({ model, current, changedKey }) =>
      !current?.authorized &&
      (changedKey ||
        !previousModels.some(p => matchesRecipient(model, p)) ||
        targets.some((id, idx) => id === model.id && previousTargets[idx] !== id)),
  );

  function updateTaskRoute(task: ModelTask, nextId: string) {
    if (!draft) return;
    const routes = patchRecord(draft.routes, task, nextId);
    const nextInfo = remoteReasoningLevelsFor((nextId ? enabledModels.find(m => m.id === nextId) : activeModel) ?? activeModel);
    const cur = draft.routeEfforts?.[task];
    const clearEffort = Boolean(cur && (!nextInfo.supported || (cur !== 'default' && !nextInfo.levels.includes(cur))));
    setDraft({ ...draft, routes, routeEfforts: clearEffort ? patchRecord(draft.routeEfforts, task, '') : draft.routeEfforts });
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!draft || saving || access.busy) return;
    setError('');
    const issue = validateSettingsDraft(draft);
    if (issue) {
      changeSection(issue.section);
      if (issue.itemId)
        setEditing(prev => (issue.section === 'vendors' ? { ...prev, vendor: issue.itemId } : { ...prev, tool: issue.itemId }));
      setError(issue.message);
      return;
    }
    if (newRecipients.length && (!access.providers || approvedDraft !== draft)) {
      changeSection('models');
      if (!access.providers) setError('读到模型访问状态后即可保存这次切换。');
      return;
    }
    setSaving(true);
    try {
      const saved = await api<Settings>('/settings', { method: 'PUT', body: settingsPayload(draft) });
      const synced = draftFromSettings(saved);
      setDraft(synced);
      setOriginal(synced);
      onSave(saved);
      if (saved.visualMode) writeStoredVisualMode(saved.visualMode);
      try {
        window.dispatchEvent(new CustomEvent(SETTINGS_SAVED_EVENT, { detail: saved }));
      } catch {
        /* ignore */
      }
      close();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '现在无法保存学习设置。');
    } finally {
      setSaving(false);
    }
  }

  const renderRecipient = ({ model, current }: (typeof recipients)[number]) => (
    <div key={model.id} className="settings-card">
      <div className="settings-card-body settings-card-body--plain">
        <p>
          <strong>
            {model.vendorName} · {model.model}
          </strong>{' '}
          · {access.providers ? (current?.authorized ? '已开放' : '未开放') : '访问状态待读取'}
        </p>
        <small>{model.baseUrl}</small>
        {current &&
          (access.confirm === current && !current.authorized ? (
            <div>
              <p>
                允许 {model.vendorName} 的 {model.model} 使用已开放的学习材料？
              </p>
              <Button type="button" size="sm" disabled={access.busy} onClick={() => void changeProviderAccess(current)}>
                允许使用
              </Button>
              <Button type="button" variant="text" size="sm" onClick={() => patchAccess({ confirm: undefined })}>
                取消
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              variant="text"
              size="sm"
              disabled={access.busy}
              onClick={() => (current.authorized ? void changeProviderAccess(current) : patchAccess({ confirm: current }))}
            >
              {current.authorized ? '撤回访问' : '开放访问'}
            </Button>
          ))}
      </div>
    </div>
  );

  const activeEffortInfo = activeModel ? remoteReasoningLevelsFor(activeModel) : null;

  return (
    <dialog
      ref={dialog}
      className="settings-dialog settings-dialog--structured"
      aria-labelledby="settings-title"
      onClose={onClose}
      onCancel={e => {
        e.preventDefault();
        if (confirmDiscard) setConfirmDiscard(undefined);
        else leave(close);
      }}
    >
      <header className="settings-dialog-header">
        <h2 id="settings-title">学习设置</h2>
        <button type="button" className="icon-button" aria-label="关闭学习设置" disabled={saving} onClick={() => leave(close)}>
          <Icon name="close" />
        </button>
      </header>
      <div className="settings-layout" inert={Boolean(confirmDiscard)}>
        <nav className="settings-nav" aria-label="学习设置分区">
          {SECTIONS.map(item => (
            <button
              key={item.id}
              type="button"
              aria-current={section === item.id ? 'true' : undefined}
              disabled={saving}
              onClick={() => changeSection(item.id)}
            >
              <Icon name={item.icon} />
              {item.label}
            </button>
          ))}
          <button type="button" className="settings-nav-ext" disabled={saving} onClick={() => leave(onOpenResearch)}>
            <Icon name="today" />
            后台整理与隐私
            <Icon name="chevron" />
          </button>
        </nav>

        <div className="settings-dialog-body" ref={pane}>
          {section === 'tts' ? (
            <CloudTtsSettings />
          ) : section === 'pdf' ? (
            <PdfReturnShortcutSettings />
          ) : load.failed ? (
            <div className="settings-empty">
              <p role="alert">暂时无法读取学习设置。</p>
              <Button variant="tonal" size="sm" onClick={() => setLoad(prev => ({ attempt: prev.attempt + 1, failed: false }))}>
                重新读取
              </Button>
            </div>
          ) : !draft ? (
            <p className="settings-empty" role="status">
              正在读取设置…
            </p>
          ) : (
            <form id="settings-dialog-form" noValidate onSubmit={e => void save(e)}>
              <fieldset disabled={saving} className="settings-form-fields">
                {section === 'models' && (
                  <section className="settings-section" aria-labelledby="model-config-title">
                    <SectionHeading
                      id="model-config-title"
                      title="模型配置"
                      help="从已接入的供应商模型中选定默认模型，并按学习任务分别指派。"
                      action={
                        <Button variant="tonal" size="sm" onClick={() => changeSection('vendors')}>
                          管理供应商与筛选模型
                        </Button>
                      }
                    />
                    {enabledModels.length === 0 ? (
                      <div className="settings-empty">
                        <p>还没有可用的模型。请先在「供应商」页面添加供应商并筛选模型。</p>
                        <Button variant="filled" size="sm" onClick={() => changeSection('vendors')}>
                          去添加供应商
                        </Button>
                      </div>
                    ) : (
                      <>
                        <div className="settings-card active">
                          <div className="settings-card-body settings-card-body--plain">
                            <label className="field">
                              <span>默认模型</span>
                              <select
                                value={activeModel?.id ?? ''}
                                disabled={saving}
                                onChange={e => setDraft({ ...draft, activeProviderId: e.target.value })}
                              >
                                <VendorModelOptions draft={draft} />
                              </select>
                            </label>
                            {activeModel?.capabilities && (
                              <ModelBadges
                                model={activeModel}
                                suffix={<span className="settings-cap-source">来自 {activeModel.vendorName}</span>}
                              />
                            )}
                            {activeModel && (
                              <label className="field">
                                <span>
                                  默认模型思考等级{activeEffortInfo?.fromEndpoint && activeEffortInfo.supported ? '（来自远程目录）' : ''}
                                </span>
                                <ReasoningSelect
                                  item={activeModel}
                                  disabled={saving}
                                  onChange={effort =>
                                    setDraft({
                                      ...draft,
                                      vendors: draft.vendors.map(v => ({
                                        ...v,
                                        models: v.models.map(m => (m.id === activeModel.id ? { ...m, reasoningEffort: effort } : m)),
                                      })),
                                    })
                                  }
                                />
                              </label>
                            )}
                          </div>
                        </div>

                        <div className="settings-subsection">
                          <h4>可用学习材料</h4>
                          {routed.map(renderRecipient)}
                          {other.length > 0 && (
                            <Disclosure variant="inline" summary="其他已配置的模型">
                              {other.map(renderRecipient)}
                            </Disclosure>
                          )}
                          {access.error && (
                            <p role="alert">
                              {access.error}{' '}
                              <Button type="button" size="sm" onClick={() => setAccess(prev => ({ ...prev, attempt: prev.attempt + 1 }))}>
                                重新读取
                              </Button>
                            </p>
                          )}
                          {access.providers && newRecipients.length > 0 && (
                            <label className="field">
                              <span>
                                确认将学习请求发给 {newRecipients.map(({ model }) => `${model.vendorName} · ${model.model}`).join('、')}
                                。首次使用的接收方可读取已开放的学习材料。
                              </span>
                              <input
                                type="checkbox"
                                checked={approvedDraft === draft}
                                onChange={e => setApprovedDraft(e.target.checked ? draft : undefined)}
                              />
                            </label>
                          )}
                        </div>

                        <div className="settings-subsection">
                          <h4>按场景分配模型与思考等级</h4>
                          <p className="field-help">
                            覆盖全部 8 类 AI 场景，可为每个场景单独指定模型与思考等级；思考档位直接按所选模型的远程能力动态提供。
                          </p>
                          <div className="settings-list">
                            {(Object.keys(taskLabels) as ModelTask[]).map(task => {
                              const assignedId = draft.routes?.[task] ?? '';
                              const effectiveModel =
                                (assignedId ? enabledModels.find(m => m.id === assignedId) : activeModel) ?? activeModel;
                              const effortInfo = remoteReasoningLevelsFor(effectiveModel);
                              const taskEffort = draft.routeEfforts?.[task] ?? '';
                              return (
                                <div className="settings-route-card" key={task}>
                                  <div className="settings-route-meta">
                                    <strong id={`settings-route-label-${task}`}>{taskLabels[task]}</strong>
                                    <small>{taskDescriptions[task]}</small>
                                  </div>
                                  <div className="settings-route-controls">
                                    <select
                                      aria-labelledby={`settings-route-label-${task}`}
                                      value={assignedId}
                                      onChange={e => updateTaskRoute(task, e.target.value)}
                                    >
                                      <option value="">
                                        跟随默认 · {activeModel ? `${activeModel.vendorName} / ${activeModel.model}` : ''}
                                      </option>
                                      <VendorModelOptions draft={draft} />
                                    </select>
                                    <select
                                      className="settings-route-effort"
                                      aria-label={`${taskLabels[task]}思考等级`}
                                      value={effortInfo.supported ? taskEffort : ''}
                                      disabled={saving || !effortInfo.supported}
                                      onChange={e =>
                                        setDraft({ ...draft, routeEfforts: patchRecord(draft.routeEfforts, task, e.target.value) })
                                      }
                                    >
                                      {!effortInfo.supported ? (
                                        <option value="">无思考档位</option>
                                      ) : (
                                        <>
                                          <option value="">
                                            跟随模型默认（{effectiveModel ? formatEffortOption(effectiveModel.reasoningEffort) : '默认'}）
                                          </option>
                                          {effortChoicesFor(effectiveModel, taskEffort).map(effort => (
                                            <option key={effort} value={effort}>
                                              {formatEffortOption(effort)}
                                            </option>
                                          ))}
                                        </>
                                      )}
                                    </select>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      </>
                    )}
                  </section>
                )}

                {section === 'vendors' && (
                  <section className="settings-section" aria-labelledby="vendors-title">
                    <SectionHeading
                      id="vendors-title"
                      title="模型供应商"
                      help="配置接口地址与密钥后拉取并勾选需要的模型，再去「模型配置」指定默认与分任务模型。"
                      action={
                        <Button
                          variant="tonal"
                          size="sm"
                          icon={<Icon name="plus" />}
                          disabled={draft.vendors.length >= 20}
                          onClick={() => {
                            const created = newVendor();
                            setDraft({ ...draft, vendors: [...draft.vendors, created] });
                            setEditing(prev => ({ ...prev, vendor: created.id }));
                            changeSection('vendors');
                          }}
                        >
                          添加供应商
                        </Button>
                      }
                    />
                    <div className="settings-list" role="group" aria-label="供应商列表">
                      {draft.vendors.map(vendor => (
                        <VendorCard
                          key={vendor.id}
                          vendor={vendor}
                          open={vendor.id === editing.vendor}
                          totalModelsCount={enabledModels.length}
                          disabled={saving}
                          canRemove={draft.vendors.length > 1 && draft.vendors.some(v => v.id !== vendor.id && v.models.length > 0)}
                          onToggle={() => setEditing(prev => ({ ...prev, vendor: prev.vendor === vendor.id ? undefined : vendor.id }))}
                          onChange={u =>
                            setDraft(
                              withUpdatedVendors(
                                draft,
                                draft.vendors.map(v => (v.id === vendor.id ? { ...v, ...u } : v)),
                              ),
                            )
                          }
                          onRemove={() => {
                            const remaining = draft.vendors.filter(v => v.id !== vendor.id);
                            if (!remaining.some(v => v.models.length > 0)) return setError('至少需要保留一个供应商及一个已选模型。');
                            setDraft(withUpdatedVendors(draft, remaining));
                            setEditing(prev => (prev.vendor === vendor.id ? { ...prev, vendor: undefined } : prev));
                            setError('');
                          }}
                        />
                      ))}
                    </div>
                  </section>
                )}

                {section === 'search' && <SearchSettings draft={draft} onChange={setDraft} />}

                {section === 'tools' && (
                  <section className="settings-section" aria-labelledby="mcp-title">
                    <SectionHeading
                      id="mcp-title"
                      title="连接器"
                      help="统一管理 MCP 工具连接与外部知识库（如 Notion），勾选允许同伴调用的能力。"
                      action={
                        <Button
                          variant="tonal"
                          size="sm"
                          icon={<Icon name="plus" />}
                          disabled={draft.mcpServers.length >= 100}
                          onClick={() => {
                            const created = newMcpServer();
                            setDraft({ ...draft, mcpServers: [...draft.mcpServers, created] });
                            setEditing(prev => ({ ...prev, tool: created.id }));
                          }}
                        >
                          添加 MCP 连接
                        </Button>
                      }
                    />
                    {!draft.mcpServers.length && <p className="settings-empty">还没有 MCP 工具连接。</p>}
                    <div className="settings-list">
                      {draft.mcpServers.map(server => (
                        <McpCard
                          key={server.id}
                          server={server}
                          disabled={saving}
                          open={server.id === editing.tool}
                          onToggle={() => setEditing(prev => ({ ...prev, tool: prev.tool === server.id ? undefined : server.id }))}
                          onChange={u =>
                            setDraft({ ...draft, mcpServers: draft.mcpServers.map(s => (s.id === server.id ? { ...s, ...u } : s)) })
                          }
                          onRemove={() => {
                            setDraft({ ...draft, mcpServers: draft.mcpServers.filter(s => s.id !== server.id) });
                            setEditing(prev => (prev.tool === server.id ? { ...prev, tool: undefined } : prev));
                          }}
                        />
                      ))}
                    </div>
                  </section>
                )}
              </fieldset>
            </form>
          )}

          {draft && section === 'tools' && (
            <section className="settings-section settings-connector-notion" aria-label="Notion 连接器">
              <div className="settings-subsection">
                <h4>Notion 知识库连接器</h4>
                <p className="field-help">连接你的 Notion 页面或数据库作为只读参考来源，变更会即时保存。</p>
              </div>
              <Suspense
                fallback={
                  <p className="field-help" role="status">
                    正在加载 Notion 连接器…
                  </p>
                }
              >
                <NotionSettings />
              </Suspense>
            </section>
          )}
        </div>
      </div>

      {confirmDiscard ? (
        <div className="settings-dialog-actions" role="group" aria-label="确认放弃设置">
          <p role="alert" className="settings-footer-status">
            离开会丢弃未保存的更改。
          </p>
          <button ref={discardFocusRef} type="button" className="m3-btn m3-btn--text" onClick={() => setConfirmDiscard(undefined)}>
            继续编辑
          </button>
          <Button variant="danger" onClick={confirmDiscard}>
            放弃更改
          </Button>
        </div>
      ) : (
        draft && (
          <div className="settings-dialog-actions">
            {error && (
              <Banner tone="danger" className="settings-save-error">
                {error}
              </Banner>
            )}
            <div className="settings-footer-meta">
              {updates.data && (
                <p className="settings-version-foot">
                  v{updates.data.current.version}
                  {updates.data.available && (
                    <a href="/me?section=about">
                      <span className="settings-update-pill">新版 v{updates.data.available.version}</span>
                    </a>
                  )}
                </p>
              )}
              <p className="settings-footer-status" role="status">
                {saving ? '正在保存设置…' : dirty ? '有未保存的更改' : '所有更改已保存'}
              </p>
            </div>
            <Button variant="text" disabled={saving} onClick={() => leave(close)}>
              关闭
            </Button>
            <Button type="submit" form="settings-dialog-form" variant="filled" disabled={!dirty || saving} loading={saving}>
              保存设置
            </Button>
          </div>
        )
      )}
    </dialog>
  );
}

function SearchSettings({ draft, onChange }: { draft: SettingsDraft; onChange: (draft: SettingsDraft) => void }) {
  return (
    <section className="settings-section" aria-labelledby="search-title">
      <h3 id="search-title">联网搜索公开资料</h3>
      <label className="settings-toggle settings-card">
        <span>
          <strong id="settings-visual-mode-label">视觉呈现偏好（GenUI 2.0）</strong>
          <small id="settings-visual-mode-desc">自动按学科需要呈现交互图解与微画布；切至简洁纯文模式后不再弹出复杂微应用。</small>
        </span>
        <select
          aria-labelledby="settings-visual-mode-label"
          aria-describedby="settings-visual-mode-desc"
          value={draft.visualMode}
          onChange={e => onChange({ ...draft, visualMode: e.target.value as SettingsDraft['visualMode'] })}
        >
          <option value="auto">自动丰富视觉（推荐）</option>
          <option value="rich">始终丰富视觉</option>
          <option value="simple">简洁纯文模式</option>
        </select>
      </label>
      <label className="settings-toggle settings-card">
        <span>
          <strong id="settings-search-label">允许联网查证公开资料</strong>
          <small id="settings-search-description">开启后，同伴只会在需要时检索公开网页，不会上传你的个人笔记。</small>
        </span>
        <input
          type="checkbox"
          role="switch"
          aria-labelledby="settings-search-label"
          aria-describedby="settings-search-description"
          checked={draft.allowSearch}
          onChange={e => onChange({ ...draft, allowSearch: e.target.checked })}
        />
      </label>
      <Disclosure className="settings-disclosure" summary="使用自己的联网搜索密钥（选填）">
        <SecretField
          label="搜索服务密钥"
          removeLabel="密钥"
          maxLength={8192}
          value={draft.exaKey}
          disabled={false}
          configured={draft.hasExaKey}
          markedRemove={draft.removeExaKey}
          placeholder={draft.hasExaKey ? '已配置 · 输入新密钥可替换' : '选填'}
          onChange={exaKey => onChange({ ...draft, exaKey, removeExaKey: false })}
          onToggleRemove={() => onChange({ ...draft, exaKey: '', removeExaKey: !draft.removeExaKey })}
        />
        <p className="field-help">{draft.removeExaKey ? '保存设置后会移除自定义密钥，改回默认免费搜索。' : '留空将使用内置免密钥搜索。'}</p>
      </Disclosure>
    </section>
  );
}

function VendorCard({
  vendor,
  open,
  canRemove,
  totalModelsCount,
  disabled,
  onToggle,
  onRemove,
  onChange,
}: {
  vendor: VendorDraft;
  open: boolean;
  canRemove: boolean;
  totalModelsCount: number;
  disabled: boolean;
  onToggle: () => void;
  onRemove: () => void;
  onChange: (update: Partial<VendorDraft>) => void;
}) {
  const [discover, setDiscover] = useState<{ busy: boolean; error: string; models: DiscoveredModel[] | null; filter: string }>({
    busy: false,
    error: '',
    models: null,
    filter: '',
  });
  const [manualModel, setManualModel] = useState('');
  const [expandedModelId, setExpandedModelId] = useState<string>();

  const destinationChanged =
    vendor.hasKey && (vendor.protocol !== vendor.savedProtocol || !sameEndpoint(vendor.baseUrl, vendor.savedBaseUrl));
  const configured = vendorKeyConfigured(vendor);
  const trimmedUrl = vendor.baseUrl.trim();
  const missingV1 = /^https?:\/\/(?:api\.deepseek\.com|api\.openai\.com|127\.0\.0\.1:11434|localhost:11434)\/?$/i.test(trimmedUrl);
  const looksAnthropicKey = vendor.apiKey.trim().startsWith('sk-ant-') && vendor.protocol !== 'anthropic';
  const selectedIds = useMemo(() => new Set(vendor.models.map(m => m.model)), [vendor.models]);

  const makeModel = (model: string, displayName: string, capabilities?: ModelCapabilities): VendorModelDraft => ({
    id: newLocalId('provider'),
    model,
    label: `${vendor.name || '供应商'} · ${displayName}`,
    reasoningEffort: capabilities?.supportsReasoning && capabilities.reasoningLevels?.includes('high') ? 'high' : 'default',
    ...(capabilities ? { capabilities } : {}),
  });

  async function fetchModels() {
    if (!trimmedUrl || discover.busy) return;
    setDiscover(prev => ({ ...prev, busy: true, error: '' }));
    try {
      const result = await api<DiscoverModelsResponse>('/settings/models', {
        method: 'POST',
        body: {
          vendorId: vendor.id,
          id: vendor.models[0]?.id,
          baseUrl: trimmedUrl,
          protocol: vendor.protocol,
          ...(vendor.apiKey.trim() ? { apiKey: vendor.apiKey.trim() } : {}),
        },
      });
      const byId = new Map(result.models.map(m => [m.id, m]));
      onChange({
        models: vendor.models.map(item => (byId.has(item.model) ? { ...item, capabilities: byId.get(item.model)!.capabilities } : item)),
      });
      setDiscover({
        busy: false,
        models: result.models,
        filter: '',
        error: result.models.length ? '' : '服务端返回了空的模型列表，你可以直接在下方手动添加模型名称。',
      });
    } catch (failure) {
      setDiscover(prev => ({
        ...prev,
        busy: false,
        error: failure instanceof ApiError ? failure.message : '无法拉取模型列表，请检查地址与密钥。',
      }));
    }
  }

  function toggleDiscoveredModel(item: DiscoveredModel) {
    const exists = vendor.models.find(m => m.model === item.id);
    if (exists) {
      if (totalModelsCount > 1) onChange({ models: vendor.models.filter(m => m.id !== exists.id) });
      return;
    }
    onChange({ models: [...vendor.models, makeModel(item.id, item.displayName, item.capabilities)] });
  }

  function addManualModel() {
    const id = manualModel.trim();
    if (!id || selectedIds.has(id)) return;
    onChange({ models: [...vendor.models, makeModel(id, id)] });
    setManualModel('');
  }

  const updateModel = (id: string, patch: Partial<VendorModelDraft>) =>
    onChange({ models: vendor.models.map(m => (m.id === id ? { ...m, ...patch } : m)) });
  const updateCaps = (item: VendorModelDraft, patch: Partial<ModelCapabilities>) =>
    updateModel(item.id, { capabilities: { ...(item.capabilities ?? DEFAULT_CAPS), ...patch, source: 'manual' } });

  function updateNumericCap(
    item: VendorModelDraft,
    key: 'contextWindow' | 'maxOutputTokens' | 'autoCompactTokenLimit',
    raw: string,
    min: number,
    max: number,
  ) {
    if (!raw.trim()) {
      if (key === 'autoCompactTokenLimit') {
        const rest = { ...(item.capabilities ?? DEFAULT_CAPS) };
        delete rest.autoCompactTokenLimit;
        updateModel(item.id, { capabilities: { ...rest, source: 'manual' } });
      }
      return;
    }
    const n = Math.floor(Number(raw));
    if (Number.isFinite(n) && n >= min) updateCaps(item, { [key]: Math.min(max, n) });
  }

  const visibleDiscovered = useMemo(() => {
    if (!discover.models) return [];
    const q = discover.filter.trim().toLowerCase();
    return q ? discover.models.filter(m => m.id.toLowerCase().includes(q) || m.displayName.toLowerCase().includes(q)) : discover.models;
  }, [discover.models, discover.filter]);

  return (
    <ExpandableCard
      open={open}
      closedLabel="配置与筛选"
      disabled={disabled}
      onToggle={onToggle}
      removeLabel={canRemove ? '移除供应商' : undefined}
      onRemove={canRemove ? onRemove : undefined}
      head={
        <div className="settings-vendor-summary">
          <strong>{vendor.name || '未命名供应商'}</strong>
          <small>{vendor.baseUrl || '待填写接口地址'}</small>
        </div>
      }
      badges={
        <>
          <Chip tone={vendor.models.length > 0 ? 'sage' : 'amber'}>已选 {vendor.models.length} 个模型</Chip>
          {!configured && !vendor.apiKey.trim() && <Chip tone="amber">未配密钥</Chip>}
        </>
      }
    >
      <div className="settings-presets" role="group" aria-label="快捷供应商预设">
        <span className="field-help">快速填充：</span>
        {VENDOR_PRESETS.map(p => (
          <Chip
            key={p.id}
            selected={sameEndpoint(vendor.baseUrl, p.baseUrl)}
            onClick={() =>
              onChange({
                name: p.name,
                baseUrl: p.baseUrl,
                protocol: p.protocol,
                models: vendor.models.length
                  ? vendor.models
                  : [
                      {
                        id: newLocalId('provider'),
                        model: p.defaultModel,
                        label: `${p.name} · ${p.defaultModel}`,
                        reasoningEffort: 'default',
                      },
                    ],
              })
            }
          >
            {p.name}
          </Chip>
        ))}
      </div>
      <div className="settings-grid">
        <label className="field">
          <span>供应商名称</span>
          <input maxLength={120} value={vendor.name} disabled={disabled} onChange={e => onChange({ name: e.target.value })} />
        </label>
        <label className="field">
          <span>接口格式</span>
          <select
            value={vendor.protocol}
            disabled={disabled}
            onChange={e => onChange({ protocol: e.target.value === 'anthropic' ? 'anthropic' : 'openai' })}
          >
            <option value="openai">OpenAI 兼容（多数服务）</option>
            <option value="anthropic">Anthropic（Claude）</option>
          </select>
        </label>
      </div>
      <label className="field">
        <span>接口地址</span>
        <input
          type="url"
          required
          maxLength={2000}
          value={vendor.baseUrl}
          placeholder="https://api.deepseek.com/v1"
          disabled={disabled}
          onChange={e => onChange({ baseUrl: e.target.value })}
        />
      </label>
      {missingV1 && (
        <SmartHint
          text={
            <>
              该服务接口通常需要以 <code>/v1</code> 结尾
            </>
          }
          actionLabel="自动补全 /v1"
          onAction={() => onChange({ baseUrl: `${trimmedUrl.replace(/\/+$/, '')}/v1` })}
        />
      )}
      <SecretField
        label="API 密钥"
        removeLabel="密钥"
        maxLength={8192}
        allowReveal
        describedBy={`${vendor.id}-key-help`}
        value={vendor.apiKey}
        disabled={disabled}
        configured={configured}
        markedRemove={vendor.removeKey}
        placeholder={configured ? '已保存 · 输入新密钥可替换' : '粘贴 API 密钥（本地模型可留空）'}
        onChange={apiKey => onChange({ apiKey, removeKey: false })}
        onToggleRemove={() => onChange({ apiKey: '', removeKey: !vendor.removeKey })}
        extra={
          looksAnthropicKey && (
            <SmartHint
              text="检测到 Claude 密钥格式，是否切换为 Anthropic 接口格式？"
              actionLabel="一键切换"
              onAction={() => onChange({ protocol: 'anthropic' })}
            />
          )
        }
      />
      <p className="field-help" id={`${vendor.id}-key-help`}>
        {vendor.removeKey
          ? '保存设置后会移除密钥。'
          : destinationChanged
            ? '接口地址或格式已变更，请核对新服务对应的密钥。'
            : configured
              ? '已安全保存密钥，该供应商下筛选的所有模型共用此密钥。'
              : '需要身份验证时填写，保存后不再明文显示。'}
      </p>

      <div className="settings-model-filter-block">
        <div className="settings-section-heading">
          <div>
            <h4>筛选启用模型</h4>
            <p className="field-help">勾选的模型会自动配置上下文窗口与能力，并出现在「模型配置」中供选择。</p>
          </div>
          <Button
            variant="tonal"
            size="sm"
            loading={discover.busy}
            disabled={disabled || !trimmedUrl || discover.busy}
            onClick={() => void fetchModels()}
          >
            {discover.busy ? '拉取中…' : discover.models ? '刷新模型列表' : '拉取并筛选模型'}
          </Button>
        </div>
        {discover.error && (
          <p className="error-text" role="alert">
            {discover.error}
          </p>
        )}
        {discover.models && discover.models.length > 0 && (
          <div className="settings-model-picker" aria-label="从供应商筛选模型">
            <div className="settings-model-picker-head">
              <input
                type="search"
                value={discover.filter}
                placeholder={`搜索 ${discover.models.length} 个模型并勾选启用…`}
                onChange={e => setDiscover(prev => ({ ...prev, filter: e.target.value }))}
              />
              <Button variant="text" size="sm" onClick={() => setDiscover(prev => ({ ...prev, models: null }))}>
                收起列表
              </Button>
            </div>
            <div className="settings-model-list" role="group" aria-label="勾选模型">
              {visibleDiscovered.slice(0, 80).map(item => {
                const checked = selectedIds.has(item.id);
                return (
                  <label key={item.id} className={`settings-model-option settings-model-check${checked ? ' selected' : ''}`}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disabled || (checked && totalModelsCount <= 1)}
                      onChange={() => toggleDiscoveredModel(item)}
                    />
                    <div className="settings-model-check-body">
                      <span className="settings-model-title">
                        <strong>{item.displayName}</strong>
                        {item.displayName !== item.id && <code>{item.id}</code>}
                      </span>
                      <span className="settings-model-meta">
                        {formatTokenCount(item.capabilities.contextWindow)} 上下文 · 输出{' '}
                        {formatTokenCount(item.capabilities.maxOutputTokens)}
                        {item.capabilities.supportsVision ? ' · 视觉' : ''}
                        {item.capabilities.supportsReasoning ? ' · 深度思考' : ''}
                        {item.capabilities.supportsTools ? ' · 工具' : ''}
                      </span>
                    </div>
                  </label>
                );
              })}
              {visibleDiscovered.length === 0 && <p className="field-help">没有匹配的模型。</p>}
            </div>
          </div>
        )}

        <div className="settings-selected-models">
          {vendor.models.map(item => {
            const caps = item.capabilities;
            const paramsOpen = expandedModelId === item.id;
            const numFields = [
              [
                'contextWindow',
                '上下文窗口（tokens）',
                1024,
                10_000_000,
                1024,
                caps?.contextWindow ?? DEFAULT_CAPS.contextWindow,
                undefined,
              ],
              [
                'maxOutputTokens',
                '最大输出（tokens）',
                128,
                2_000_000,
                256,
                caps?.maxOutputTokens ?? DEFAULT_CAPS.maxOutputTokens,
                undefined,
              ],
              [
                'autoCompactTokenLimit',
                '自动压缩阈值（tokens，可选）',
                1024,
                caps?.contextWindow ?? 10_000_000,
                1024,
                caps?.autoCompactTokenLimit ?? '',
                '默认可用窗口 85%',
              ],
            ] as const;
            return (
              <div key={item.id} className="settings-selected-model-row">
                <div className="settings-selected-model-head">
                  <div className="settings-selected-model-info">
                    <strong>{item.model}</strong>
                    {caps && <ModelBadges model={item} detailed />}
                  </div>
                  <div className="settings-card-actions">
                    <Button
                      variant="text"
                      size="sm"
                      disabled={disabled}
                      onClick={() => setExpandedModelId(paramsOpen ? undefined : item.id)}
                    >
                      {paramsOpen ? '收起参数' : '参数'}
                    </Button>
                    {totalModelsCount > 1 && (
                      <Button
                        variant="text"
                        size="sm"
                        disabled={disabled}
                        onClick={() => {
                          onChange({ models: vendor.models.filter(m => m.id !== item.id) });
                          if (expandedModelId === item.id) setExpandedModelId(undefined);
                        }}
                      >
                        移除
                      </Button>
                    )}
                  </div>
                </div>
                {paramsOpen && (
                  <div className="settings-grid settings-selected-model-params">
                    <label className="field">
                      <span>思考等级</span>
                      <ReasoningSelect
                        item={item}
                        disabled={disabled}
                        onChange={effort => updateModel(item.id, { reasoningEffort: effort })}
                      />
                    </label>
                    {numFields.map(([key, label, min, max, step, value, placeholder]) => (
                      <label key={key} className="field">
                        <span>{label}</span>
                        <input
                          type="number"
                          min={min}
                          max={max}
                          step={step}
                          disabled={disabled}
                          value={value}
                          placeholder={placeholder}
                          onChange={e => updateNumericCap(item, key, e.target.value, min, max)}
                        />
                      </label>
                    ))}
                    <div className="field">
                      <span>模型能力</span>
                      <div className="settings-cap-toggles">
                        {(
                          [
                            ['supportsVision', '视觉', Boolean(caps?.supportsVision)],
                            ['supportsReasoning', '深度思考', Boolean(caps?.supportsReasoning)],
                            ['supportsTools', '工具', caps?.supportsTools ?? true],
                          ] as const
                        ).map(([key, label, checked]) => (
                          <label key={key}>
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={disabled}
                              onChange={e => updateCaps(item, { [key]: e.target.checked })}
                            />{' '}
                            {label}
                          </label>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <div className="settings-secret-row">
          <input
            type="text"
            maxLength={200}
            value={manualModel}
            disabled={disabled}
            placeholder="手动输入模型 ID 添加（如 deepseek-chat）"
            onChange={e => setManualModel(e.target.value)}
            onKeyDown={e => {
              if (!isImeComposing(e) && e.key === 'Enter') {
                e.preventDefault();
                addManualModel();
              }
            }}
          />
          <Button
            variant="tonal"
            size="sm"
            disabled={disabled || !manualModel.trim() || selectedIds.has(manualModel.trim())}
            onClick={addManualModel}
          >
            添加模型 ID
          </Button>
        </div>
      </div>
    </ExpandableCard>
  );
}

function McpCard({
  server,
  disabled,
  open,
  onToggle,
  onChange,
  onRemove,
}: {
  open: boolean;
  onToggle: () => void;
  server: McpDraft;
  disabled: boolean;
  onChange: (update: Partial<McpDraft>) => void;
  onRemove: () => void;
}) {
  const destinationChanged = !sameEndpoint(server.url, server.savedUrl);
  const configured = tokenConfigured(server);
  const tools = parseAllowedTools(server.allowedToolsText);
  return (
    <ExpandableCard
      inactive={!server.enabled}
      open={open}
      closedLabel="编辑"
      disabled={disabled}
      onToggle={onToggle}
      removeLabel="移除连接"
      onRemove={onRemove}
      head={
        <label className="settings-choice">
          <input type="checkbox" checked={server.enabled} disabled={disabled} onChange={e => onChange({ enabled: e.target.checked })} />
          <span>
            <strong>{server.label || '未命名连接'}</strong>
            <small>{tools.length ? `${tools.length} 个已选工具` : '未选择工具'}</small>
          </span>
        </label>
      }
    >
      <label className="field">
        <span>名称</span>
        <input
          maxLength={120}
          value={server.label ?? ''}
          placeholder="可选"
          disabled={disabled}
          onChange={e => onChange({ label: e.target.value })}
        />
      </label>
      <label className="field">
        <span>工具连接地址</span>
        <input
          type="url"
          required
          maxLength={2000}
          value={server.url}
          placeholder="https://example.com/tools"
          disabled={disabled}
          onChange={e => onChange({ url: e.target.value, allowedToolsText: '', allowedTools: [] })}
        />
      </label>
      <SecretField
        label="访问令牌"
        removeLabel="令牌"
        maxLength={4096}
        value={server.token}
        disabled={disabled}
        configured={configured}
        markedRemove={server.removeToken}
        placeholder={configured ? '已配置，留空保持不变' : '选填'}
        onChange={token => onChange({ token, removeToken: false })}
        onToggleRemove={() => onChange({ token: '', removeToken: !server.removeToken })}
      />
      {server.removeToken && (
        <p role="status" className="field-help">
          保存设置后会移除访问令牌。
        </p>
      )}
      {destinationChanged && server.hasToken && !server.removeToken && (
        <p className="field-help">地址已变更，请重新输入新地址对应的访问令牌。</p>
      )}
      <McpToolPicker server={server} disabled={disabled} onChange={onChange} />
    </ExpandableCard>
  );
}
