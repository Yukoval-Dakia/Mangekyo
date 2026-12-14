import { useEffect, useMemo, useRef, useState, type ComponentProps, type FormEvent, type ReactNode } from 'react';
import { api, ApiError, type DiscoveredModel, type DiscoverModelsResponse, type ModelCapabilities, type Settings } from './api';
import { CloudTtsSettings } from './CloudTtsSettings';
import { Icon } from './icons';
import { taskDescriptions, taskLabels, type ModelTask } from './model-route';
import { writeStoredVisualMode } from './presentation/visual-mode';
import {
  allEnabledModels, DEFAULT_CAPS, draftFromSettings, effortChoicesFor, formatEffortOption, formatTokenCount, friendlyServiceHost,
  modelTargets, newLocalId, newMcpServer, newVendor, parseAllowedTools, remoteReasoningLevelsFor, sameEndpoint, settingsPayload,
  tokenConfigured, validateSettingsDraft, VENDOR_PRESETS, vendorKeyConfigured, withUpdatedVendors,
  type McpDraft, type SettingsDraft, type VendorDraft, type VendorModelDraft,
} from './settings-draft';
import { useUpdates } from './shell/update-signal';
import { Banner, Button, Chip, ConnectedGroup, Disclosure, isImeComposing } from './ui';
import { PdfReturnShortcutSettings } from './workbook-v2/PdfExportReturnControls-settings';
import { loadWorkspaceProviders, updateWorkspaceProvider, type WorkspaceProvider } from './workspace-access';
import './settings.css';

export const SETTINGS_SAVED_EVENT = 'mangekyo:settings-saved';
const SECTIONS = [
  { id: 'models', label: '模型配置', icon: 'activity' }, { id: 'tts', label: '云端语音', icon: 'mic' },
  { id: 'vendors', label: '供应商', icon: 'chat' }, { id: 'search', label: '联网搜索', icon: 'search' },
  { id: 'tools', label: '连接器', icon: 'settings' }, { id: 'pdf', label: 'iPad 快捷指令', icon: 'document' },
] as const;
const CAP_FLAGS = [
  ['supportsVision', '视觉', false], ['supportsReasoning', '深度思考', false], ['supportsTools', '工具', true],
] as const;
type SettingsSection = (typeof SECTIONS)[number]['id'];
type EndpointId = Pick<WorkspaceProvider, 'id' | 'model' | 'baseUrl' | 'protocol'>;
type AccessState = {
  providers?: WorkspaceProvider[] | undefined; attempt: number; error: string; busy: boolean; confirm?: WorkspaceProvider | undefined;
};
type SmBtnProps = {
  v?: 'text' | 'tonal' | 'filled' | 'danger'; type?: 'button' | 'submit'; disabled?: boolean; loading?: boolean;
  icon?: ReactNode; 'aria-expanded'?: boolean; onClick?: () => void; children: ReactNode;
};
type TextFieldProps = { label: string; onValue: (v: string) => void } & Omit<ComponentProps<'input'>, 'onChange'>;

const matchesRecipient = (a: EndpointId, b: EndpointId) =>
  b.id === a.id && b.model.trim() === a.model.trim() && sameEndpoint(b.baseUrl, a.baseUrl) && b.protocol === a.protocol;
const patchById = <T extends { id: string }>(list: T[], id: string, patch: Partial<T>) =>
  list.map(item => (item.id === id ? { ...item, ...patch } : item));
function patchRecord<K extends string>(record: Partial<Record<K, string>> | undefined, key: K, value: string): Partial<Record<K, string>> {
  const next: Partial<Record<K, string>> = { ...record };
  if (value) next[key] = value; else delete next[key];
  return next;
}
const SmBtn = ({ v = 'text', ...p }: SmBtnProps) => <Button variant={v} size="sm" {...p} />;
const Field = ({ label, children }: { label: ReactNode; children: ReactNode }) =>
  <label className="field"><span>{label}</span>{children}</label>;
const TextField = ({ label, onValue, ...rest }: TextFieldProps) =>
  <Field label={label}><input {...rest} onChange={e => onValue(e.target.value)} /></Field>;
const SectionHeading = ({ id, title, help, action, h4 }: {
  id?: string; title: string; help: string; action?: ReactNode; h4?: boolean;
}) => (
  <div className="settings-section-heading">
    <div>{h4 ? <h4>{title}</h4> : <h3 id={id}>{title}</h3>}<p className="field-help">{help}</p></div>{action}
  </div>
);
const Section = ({ id, title, help, action, children }: {
  id: string; title: string; help: string; action?: ReactNode; children: ReactNode;
}) => (
  <section className="settings-section" aria-labelledby={id}>
    <SectionHeading id={id} title={title} help={help} action={action} />
    {children}
  </section>
);
const SmartHint = ({ text, actionLabel, onAction }: { text: ReactNode; actionLabel: string; onAction: () => void }) => (
  <div className="settings-smart-hint"><span>{text}</span><SmBtn v="tonal" onClick={onAction}>{actionLabel}</SmBtn></div>
);

const ExpandableCard = (p: {
  inactive?: boolean; head: ReactNode; badges?: ReactNode; open: boolean; closedLabel: string;
  disabled: boolean; onToggle: () => void; removeLabel?: string | undefined; onRemove?: (() => void) | undefined; children: ReactNode;
}) => (
  <div className={`settings-card${p.inactive ? ' inactive' : ''}`}>
    <div className="settings-card-head">
      {p.head}
      <div className="settings-card-actions">
        {p.badges}<SmBtn aria-expanded={p.open} disabled={p.disabled} onClick={p.onToggle}>{p.open ? '收起' : p.closedLabel}</SmBtn>
      </div>
    </div>
    <div className="m3e-collapse" data-open={p.open} inert={!p.open}>
      <div className="m3e-collapse-inner"><div className="settings-card-body">
        {p.children}
        {p.removeLabel && p.onRemove && <SmBtn v="danger" disabled={p.disabled} onClick={p.onRemove}>{p.removeLabel}</SmBtn>}
      </div></div>
    </div>
  </div>
);

function SecretField(p: {
  label: string; removeLabel: string; maxLength: number; value: string; placeholder: string; disabled: boolean;
  configured: boolean; markedRemove: boolean; allowReveal?: boolean; describedBy?: string;
  onPatch: (value: string, remove: boolean) => void; extra?: ReactNode;
}) {
  const [revealed, setRevealed] = useState(false);
  return <>
    <Field label={p.label}>
      <div className="settings-secret-row">
        <input type={p.allowReveal && revealed ? 'text' : 'password'} maxLength={p.maxLength} autoComplete="new-password"
          aria-describedby={p.describedBy} value={p.value} disabled={p.disabled || p.markedRemove}
          placeholder={p.placeholder} onChange={e => p.onPatch(e.target.value, false)} />
        {p.allowReveal && p.value.length > 0 && <SmBtn onClick={() => setRevealed(v => !v)}>{revealed ? '隐藏' : '显示'}</SmBtn>}
      </div>
    </Field>
    {p.extra}
    {(p.configured || p.markedRemove) && (
      <SmBtn disabled={p.disabled} onClick={() => p.onPatch('', !p.markedRemove)}>
        {p.markedRemove ? `保留已有${p.removeLabel}` : `移除已有${p.removeLabel}`}
      </SmBtn>
    )}
  </>;
}

const VendorModelOptions = ({ draft }: { draft: SettingsDraft }) =>
  draft.vendors.filter(v => v.models.length > 0).map(vendor => (
    <optgroup key={vendor.id} label={vendor.name || '自定义供应商'}>
      {vendor.models.map(m => (
        <option key={m.id} value={m.id}>{m.model}{m.capabilities ? `（${formatTokenCount(m.capabilities.contextWindow)}）` : ''}</option>
      ))}
    </optgroup>
  ));

function ReasoningSelect({ item, label, taskEffort, disabled, onChange }: {
  item: VendorModelDraft | undefined; label: string; taskEffort?: string; disabled: boolean; onChange: (v: string) => void;
}) {
  if (!remoteReasoningLevelsFor(item).supported) return <span className="field-help">该模型不支持调整思考等级</span>;
  const options = effortChoicesFor(item, taskEffort).map(value => ({ value, label: formatEffortOption(value), disabled }));
  if (taskEffort !== undefined) {
    options.unshift({ value: '', label: `跟随模型（${formatEffortOption(item?.reasoningEffort || 'default')}）`, disabled });
  }
  const current = taskEffort ?? item?.reasoningEffort;
  const value = options.find(option => option.value === current)?.value ?? 'default';
  if (options.length >= 2 && options.length <= 4) {
    return <ConnectedGroup size="sm" roving ariaLabel={label} options={options} value={value} onChange={onChange} />;
  }
  return (
    <select aria-label={label} value={value} disabled={disabled} onChange={e => onChange(e.target.value)}>
      {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
    </select>
  );
}

function ModelBadges({ model, detailed = false, suffix }: { model: VendorModelDraft; detailed?: boolean; suffix?: ReactNode }) {
  const caps = model.capabilities;
  if (!caps) return null;
  const srcLabel = caps.source === 'endpoint' ? '自动同步' : caps.source === 'manual' ? '已微调' : '标准目录';
  const levels = caps.reasoningLevels?.length
    ? `${detailed ? '档位' : caps.source === 'endpoint' ? '远程档位' : '支持档位'}：${caps.reasoningLevels.join(detailed ? '/' : ' / ')}` : '';
  const content = <>
    <Chip tone="sage">{formatTokenCount(caps.contextWindow)}{detailed ? '' : ' 上下文'}</Chip>
    <Chip>{formatTokenCount(caps.maxOutputTokens)} 输出</Chip>
    {caps.supportsVision && <Chip>视觉</Chip>}
    {caps.supportsReasoning && <Chip>{detailed ? '思考' : '深度思考'}</Chip>}
    {!detailed && caps.supportsTools && <Chip>工具</Chip>}
    {levels && <span className="settings-cap-source">{levels}</span>}
    {detailed && caps.source && <span className="settings-cap-source">{srcLabel}</span>}
    {suffix}
  </>;
  return detailed ? content : <div className="settings-cap-badges" aria-label="默认模型能力">{content}</div>;
}

export function SettingsDialog({ onClose, onSave, onOpenResearch }: {
  onOpenResearch: () => void; onClose: () => void; onSave: (settings: Settings) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const discardFocusRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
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
  const [connTest, setConnTest] = useState<{ busy: boolean; forId: string; text: string; ok: boolean }>({ busy: false, forId: '', text: '', ok: false });
  const [error, setError] = useState('');

  const dirty = useMemo(() => Boolean(draft && original && JSON.stringify(draft) !== JSON.stringify(original)), [draft, original]);
  const patchAccess = (p: Partial<AccessState>) => setAccess(prev => ({ ...prev, ...p }));
  const toggleEdit = (key: 'vendor' | 'tool', id: string) => setEditing(prev => ({ ...prev, [key]: prev[key] === id ? undefined : id }));
  const clearEdit = (key: 'vendor' | 'tool', id: string) => setEditing(prev => (prev[key] === id ? { ...prev, [key]: undefined } : prev));
  const changeSection = (next: SettingsSection) => { setSection(next); pane.current?.scrollTo(0, 0); };
  const leave = (action: () => void) => { if (!saving) (dirty ? setConfirmDiscard(() => action) : action()); };
  const close = () => { dialog.current?.close(); onClose(); };
  function addDraftItem<K extends 'vendors' | 'mcpServers'>(
    listKey: K, editKey: 'vendor' | 'tool', item: SettingsDraft[K][number], nextSec?: SettingsSection,
  ) {
    if (!draft) return;
    setDraft({ ...draft, [listKey]: [...draft[listKey], item] });
    setEditing(prev => ({ ...prev, [editKey]: item.id }));
    if (nextSec) changeSection(nextSec);
  }
  const abortable = <T,>(run: (signal: AbortSignal) => Promise<T>, onOk: (v: T) => void, onErr: () => void) => {
    const ctrl = new AbortController();
    void run(ctrl.signal).then(v => { if (!ctrl.signal.aborted) onOk(v); }, () => { if (!ctrl.signal.aborted) onErr(); });
    return () => ctrl.abort();
  };

  useEffect(() => dialog.current?.showModal(), []);
  useEffect(() => { if (confirmDiscard) discardFocusRef.current?.focus(); }, [confirmDiscard]);
  useEffect(() => {
    navRef.current?.querySelector<HTMLElement>('[aria-current="true"]')?.scrollIntoView?.({
      behavior: 'smooth', inline: 'center', block: 'nearest',
    });
  }, [section]);
  useEffect(() => abortable(
    signal => api<Settings>('/settings', { signal }),
    result => {
      const initial = draftFromSettings(result);
      setDraft(initial);
      setOriginal(initial);
      const first = initial.vendors[0];
      if (first && (!first.baseUrl.trim() || !first.models.length)) { setSection('vendors'); setEditing({ vendor: first.id }); }
    },
    () => setLoad(prev => ({ ...prev, failed: true })),
  ), [load.attempt]);
  useEffect(() => {
    patchAccess({ error: '', providers: undefined });
    return abortable(
      loadWorkspaceProviders,
      res => patchAccess({ providers: res.providers }),
      () => patchAccess({ error: '暂时读不到模型访问状态。' }),
    );
  }, [access.attempt]);

  async function changeProviderAccess(provider: WorkspaceProvider) {
    if (access.busy || saving) return;
    patchAccess({ busy: true, error: '' });
    try {
      const fresh = await loadWorkspaceProviders();
      const current = fresh.providers.find(item => matchesRecipient(provider, item));
      if (!current || current.authorized !== provider.authorized) {
        return patchAccess({ providers: fresh.providers, confirm: undefined, error: '模型访问状态已更新，请核对后再试。' });
      }
      const result = await updateWorkspaceProvider(current, !current.authorized);
      patchAccess({ providers: result.providers, confirm: undefined });
    } catch (failure) {
      patchAccess({ error: failure instanceof ApiError ? failure.message : '暂时无法更新模型访问状态。' });
    } finally { patchAccess({ busy: false }); }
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
  const newRecipients = routed.filter(({ model, current, changedKey }) =>
    !current?.authorized && (
      changedKey || !previousModels.some(p => matchesRecipient(model, p)) ||
      targets.some((id, idx) => id === model.id && previousTargets[idx] !== id)
    ),
  );

  async function testConnection(model: (typeof enabledModels)[number]) {
    if (connTest.busy || saving) return;
    const vendor = draft?.vendors.find(v => v.id === model.vendorId);
    setConnTest({ busy: true, forId: model.id, text: '', ok: false });
    try {
      const result = await api<DiscoverModelsResponse>('/settings/models', {
        method: 'POST',
        body: {
          vendorId: vendor?.id, id: model.id, baseUrl: model.baseUrl.trim(), protocol: model.protocol,
          ...(vendor?.apiKey.trim() ? { apiKey: vendor.apiKey.trim() } : {}),
        },
      });
      setConnTest({
        busy: false, forId: model.id, ok: true,
        text: result.models.length ? `连接正常，服务返回 ${result.models.length} 个可用模型。` : '连接正常，但服务返回了空的模型列表。',
      });
    } catch (failure) {
      setConnTest({
        busy: false, forId: model.id, ok: false,
        text: failure instanceof ApiError ? failure.message : '连接测试未通过，请核对地址与密钥。',
      });
    }
  }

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
      if (issue.itemId) setEditing(prev => ({ ...prev, [issue.section === 'vendors' ? 'vendor' : 'tool']: issue.itemId }));
      return setError(issue.message);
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
      try { window.dispatchEvent(new CustomEvent(SETTINGS_SAVED_EVENT, { detail: saved })); } catch { /* ignore */ }
      close();
    } catch (failure) {
      setError(failure instanceof ApiError ? failure.message : '现在无法保存学习设置。');
    } finally { setSaving(false); }
  }

  const renderRecipient = ({ model, current }: (typeof recipients)[number]) => (
    <div key={model.id} className="settings-card"><div className="settings-card-body settings-card-body--plain">
      <p><strong>{model.vendorName} · {model.model}</strong> · {access.providers ? (current?.authorized ? '已开放' : '未开放') : '访问状态待读取'}</p>
      <small>{friendlyServiceHost(model.baseUrl)}</small>
      {current && (access.confirm === current && !current.authorized ? (
        <div>
          <p>允许 {model.vendorName} 的 {model.model} 使用已开放的学习材料？</p>
          <Button type="button" size="sm" disabled={access.busy} onClick={() => void changeProviderAccess(current)}>允许使用</Button>
          <SmBtn type="button" onClick={() => patchAccess({ confirm: undefined })}>取消</SmBtn>
        </div>
      ) : (
        <SmBtn type="button" disabled={access.busy}
          onClick={() => (current.authorized ? void changeProviderAccess(current) : patchAccess({ confirm: current }))}>
          {current.authorized ? '撤回访问' : '开放访问'}
        </SmBtn>
      ))}
    </div></div>
  );

  const activeEffortInfo = activeModel ? remoteReasoningLevelsFor(activeModel) : null;
  const modelsSection = draft && (
    <Section id="model-config-title" title="模型配置" help="从已接入的供应商模型中选定默认模型，并按学习任务分别指派。"
      action={<SmBtn v="tonal" onClick={() => changeSection('vendors')}>管理供应商与筛选模型</SmBtn>}>
      {enabledModels.length === 0 ? (
        <div className="settings-empty">
          <p>还没有可用的模型。请先在「供应商」页面添加供应商并筛选模型。</p>
          <SmBtn v="filled" onClick={() => changeSection('vendors')}>去添加供应商</SmBtn>
        </div>
      ) : <>
        <div className="settings-card active"><div className="settings-card-body settings-card-body--plain">
          <Field label="默认模型">
            <select value={activeModel?.id ?? ''} disabled={saving}
              onChange={e => setDraft({ ...draft, activeProviderId: e.target.value })}><VendorModelOptions draft={draft} /></select>
          </Field>
          {activeModel?.capabilities && (
            <ModelBadges model={activeModel} suffix={<span className="settings-cap-source">来自 {activeModel.vendorName}</span>} />
          )}
          {activeModel && (
            <div className="field">
              <span>默认模型思考等级{activeEffortInfo?.fromEndpoint && activeEffortInfo.supported && '（来自远程目录）'}</span>
              <ReasoningSelect label="默认模型思考等级" item={activeModel} disabled={saving} onChange={reasoningEffort => setDraft({
                ...draft, vendors: draft.vendors.map(v => ({ ...v, models: patchById(v.models, activeModel.id, { reasoningEffort }) })),
              })} />
            </div>
          )}
          {activeModel && (
            <div className="settings-conn-test">
              <SmBtn v="tonal" disabled={saving} loading={connTest.busy && connTest.forId === activeModel.id}
                onClick={() => void testConnection(activeModel)}>测试连接</SmBtn>
              <span className="field-help">{friendlyServiceHost(activeModel.baseUrl)}</span>
              {connTest.forId === activeModel.id && connTest.text && (
                <p className={connTest.ok ? 'field-help' : 'error-text'} role="status">{connTest.text}</p>
              )}
            </div>
          )}
        </div></div>
        <div className="settings-subsection">
          <h4>可用学习材料</h4>
          {routed.map(renderRecipient)}
          {other.length > 0 && <Disclosure variant="inline" summary="其他已配置的模型">{other.map(renderRecipient)}</Disclosure>}
          {access.error && <p role="alert">
            {access.error}{' '}
            <Button type="button" size="sm" onClick={() => setAccess(prev => ({ ...prev, attempt: prev.attempt + 1 }))}>重新读取</Button>
          </p>}
          {access.providers && newRecipients.length > 0 && (
            <Field label={
              `确认将学习请求发给 ${newRecipients.map(({ model }) => `${model.vendorName} · ${model.model}`).join('、')}。首次使用的接收方可读取已开放的学习材料。`
            }>
              <input type="checkbox" checked={approvedDraft === draft}
                onChange={e => setApprovedDraft(e.target.checked ? draft : undefined)} />
            </Field>
          )}
        </div>
        <Disclosure className="settings-disclosure" variant="inline"
          summary="高级 · 分场景覆盖（为不同学习任务单独指派模型与思考等级）">
          <div className="settings-subsection">
            <p className="field-help">默认全部场景跟随上方默认模型；仅在确有差异需求时再展开覆盖，思考档位按所选模型的远程能力动态提供。</p>
            <div className="settings-list">
              {(Object.keys(taskLabels) as ModelTask[]).map(task => {
                const assignedId = draft.routes?.[task] ?? '';
                const effectiveModel = (assignedId ? enabledModels.find(m => m.id === assignedId) : activeModel) ?? activeModel;
                const taskEffort = draft.routeEfforts?.[task] ?? '';
                return (
                  <div className="settings-route-card" key={task}>
                    <div className="settings-route-meta">
                      <strong id={`settings-route-label-${task}`}>{taskLabels[task]}</strong><small>{taskDescriptions[task]}</small>
                    </div>
                    <div className="settings-route-controls">
                      <select aria-labelledby={`settings-route-label-${task}`} value={assignedId}
                        onChange={e => updateTaskRoute(task, e.target.value)}>
                        <option value="">跟随默认 · {activeModel ? `${activeModel.vendorName} / ${activeModel.model}` : ''}</option>
                        <VendorModelOptions draft={draft} />
                      </select>
                      <ReasoningSelect label={`${taskLabels[task]}思考等级`} item={effectiveModel} disabled={saving} taskEffort={taskEffort}
                        onChange={effort => setDraft({ ...draft, routeEfforts: patchRecord(draft.routeEfforts, task, effort) })} />
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </Disclosure>
      </>}
    </Section>
  );

  const vendorsSection = draft && (
    <Section id="vendors-title" title="模型供应商"
      help="配置接口地址与密钥后拉取并勾选需要的模型，再去「模型配置」指定默认与分任务模型。"
      action={<SmBtn v="tonal" icon={<Icon name="plus" />} disabled={draft.vendors.length >= 20}
        onClick={() => addDraftItem('vendors', 'vendor', newVendor(), 'vendors')}>添加供应商</SmBtn>}>
      <div className="settings-list" role="group" aria-label="供应商列表">
        {draft.vendors.map(vendor => (
          <VendorCard key={vendor.id} vendor={vendor} open={vendor.id === editing.vendor} totalModelsCount={enabledModels.length}
            disabled={saving} canRemove={draft.vendors.length > 1 && draft.vendors.some(v => v.id !== vendor.id && v.models.length > 0)}
            onToggle={() => toggleEdit('vendor', vendor.id)}
            onChange={u => setDraft(withUpdatedVendors(draft, patchById(draft.vendors, vendor.id, u)))}
            onRemove={() => {
              const remaining = draft.vendors.filter(v => v.id !== vendor.id);
              if (!remaining.some(v => v.models.length > 0)) return setError('至少需要保留一个供应商及一个已选模型。');
              setDraft(withUpdatedVendors(draft, remaining));
              clearEdit('vendor', vendor.id);
              setError('');
            }} />
        ))}
      </div>
    </Section>
  );

  const toolsSection = draft && (
    <Section id="mcp-title" title="连接器" help="统一管理 MCP 工具连接与外部知识库（如 Notion），勾选允许同伴调用的能力。"
      action={<SmBtn v="tonal" icon={<Icon name="plus" />} disabled={draft.mcpServers.length >= 100}
        onClick={() => addDraftItem('mcpServers', 'tool', newMcpServer())}>添加 MCP 连接</SmBtn>}>
      {!draft.mcpServers.length && <p className="settings-empty">还没有 MCP 工具连接。</p>}
      <div className="settings-list">
        {draft.mcpServers.map(server => (
          <McpCard key={server.id} server={server} disabled={saving} open={server.id === editing.tool}
            onToggle={() => toggleEdit('tool', server.id)}
            onChange={u => setDraft({ ...draft, mcpServers: patchById(draft.mcpServers, server.id, u) })}
            onRemove={() => {
              setDraft({ ...draft, mcpServers: draft.mcpServers.filter(s => s.id !== server.id) });
              clearEdit('tool', server.id);
            }} />
        ))}
      </div>
    </Section>
  );

  return (
    <dialog ref={dialog} className="settings-dialog settings-dialog--structured" aria-labelledby="settings-title" onClose={onClose}
      onCancel={e => { e.preventDefault(); if (confirmDiscard) setConfirmDiscard(undefined); else leave(close); }}>
      <header className="settings-dialog-header">
        <h2 id="settings-title">学习设置</h2>
        <button type="button" className="icon-button" aria-label="关闭学习设置" disabled={saving} onClick={() => leave(close)}>
          <Icon name="close" />
        </button>
      </header>
      <div className="settings-layout" inert={Boolean(confirmDiscard)}>
        <nav className="settings-nav" ref={navRef} aria-label="学习设置分区">
          {SECTIONS.map(item => (
            <button key={item.id} type="button" aria-current={section === item.id ? 'true' : undefined}
              disabled={saving} onClick={() => changeSection(item.id)}><Icon name={item.icon} />{item.label}</button>
          ))}
          <button type="button" className="settings-nav-ext" disabled={saving} onClick={() => leave(onOpenResearch)}>
            <Icon name="lock" />后台整理与隐私<Icon name="chevron" />
          </button>
        </nav>
        <div className="settings-dialog-body" ref={pane}>
          {section === 'tts' ? <CloudTtsSettings /> : section === 'pdf' ? <PdfReturnShortcutSettings /> : load.failed ? (
            <div className="settings-empty">
              <p role="alert">暂时无法读取学习设置。</p>
              <SmBtn v="tonal" onClick={() => setLoad(prev => ({ attempt: prev.attempt + 1, failed: false }))}>重新读取</SmBtn>
            </div>
          ) : !draft ? <p className="settings-empty" role="status">正在读取设置…</p> : (
            <form id="settings-dialog-form" noValidate onSubmit={e => void save(e)}>
              <fieldset disabled={saving} className="settings-form-fields">
                {section === 'models' && modelsSection}
                {section === 'vendors' && vendorsSection}
                {section === 'search' && <SearchSettings draft={draft} onChange={setDraft} />}
                {section === 'tools' && toolsSection}
              </fieldset>
            </form>
          )}
        </div>
      </div>
      {confirmDiscard ? (
        <div className="settings-dialog-actions" role="group" aria-label="确认放弃设置">
          <div className="settings-footer-meta"><p role="alert" className="settings-footer-status">离开会丢弃未保存的更改。</p></div>
          <div className="settings-footer-buttons">
            <button ref={discardFocusRef} type="button" className="m3-btn m3-btn--text"
              onClick={() => setConfirmDiscard(undefined)}>继续编辑</button>
            <Button variant="danger" onClick={confirmDiscard}>放弃更改</Button>
          </div>
        </div>
      ) : draft && (
        <div className="settings-dialog-actions">
          {error && <Banner tone="danger" className="settings-save-error">{error}</Banner>}
          <div className="settings-footer-meta">
            {updates.data && (
              <p className="settings-version-foot">v{updates.data.current.version}{updates.data.available && (
                <a href="/me?section=about"><span className="settings-update-pill">新版 v{updates.data.available.version}</span></a>
              )}</p>
            )}
            <p className="settings-footer-status" role="status">{saving ? '正在保存设置…' : dirty ? '有未保存的更改' : '所有更改已保存'}</p>
          </div>
          <div className="settings-footer-buttons">
            <Button variant="text" disabled={saving} onClick={() => leave(close)}>关闭</Button>
            <Button type="submit" form="settings-dialog-form" variant="filled" disabled={!dirty || saving} loading={saving}>保存设置</Button>
          </div>
        </div>
      )}
    </dialog>
  );
}

const SearchSettings = ({ draft, onChange }: { draft: SettingsDraft; onChange: (draft: SettingsDraft) => void }) => (
  <section className="settings-section" aria-labelledby="search-title">
    <h3 id="search-title">联网搜索公开资料</h3>
    <div className="settings-card settings-select-card"><div className="field">
      <strong>视觉呈现偏好</strong>
      <small id="settings-visual-mode-desc" className="field-help">自动模式会按需展示交互图解。想专心阅读时，可以选择纯文字。</small>
      <ConnectedGroup size="sm" roving ariaLabel="视觉呈现偏好" ariaDescribedBy="settings-visual-mode-desc" value={draft.visualMode}
        onChange={visualMode => onChange({ ...draft, visualMode })} options={[
          { value: 'auto', label: '自动（推荐）' }, { value: 'rich', label: '始终显示图解' }, { value: 'simple', label: '纯文字' },
        ]} />
    </div></div>
    <label className="settings-toggle settings-card">
      <span>
        <strong id="settings-search-label">允许联网查证公开资料</strong>
        <small id="settings-search-description">开启后，同伴只会在需要时检索公开网页，不会上传你的个人笔记。</small>
      </span>
      <input type="checkbox" role="switch" aria-labelledby="settings-search-label" aria-describedby="settings-search-description"
        checked={draft.allowSearch} onChange={e => onChange({ ...draft, allowSearch: e.target.checked })} />
    </label>
    <Disclosure className="settings-disclosure" summary="使用自己的联网搜索密钥（选填）">
      <SecretField label="搜索服务密钥" removeLabel="密钥" maxLength={8192} value={draft.exaKey} disabled={false}
        configured={draft.hasExaKey} markedRemove={draft.removeExaKey} placeholder={draft.hasExaKey ? '已配置 · 输入新密钥可替换' : '选填'}
        onPatch={(exaKey, removeExaKey) => onChange({ ...draft, exaKey, removeExaKey })} />
      <p className="field-help">{draft.removeExaKey ? '保存设置后会移除自定义密钥，改回默认免费搜索。' : '留空将使用内置免密钥搜索。'}</p>
    </Disclosure>
  </section>
);

function VendorCard({ vendor, open, canRemove, totalModelsCount, disabled, onToggle, onRemove, onChange }: {
  vendor: VendorDraft; open: boolean; canRemove: boolean; totalModelsCount: number; disabled: boolean;
  onToggle: () => void; onRemove: () => void; onChange: (update: Partial<VendorDraft>) => void;
}) {
  const [discover, setDiscover] = useState<{ busy: boolean; error: string; models: DiscoveredModel[] | null; filter: string }>({
    busy: false, error: '', models: null, filter: '',
  });
  const patchDiscover = (p: Partial<typeof discover>) => setDiscover(prev => ({ ...prev, ...p }));
  const [manualModel, setManualModel] = useState('');
  const [expandedModelId, setExpandedModelId] = useState<string>();
  const destinationChanged =
    vendor.hasKey && (vendor.protocol !== vendor.savedProtocol || !sameEndpoint(vendor.baseUrl, vendor.savedBaseUrl));
  const configured = vendorKeyConfigured(vendor);
  const trimmedUrl = vendor.baseUrl.trim();
  const missingV1 = /^https?:\/\/(?:api\.deepseek\.com|api\.openai\.com|127\.0\.0\.1:11434|localhost:11434)\/?$/i.test(trimmedUrl);
  const looksAnthropicKey = vendor.apiKey.trim().startsWith('sk-ant-') && vendor.protocol !== 'anthropic';
  const selectedIds = useMemo(() => new Set(vendor.models.map(m => m.model)), [vendor.models]);

  const makeModel = (model: string, displayName: string, capabilities?: ModelCapabilities, name = vendor.name): VendorModelDraft => ({
    id: newLocalId('provider'), model, label: `${name || '供应商'} · ${displayName}`,
    reasoningEffort: capabilities?.supportsReasoning && capabilities.reasoningLevels?.includes('high') ? 'high' : 'default',
    ...(capabilities ? { capabilities } : {}),
  });

  const fetchModels = async () => {
    if (!trimmedUrl || discover.busy) return;
    patchDiscover({ busy: true, error: '' });
    try {
      const result = await api<DiscoverModelsResponse>('/settings/models', {
        method: 'POST',
        body: {
          vendorId: vendor.id, id: vendor.models[0]?.id, baseUrl: trimmedUrl, protocol: vendor.protocol,
          ...(vendor.apiKey.trim() ? { apiKey: vendor.apiKey.trim() } : {}),
        },
      });
      const byId = new Map(result.models.map(m => [m.id, m.capabilities]));
      onChange({ models: vendor.models.map(item => (byId.has(item.model) ? { ...item, capabilities: byId.get(item.model)! } : item)) });
      setDiscover({
        busy: false, models: result.models, filter: '',
        error: result.models.length ? '' : '服务端返回了空的模型列表，你可以直接在下方手动添加模型名称。',
      });
    } catch (failure) {
      patchDiscover({ busy: false, error: failure instanceof ApiError ? failure.message : '无法拉取模型列表，请检查地址与密钥。' });
    }
  };
  const toggleDiscoveredModel = (item: DiscoveredModel) => {
    const exists = vendor.models.find(m => m.model === item.id);
    if (!exists) return onChange({ models: [...vendor.models, makeModel(item.id, item.displayName, item.capabilities)] });
    if (totalModelsCount > 1) onChange({ models: vendor.models.filter(m => m.id !== exists.id) });
  };
  const addManualModel = () => {
    const id = manualModel.trim();
    if (!id || selectedIds.has(id)) return;
    onChange({ models: [...vendor.models, makeModel(id, id)] });
    setManualModel('');
  };
  const updateModel = (id: string, patch: Partial<VendorModelDraft>) => onChange({ models: patchById(vendor.models, id, patch) });
  const updateCaps = (item: VendorModelDraft, patch: Partial<ModelCapabilities>) =>
    updateModel(item.id, { capabilities: { ...(item.capabilities ?? DEFAULT_CAPS), ...patch, source: 'manual' } });
  function updateNumericCap(
    item: VendorModelDraft, key: 'contextWindow' | 'maxOutputTokens' | 'autoCompactTokenLimit', raw: string, min: number, max: number,
  ) {
    if (!raw.trim()) {
      if (key !== 'autoCompactTokenLimit') return;
      const { autoCompactTokenLimit: _, ...rest } = item.capabilities ?? DEFAULT_CAPS;
      return updateModel(item.id, { capabilities: { ...rest, source: 'manual' } });
    }
    const n = Math.floor(Number(raw));
    if (Number.isFinite(n) && n >= min) updateCaps(item, { [key]: Math.min(max, n) });
  }
  const visibleDiscovered = useMemo(() => {
    if (!discover.models) return [];
    const q = discover.filter.trim().toLowerCase();
    return q ? discover.models.filter(m => m.id.toLowerCase().includes(q) || m.displayName.toLowerCase().includes(q)) : discover.models;
  }, [discover.models, discover.filter]);

  const renderSelectedModel = (item: VendorModelDraft) => {
    const caps = item.capabilities;
    const paramsOpen = expandedModelId === item.id;
    const numFields = [
      ['contextWindow', '上下文窗口（tokens）', 1024, 10_000_000, 1024, caps?.contextWindow ?? DEFAULT_CAPS.contextWindow],
      ['maxOutputTokens', '最大输出（tokens）', 128, 2_000_000, 256, caps?.maxOutputTokens ?? DEFAULT_CAPS.maxOutputTokens],
      ['autoCompactTokenLimit', '自动压缩阈值（tokens，可选）', 1024, caps?.contextWindow ?? 10_000_000, 1024,
        caps?.autoCompactTokenLimit ?? '', '默认可用窗口 85%'],
    ] as const;
    return (
      <div key={item.id} className="settings-selected-model-row">
        <div className="settings-selected-model-head">
          <div className="settings-selected-model-info"><strong>{item.model}</strong>{caps && <ModelBadges model={item} detailed />}</div>
          <div className="settings-card-actions">
            <SmBtn disabled={disabled} onClick={() => setExpandedModelId(paramsOpen ? undefined : item.id)}>
              {paramsOpen ? '收起参数' : '参数'}
            </SmBtn>
            {totalModelsCount > 1 && <SmBtn disabled={disabled} onClick={() => {
              onChange({ models: vendor.models.filter(m => m.id !== item.id) });
              if (expandedModelId === item.id) setExpandedModelId(undefined);
            }}>移除</SmBtn>}
          </div>
        </div>
        {paramsOpen && (
          <div className="settings-grid settings-selected-model-params">
            <div className="field">
              <span>思考等级</span>
              <ReasoningSelect label={`${item.model} 思考等级`} item={item} disabled={disabled}
                onChange={reasoningEffort => updateModel(item.id, { reasoningEffort })} />
            </div>
            {numFields.map(([key, label, min, max, step, value, placeholder]) => (
              <TextField key={key} label={label} type="number" min={min} max={max} step={step} disabled={disabled} value={value}
                placeholder={placeholder} onValue={v => updateNumericCap(item, key, v, min, max)} />
            ))}
            <div className="field"><span>模型能力</span><div className="settings-cap-toggles">
              {CAP_FLAGS.map(([key, label, fallback]) => (
                <label key={key}>
                  <input type="checkbox" checked={caps ? Boolean(caps[key]) : fallback} disabled={disabled}
                    onChange={e => updateCaps(item, { [key]: e.target.checked })} /> {label}
                </label>
              ))}
            </div></div>
          </div>
        )}
      </div>
    );
  };

  return (
    <ExpandableCard open={open} closedLabel="配置与筛选" disabled={disabled} onToggle={onToggle}
      removeLabel={canRemove ? '移除供应商' : undefined} onRemove={canRemove ? onRemove : undefined}
      head={<div className="settings-vendor-summary">
        <strong>{vendor.name || '未命名供应商'}</strong><small>{vendor.baseUrl.trim() ? friendlyServiceHost(vendor.baseUrl) : '待填写接口地址'}</small>
      </div>}
      badges={<>
        <Chip tone={vendor.models.length > 0 ? 'sage' : 'amber'}>已选 {vendor.models.length} 个模型</Chip>
        {!configured && !vendor.apiKey.trim() && <Chip tone="amber">未配密钥</Chip>}
      </>}>
      <div className="settings-presets" role="group" aria-label="快捷供应商预设">
        <span className="field-help">快速填充：</span>
        {VENDOR_PRESETS.map(p => (
          <Chip key={p.id} selected={sameEndpoint(vendor.baseUrl, p.baseUrl)} onClick={() => onChange({
            name: p.name, baseUrl: p.baseUrl, protocol: p.protocol,
            models: vendor.models.length ? vendor.models : [makeModel(p.defaultModel, p.defaultModel, undefined, p.name)],
          })}>{p.name}</Chip>
        ))}
      </div>
      <div className="settings-grid">
        <TextField label="供应商名称" maxLength={120} value={vendor.name} disabled={disabled} onValue={name => onChange({ name })} />
        <div className="field">
          <span>接口格式</span>
          <ConnectedGroup size="sm" roving ariaLabel="供应商接口格式" value={vendor.protocol} onChange={protocol => onChange({ protocol })}
            options={[
              { value: 'openai', label: 'OpenAI 兼容', disabled },
              { value: 'anthropic', label: 'Anthropic（Claude）', disabled },
            ]} />
        </div>
      </div>
      <TextField label="接口地址" type="url" required maxLength={2000} value={vendor.baseUrl} placeholder="https://api.deepseek.com/v1"
        disabled={disabled} onValue={baseUrl => onChange({ baseUrl })} />
      {missingV1 && (
        <SmartHint text={<>该服务接口通常需要以 <code>/v1</code> 结尾</>} actionLabel="自动补全 /v1"
          onAction={() => onChange({ baseUrl: `${trimmedUrl.replace(/\/+$/, '')}/v1` })} />
      )}
      <SecretField label="API 密钥" removeLabel="密钥" maxLength={8192} allowReveal describedBy={`${vendor.id}-key-help`}
        value={vendor.apiKey} disabled={disabled} configured={configured} markedRemove={vendor.removeKey}
        placeholder={configured ? '已保存 · 输入新密钥可替换' : '粘贴 API 密钥（本地模型可留空）'}
        onPatch={(apiKey, removeKey) => onChange({ apiKey, removeKey })}
        extra={looksAnthropicKey && (
          <SmartHint text="检测到 Claude 密钥格式，是否切换为 Anthropic 接口格式？" actionLabel="一键切换"
            onAction={() => onChange({ protocol: 'anthropic' })} />
        )} />
      <p className="field-help" id={`${vendor.id}-key-help`}>
        {vendor.removeKey ? '保存设置后会移除密钥。'
          : destinationChanged ? '接口地址或格式已变更，请核对新服务对应的密钥。'
          : configured ? '已安全保存密钥，该供应商下筛选的所有模型共用此密钥。' : '需要身份验证时填写，保存后不再明文显示。'}
      </p>
      <div className="settings-model-filter-block">
        <SectionHeading h4 title="筛选启用模型" help="勾选的模型会自动配置上下文窗口与能力，并出现在「模型配置」中供选择。"
          action={<SmBtn v="tonal" loading={discover.busy} disabled={disabled || !trimmedUrl || discover.busy}
            onClick={() => void fetchModels()}>{discover.busy ? '拉取中…' : discover.models ? '刷新模型列表' : '拉取并筛选模型'}</SmBtn>} />
        {discover.error && <p className="error-text" role="alert">{discover.error}</p>}
        {!!discover.models?.length && (
          <div className="settings-model-picker" aria-label="从供应商筛选模型">
            <div className="settings-model-picker-head">
              <input type="search" value={discover.filter} placeholder={`搜索 ${discover.models.length} 个模型并勾选启用…`}
                onChange={e => patchDiscover({ filter: e.target.value })} />
              <SmBtn onClick={() => patchDiscover({ models: null })}>收起列表</SmBtn>
            </div>
            <div className="settings-model-list" role="group" aria-label="勾选模型">
              {visibleDiscovered.slice(0, 80).map(item => {
                const checked = selectedIds.has(item.id);
                return (
                  <label key={item.id} className={`settings-model-option settings-model-check${checked ? ' selected' : ''}`}>
                    <input type="checkbox" checked={checked} disabled={disabled || (checked && totalModelsCount <= 1)}
                      onChange={() => toggleDiscoveredModel(item)} />
                    <div className="settings-model-check-body">
                      <span className="settings-model-title">
                        <strong>{item.displayName}</strong>{item.displayName !== item.id && <code>{item.id}</code>}
                      </span>
                      <span className="settings-model-meta">
                        {formatTokenCount(item.capabilities.contextWindow)} 上下文 · 输出 {formatTokenCount(item.capabilities.maxOutputTokens)}
                        {CAP_FLAGS.map(([key, label]) => (item.capabilities[key] ? ` · ${label}` : '')).join('')}
                      </span>
                    </div>
                  </label>
                );
              })}
              {!visibleDiscovered.length && <p className="field-help">没有匹配的模型。</p>}
            </div>
          </div>
        )}
        <div className="settings-selected-models">{vendor.models.map(renderSelectedModel)}</div>
        <div className="settings-secret-row">
          <input type="text" maxLength={200} value={manualModel} disabled={disabled} placeholder="手动输入模型 ID 添加（如 deepseek-chat）"
            onChange={e => setManualModel(e.target.value)} onKeyDown={e => {
              if (!isImeComposing(e) && e.key === 'Enter') { e.preventDefault(); addManualModel(); }
            }} />
          <SmBtn v="tonal" disabled={disabled || !manualModel.trim() || selectedIds.has(manualModel.trim())}
            onClick={addManualModel}>添加模型 ID</SmBtn>
        </div>
      </div>
    </ExpandableCard>
  );
}

function McpCard({ server, disabled, open, onToggle, onChange, onRemove }: {
  open: boolean; onToggle: () => void; server: McpDraft; disabled: boolean;
  onChange: (update: Partial<McpDraft>) => void; onRemove: () => void;
}) {
  const [browsing, setBrowsing] = useState(false);
  const [browseErr, setBrowseErr] = useState('');
  const destinationChanged = !sameEndpoint(server.url, server.savedUrl);
  const configured = tokenConfigured(server);
  const tools = parseAllowedTools(server.allowedToolsText);
  async function browseTools() {
    setBrowsing(true);
    setBrowseErr('');
    try {
      const token = server.removeToken ? '' : server.token.trim();
      const found = await api<{ name: string }[]>('/settings/mcp-tools', {
        method: 'POST',
        body: { id: server.id, url: server.url.trim(), ...(token || server.removeToken ? { token } : {}) },
      });
      const merged = [...new Set([...tools, ...found.map(t => t.name)])];
      onChange({ allowedToolsText: merged.join(', '), allowedTools: merged });
    } catch {
      setBrowseErr('读取工具失败，请核对服务地址和访问令牌。');
    } finally {
      setBrowsing(false);
    }
  }
  return (
    <ExpandableCard inactive={!server.enabled} open={open} closedLabel="编辑" disabled={disabled}
      onToggle={onToggle} removeLabel="移除连接" onRemove={onRemove}
      head={<label className="settings-choice">
        <input type="checkbox" checked={server.enabled} disabled={disabled} onChange={e => onChange({ enabled: e.target.checked })} />
        <span><strong>{server.label || '未命名连接'}</strong><small>{tools.length ? `${tools.length} 个已选工具` : '未选择工具'}</small></span>
      </label>}>
      <TextField label="名称" maxLength={120} value={server.label ?? ''} placeholder="可选" disabled={disabled}
        onValue={label => onChange({ label })} />
      <TextField label="工具连接地址" type="url" required maxLength={2000} value={server.url} placeholder="https://example.com/tools"
        disabled={disabled} onValue={url => onChange({ url, allowedToolsText: '', allowedTools: [] })} />
      <SecretField label="访问令牌" removeLabel="令牌" maxLength={4096} value={server.token} disabled={disabled}
        configured={configured} markedRemove={server.removeToken} placeholder={configured ? '已配置，留空保持不变' : '选填'}
        onPatch={(token, removeToken) => onChange({ token, removeToken })} />
      {server.removeToken && <p role="status" className="field-help">保存设置后会移除访问令牌。</p>}
      {destinationChanged && server.hasToken && !server.removeToken && <p role="status" className="field-help">地址已变更，请重新输入新地址对应的访问令牌。</p>}
      <TextField label="允许使用的工具（逗号分隔，留空表示暂不启用）" maxLength={1000} value={server.allowedToolsText}
        placeholder="如 search_notes, fetch_reference" disabled={disabled}
        onValue={allowedToolsText => onChange({ allowedToolsText, allowedTools: parseAllowedTools(allowedToolsText) })} />
      <SmBtn v="text" disabled={disabled || browsing || !server.url.trim()} onClick={() => void browseTools()}>
        {browsing ? '正在读取工具…' : '自动读取可用工具'}
      </SmBtn>
      {browseErr && <p role="alert" className="field-help">{browseErr}</p>}
    </ExpandableCard>
  );
}
