import { lazy, Suspense, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, type DiscoveredModel, type DiscoverModelsResponse, type ModelCapabilities, type Settings } from './api';
import { Icon } from './icons';
import { CloudTtsSettings } from './CloudTtsSettings';
import { McpToolPicker } from './mcp-tool-picker';
import { taskDescriptions, taskLabels, type ModelTask } from './model-route';
import { writeStoredVisualMode } from './presentation/visual-mode';
import { allEnabledModels, draftFromSettings, newLocalId, newMcpServer, newVendor, parseAllowedTools, sameEndpoint, settingsPayload, tokenConfigured, vendorKeyConfigured, type McpDraft, type SettingsDraft, type VendorDraft, type VendorModelDraft, } from './settings-draft';
import { useUpdates } from './shell/update-signal';
import { Banner, Button, Chip, Disclosure, isImeComposing } from './ui';
import { PdfReturnShortcutSettings } from './workbook-v2/PdfExportReturnControls-settings';
import { loadWorkspaceProviders, updateWorkspaceProvider, type WorkspaceProvider } from './workspace-access';
import './settings.css';
function TextField({ label, maxLength, value, disabled, placeholder, onText, type = 'text', required = false }: {
    label: string;
    maxLength: number;
    value: string;
    disabled: boolean;
    placeholder?: string;
    onText: (value: string) => void;
    type?: 'text' | 'url' | 'password';
    required?: boolean;
}) {
    return <label className="field">
    <span>{label}</span>
    <input type={type} maxLength={maxLength} value={value} disabled={disabled} required={required} {...(placeholder ? { placeholder } : {})} onChange={event => onText(event.target.value)}/>
  </label>;
}
function SettingsHeading({ id, title, help, action }: {
    id: string;
    title: string;
    help: string;
    action?: React.ReactNode;
}) {
    return <div className="settings-section-heading"><div><h3 id={id}>{title}</h3><p className="field-help">{help}</p></div>{action}</div>;
}
function VendorModelOptions({ draft }: {
    draft: SettingsDraft;
}) {
    return draft.vendors.filter(v => v.models.length > 0).map(vendor => (<optgroup key={vendor.id} label={vendor.name || '自定义供应商'}>
      {vendor.models.map(item => <option key={item.id} value={item.id}>
        {item.model}{item.capabilities ? `（${formatTokenCount(item.capabilities.contextWindow)}）` : ''}
      </option>)}
    </optgroup>));
}
function EffortOptions({ model, extra }: {
    model: VendorModelDraft | undefined;
    extra?: string;
}) {
    return effortChoicesFor(model, extra).map(effort => <option key={effort} value={effort}>{formatEffortOption(effort)}</option>);
}
function ModelBadges({ model, detailed = false }: {
    model: VendorModelDraft;
    detailed?: boolean;
}) {
    const caps = model.capabilities;
    if (!caps)
        return null;
    const body = <>
    <Chip tone="sage">{formatTokenCount(caps.contextWindow)}{detailed ? '' : ' 上下文'}</Chip>
    <Chip>{formatTokenCount(caps.maxOutputTokens)} 输出</Chip>
    {caps.supportsVision && <Chip>视觉</Chip>}
    {caps.supportsReasoning && <Chip>{detailed ? '思考' : '深度思考'}</Chip>}
    {!detailed && caps.supportsTools && <Chip>工具</Chip>}
    {caps.reasoningLevels && caps.reasoningLevels.length > 0 && <span className="settings-cap-source">
      {detailed ? '档位：' : `${caps.source === 'endpoint' ? '远程档位' : '支持档位'}：`}{caps.reasoningLevels.join(detailed ? '/' : ' / ')}
    </span>}
    {detailed && caps.source && <span className="settings-cap-source">
      {caps.source === 'endpoint' ? '自动同步' : caps.source === 'manual' ? '已微调' : '标准目录'}
    </span>}
  </>;
    return detailed ? body : <div className="settings-cap-badges">{body}</div>;
}
function NumberField({ label, min, max, step, value, placeholder, disabled, onNumber }: {
    label: string;
    min: number;
    max: number;
    step: number;
    value: number | '';
    placeholder?: string;
    disabled: boolean;
    onNumber: (n: number | undefined) => void;
}) {
    return <label className="field">
    <span>{label}</span>
    <input type="number" min={min} max={max} step={step} disabled={disabled} value={value} {...(placeholder ? { placeholder } : {})} onChange={event => {
            if (!event.target.value.trim()) {
                onNumber(undefined);
                return;
            }
            const n = Math.floor(Number(event.target.value));
            if (Number.isFinite(n) && n >= min)
                onNumber(Math.min(max, n));
        }}/>
  </label>;
}
function ReasoningSelect({ item, disabled, onChange }: {
    item: VendorModelDraft;
    disabled: boolean;
    onChange: (effort: string) => void;
}) {
    const info = remoteReasoningLevelsFor(item);
    return <select value={info.supported ? item.reasoningEffort : 'default'} disabled={disabled || !info.supported} onChange={event => onChange(event.target.value)}>
    {!info.supported ? <option value="default">该模型无可选思考档位</option> : <EffortOptions model={item}/>}
  </select>;
}
function Collapse({ open, children }: {
    open: boolean;
    children: React.ReactNode;
}) {
    return <div className="m3e-collapse" data-open={open} inert={!open}><div className="m3e-collapse-inner">{children}</div></div>;
}
function SecretRemoveButton({ marked, disabled, label, onToggle }: {
    marked: boolean;
    disabled: boolean;
    label: string;
    onToggle: () => void;
}) {
    return <Button variant="text" size="sm" disabled={disabled} onClick={onToggle}>{marked ? `保留已有${label}` : `移除已有${label}`}</Button>;
}
export const SETTINGS_SAVED_EVENT = 'mangekyo:settings-saved';
const NotionSettings = lazy(() => import('./notion-settings').then(m => ({ default: m.NotionSettings })));
const VENDOR_PRESETS: readonly {
    id: string;
    name: string;
    baseUrl: string;
    defaultModel: string;
    protocol: VendorDraft['protocol'];
}[] = [
    { id: 'deepseek', name: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', defaultModel: 'deepseek-chat', protocol: 'openai' },
    { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', defaultModel: 'gpt-4o', protocol: 'openai' },
    { id: 'anthropic', name: 'Claude', baseUrl: 'https://api.anthropic.com', defaultModel: 'claude-sonnet-4-5', protocol: 'anthropic' },
    { id: 'ollama', name: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', defaultModel: 'qwen2.5:14b', protocol: 'openai' },
];
const effortLabels: Record<string, string> = {
    default: '跟随服务默认值',
    low: 'low · 低',
    medium: 'medium · 中',
    high: 'high · 高',
    xhigh: 'xhigh · 很高',
    max: 'max · 最高',
    ultra: 'ultra · 极限',
};
function formatEffortOption(effort: string): string {
    return effortLabels[effort] ?? effort;
}
function remoteReasoningLevelsFor(model: VendorModelDraft | undefined): {
    supported: boolean;
    levels: string[];
    fromEndpoint: boolean;
} {
    const caps = model?.capabilities;
    if (!caps)
        return { supported: true, levels: ['low', 'medium', 'high'], fromEndpoint: false };
    if (caps.supportsReasoning === false)
        return { supported: false, levels: [], fromEndpoint: caps.source === 'endpoint' };
    if (caps.reasoningLevels && caps.reasoningLevels.length > 0) {
        return { supported: true, levels: [...caps.reasoningLevels], fromEndpoint: caps.source === 'endpoint' };
    }
    if (caps.source === 'endpoint') {
        return { supported: false, levels: [], fromEndpoint: true };
    }
    return { supported: true, levels: ['low', 'medium', 'high'], fromEndpoint: false };
}
function formatTokenCount(tokens: number | undefined): string {
    if (!tokens || !Number.isFinite(tokens))
        return '未知';
    if (tokens >= 1000000) {
        const m = tokens / 1000000;
        return `${Number.isInteger(m) ? m : m.toFixed(m >= 10 ? 0 : 1)}M`;
    }
    if (tokens >= 1000)
        return `${Math.round(tokens / 1000)}K`;
    return String(tokens);
}
const sections = [
    { id: 'models', label: '模型配置', icon: 'activity' },
    { id: 'tts', label: '云端语音', icon: 'today' },
    { id: 'vendors', label: '供应商', icon: 'chat' },
    { id: 'search', label: '联网搜索', icon: 'search' },
    { id: 'tools', label: '连接器', icon: 'settings' },
    { id: 'pdf', label: 'iPad 快捷指令', icon: 'settings' },
] as const;
type SettingsSection = typeof sections[number]['id'];
function isDraftDirty(draft: SettingsDraft | undefined, original: SettingsDraft | undefined): boolean {
    if (!draft || !original)
        return false;
    return JSON.stringify(draft) !== JSON.stringify(original);
}
function modelTargets(draft?: SettingsDraft) {
    const fallback = draft?.activeProviderId;
    return [fallback, ...(Object.keys(taskLabels) as ModelTask[]).map(task => draft?.routes?.[task] ?? fallback)];
}

function matchesRecipient(model: Pick<WorkspaceProvider, 'id' | 'model' | 'baseUrl' | 'protocol'>, recipient: Pick<WorkspaceProvider, 'id' | 'model' | 'baseUrl' | 'protocol'>) {
    return recipient.id === model.id && recipient.model.trim() === model.model.trim()
        && sameEndpoint(recipient.baseUrl, model.baseUrl) && recipient.protocol === model.protocol;
}

export function SettingsDialog({ onClose, onSave, onOpenResearch }: {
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
    const [editingVendor, setEditingVendor] = useState<string>();
    const [editingTool, setEditingTool] = useState<string>();
    const [section, setSection] = useState<SettingsSection>('models');
    const [loadAttempt, retryLoad] = useState(0);
    const [readFailed, setReadFailed] = useState(false);
    const [confirmDiscard, setConfirmDiscard] = useState<(() => void)>();
    const [saving, setSaving] = useState(false);
    const [providers, setProviders] = useState<WorkspaceProvider[]>();
    const [accessAttempt, retryAccess] = useState(0);
    const [accessError, setAccessError] = useState('');
    const [accessBusy, setAccessBusy] = useState(false);
    const [confirmAccess, setConfirmAccess] = useState<WorkspaceProvider>();
    const [approvedDraft, setApprovedDraft] = useState<SettingsDraft>();
    const [error, setError] = useState('');
    const dirty = useMemo(() => isDraftDirty(draft, original), [draft, original]);
    function changeSection(next: SettingsSection) {
        setSection(next);
        pane.current?.scrollTo(0, 0);
    }
    function leave(action: () => void) {
        if (saving)
            return;
        if (dirty)
            setConfirmDiscard(() => action);
        else
            action();
    }
    useEffect(() => {
        dialog.current?.showModal();
    }, []);
    useEffect(() => {
        if (confirmDiscard)
            discardFocusRef.current?.focus();
    }, [confirmDiscard]);
    useEffect(() => {
        const controller = new AbortController();
        api<Settings>('/settings', { signal: controller.signal }).then(result => {
            if (controller.signal.aborted)
                return;
            const initial = draftFromSettings(result);
            setDraft(initial);
            setOriginal(initial);
            const firstVendor = initial.vendors[0];
            if (firstVendor && (!firstVendor.baseUrl.trim() || firstVendor.models.length === 0)) {
                setSection('vendors');
                setEditingVendor(firstVendor.id);
            }
        }).catch(() => {
            if (!controller.signal.aborted)
                setReadFailed(true);
        });
        return () => controller.abort();
    }, [loadAttempt]);
    useEffect(() => {
        const controller = new AbortController();
        setAccessError('');
        setProviders(undefined);
        loadWorkspaceProviders(controller.signal).then(result => {
            if (!controller.signal.aborted) setProviders(result.providers);
        }).catch(() => {
            if (!controller.signal.aborted) setAccessError('暂时读不到模型访问状态。');
        });
        return () => controller.abort();
    }, [accessAttempt]);

    async function changeProviderAccess(provider: WorkspaceProvider) {
        if (accessBusy || saving) return;
        setAccessBusy(true);
        setAccessError('');
        try {
            const fresh = await loadWorkspaceProviders();
            const current = fresh.providers.find(item => matchesRecipient(provider, item));
            if (!current || current.authorized !== provider.authorized) {
                setProviders(fresh.providers);
                setConfirmAccess(undefined);
                setAccessError('模型访问状态已更新，请核对后再试。');
                return;
            }
            const result = await updateWorkspaceProvider(current, !current.authorized);
            setProviders(result.providers);
            setConfirmAccess(undefined);
        } catch (failure) {
            setAccessError(failure instanceof ApiError ? failure.message : '暂时无法更新模型访问状态。');
        } finally {
            setAccessBusy(false);
        }
    }

    function close() {
        dialog.current?.close();
        onClose();
    }
    function updateVendor(id: string, update: Partial<VendorDraft>) {
        if (!draft)
            return;
        const nextVendors = draft.vendors.map(vendor => (vendor.id === id ? { ...vendor, ...update } : vendor));
        const flat = nextVendors.flatMap(v => v.models);
        const activeProviderId = flat.some(m => m.id === draft.activeProviderId)
            ? draft.activeProviderId
            : (flat[0]?.id ?? draft.activeProviderId);
        const routes = Object.fromEntries(Object.entries(draft.routes ?? {}).filter(([, pid]) => flat.some(m => m.id === pid)));
        setDraft({ ...draft, vendors: nextVendors, activeProviderId, routes });
    }
    function addVendor() {
        if (!draft)
            return;
        const created = newVendor();
        setDraft({ ...draft, vendors: [...draft.vendors, created] });
        setEditingVendor(created.id);
        changeSection('vendors');
    }
    function removeVendor(id: string) {
        if (!draft)
            return;
        const remaining = draft.vendors.filter(v => v.id !== id);
        const remainingModels = remaining.flatMap(v => v.models);
        if (!remainingModels.length) {
            setError('至少需要保留一个供应商及一个已选模型。');
            return;
        }
        const activeProviderId = remainingModels.some(m => m.id === draft.activeProviderId)
            ? draft.activeProviderId
            : remainingModels[0]!.id;
        const routes = Object.fromEntries(Object.entries(draft.routes ?? {}).filter(([, pid]) => remainingModels.some(m => m.id === pid)));
        setDraft({ ...draft, vendors: remaining, activeProviderId, routes });
        if (editingVendor === id)
            setEditingVendor(undefined);
        setError('');
    }
    function updateModelById(modelId: string, patch: Partial<VendorModelDraft>) {
        if (!draft)
            return;
        setDraft({
            ...draft,
            vendors: draft.vendors.map(v => ({
                ...v,
                models: v.models.map(m => (m.id === modelId ? { ...m, ...patch } : m)),
            })),
        });
    }
    function changeMcp(id: string, update: Partial<McpDraft>) {
        if (!draft)
            return;
        setDraft({ ...draft, mcpServers: draft.mcpServers.map(server => (server.id === id ? { ...server, ...update } : server)) });
    }
    function addMcp() {
        if (!draft)
            return;
        const created = newMcpServer();
        setDraft({ ...draft, mcpServers: [...draft.mcpServers, created] });
        setEditingTool(created.id);
    }
    function removeMcp(id: string) {
        if (!draft)
            return;
        setDraft({ ...draft, mcpServers: draft.mcpServers.filter(server => server.id !== id) });
        if (editingTool === id)
            setEditingTool(undefined);
    }
    async function save(event: FormEvent) {
        event.preventDefault();
        if (!draft || saving || accessBusy)
            return;
        setError('');
        for (const vendor of draft.vendors) {
            if (!vendor.baseUrl.trim() || !validAddress(vendor.baseUrl)) {
                changeSection('vendors');
                setEditingVendor(vendor.id);
                setError(`请为「${vendor.name || '未命名供应商'}」填写有效的接口地址。`);
                return;
            }
            if (vendor.models.length === 0) {
                changeSection('vendors');
                setEditingVendor(vendor.id);
                setError(`请在「${vendor.name || '未命名供应商'}」中至少筛选或添加一个模型，或移除该供应商。`);
                return;
            }
            if (vendor.models.some(m => !m.model.trim())) {
                changeSection('vendors');
                setEditingVendor(vendor.id);
                setError(`「${vendor.name || '未命名供应商'}」存在空白模型名称。`);
                return;
            }
        }
        const enabledCount = draft.vendors.reduce((acc, v) => acc + v.models.length, 0);
        if (enabledCount === 0) {
            changeSection('vendors');
            setError('请至少添加一个供应商并筛选一个模型。');
            return;
        }
        if (enabledCount > 100) {
            changeSection('vendors');
            setError('已启用的模型总数不能超过 100 个。');
            return;
        }
        for (const server of draft.mcpServers) {
            if (!server.url.trim() || !validAddress(server.url)) {
                changeSection('tools');
                setEditingTool(server.id);
                setError('请填写有效的连接器地址。');
                return;
            }
        }
        if (newRecipients.length && (!providers || approvedDraft !== draft)) {
            changeSection('models');
            if (!providers) setError('读到模型访问状态后即可保存这次切换。');
            return;
        }
        setSaving(true);
        try {
            const saved = await api<Settings>('/settings', { method: 'PUT', body: settingsPayload(draft) });
            const synced = draftFromSettings(saved);
            setDraft(synced);
            setOriginal(synced);
            onSave(saved);
            if (saved.visualMode)
                writeStoredVisualMode(saved.visualMode);
            try {
                window.dispatchEvent(new CustomEvent(SETTINGS_SAVED_EVENT, { detail: saved }));
            }
            catch { }
            close();
        }
        catch (failure) {
            setError(failure instanceof ApiError ? failure.message : '现在无法保存学习设置。');
        }
        finally {
            setSaving(false);
        }
    }
    const enabledModels = useMemo(() => (draft ? allEnabledModels(draft) : []), [draft]);
    const activeModel = enabledModels.find(m => m.id === draft?.activeProviderId) ?? enabledModels[0];
    const targets = modelTargets(draft);
    const previousTargets = modelTargets(original);
    const previous = original ? allEnabledModels(original) : [];
    const recipients = enabledModels.map(model => {
        const vendor = draft?.vendors.find(v => v.id === model.vendorId);
        const changedKey = Boolean(vendor?.removeKey || vendor?.apiKey.trim());
        const current = changedKey ? undefined : providers?.find(provider => matchesRecipient(model, provider));
        return { model, current, changedKey };
    });
    const routed = recipients.filter(({ model }) => targets.includes(model.id));
    const other = recipients.filter(({ model }) => !targets.includes(model.id));
    const newRecipients = routed.filter(({ model, current, changedKey }) => !current?.authorized &&
        (changedKey || !previous.some(p => matchesRecipient(model, p)) ||
            targets.some((id, index) => id === model.id && previousTargets[index] !== id)));

    const renderRecipient = ({ model, current }: typeof recipients[number]) => (
        <div key={model.id} className="settings-card">
          <div className="settings-card-body settings-card-body--plain">
          <p><strong>{model.vendorName} · {model.model}</strong> · {providers
            ? current?.authorized ? '已开放' : '未开放' : '访问状态待读取'}</p>
          <small>{model.baseUrl}</small>
          {current && (confirmAccess === current && !current.authorized ? <div>
            <p>允许 {model.vendorName} 的 {model.model} 使用已开放的学习材料？</p>
            <Button type="button" size="sm" disabled={accessBusy} onClick={() => void changeProviderAccess(current)}>允许使用</Button>
            <Button type="button" variant="text" size="sm" onClick={() => setConfirmAccess(undefined)}>取消</Button>
          </div> : <Button type="button" variant="text" size="sm" disabled={accessBusy}
            onClick={() => current.authorized ? void changeProviderAccess(current) : setConfirmAccess(current)}>
            {current.authorized ? '撤回访问' : '开放访问'}
          </Button>)}
          </div>
        </div>
    );
    return (<dialog ref={dialog} className="settings-dialog settings-dialog--structured" aria-labelledby="settings-title" onClose={onClose} onCancel={event => {
            event.preventDefault();
            if (confirmDiscard)
                setConfirmDiscard(undefined);
            else
                leave(close);
        }}>
      <header className="settings-dialog-header">
        <h2 id="settings-title">学习设置</h2>
        <button type="button" className="icon-button" aria-label="关闭学习设置" disabled={saving} onClick={() => leave(close)}>
          <Icon name="close"/>
        </button>
      </header>
      <div className="settings-layout" inert={!!confirmDiscard}>
        <nav className="settings-nav" aria-label="学习设置分区">
          {sections.map(item => (<button key={item.id} type="button" aria-current={section === item.id ? 'true' : undefined} disabled={saving} onClick={() => changeSection(item.id)}>
              <Icon name={item.icon}/>
              {item.label}
            </button>))}
          <button type="button" className="settings-nav-ext" disabled={saving} onClick={() => leave(onOpenResearch)}>
            <Icon name="today"/>后台整理与隐私<Icon name="chevron"/>
          </button>
        </nav>

        <div className="settings-dialog-body" ref={pane}>
          {section === 'tts' ? <CloudTtsSettings /> : section === 'pdf' ? <PdfReturnShortcutSettings /> : readFailed ? (<div className="settings-empty">
              <p role="alert">暂时无法读取学习设置。</p>
              <Button variant="tonal" size="sm" onClick={() => { setReadFailed(false); retryLoad(a => a + 1); }}>
                重新读取
              </Button>
            </div>) : !draft ? (<p className="settings-empty" role="status">正在读取设置…</p>) : (<form id="settings-dialog-form" noValidate onSubmit={event => void save(event)}>
              <fieldset disabled={saving} className="settings-form-fields">
                {section === 'models' && (<section className="settings-section" aria-labelledby="model-config-title">
                    <SettingsHeading id="model-config-title" title="模型配置" help="从已接入的供应商模型中选定默认模型，并按学习任务分别指派。" action={<Button variant="tonal" size="sm" onClick={() => changeSection('vendors')}>管理供应商与筛选模型</Button>}/>

                    {enabledModels.length === 0 ? (<div className="settings-empty">
                        <p>还没有可用的模型。请先在「供应商」页面添加供应商并筛选模型。</p>
                        <Button variant="filled" size="sm" onClick={() => changeSection('vendors')}>
                          去添加供应商
                        </Button>
                      </div>) : (<>
                        <div className="settings-card active">
                          <div className="settings-card-body settings-card-body--plain">
                            <label className="field">
                              <span>默认模型</span>
                              <select value={activeModel?.id ?? ''} disabled={saving} onChange={event => setDraft({ ...draft, activeProviderId: event.target.value })}>
                                <VendorModelOptions draft={draft}/>
                              </select>
                            </label>

                            {activeModel?.capabilities && (<div className="settings-cap-badges" aria-label="默认模型能力">
                                <ModelBadges model={activeModel}/>
                                <span className="settings-cap-source">来自 {activeModel.vendorName}</span>
                              </div>)}

                            {activeModel && (() => {
                        const info = remoteReasoningLevelsFor(activeModel);
                        return (<label className="field">
                                  <span>默认模型思考等级{info.fromEndpoint && info.supported ? '（来自远程目录）' : ''}</span>
                                  <select value={info.supported ? activeModel.reasoningEffort : 'default'} disabled={saving || !info.supported} onChange={event => updateModelById(activeModel.id, { reasoningEffort: event.target.value })}>
                                    {!info.supported ? (<option value="default">该模型无可选思考档位</option>) : (<EffortOptions model={activeModel}/>)}
                                  </select>
                                </label>);
                    })()}
                          </div>
                        </div>

                        <div className="settings-subsection">
                          <h4>可用学习材料</h4>
                          {routed.map(renderRecipient)}
                          {other.length > 0 && <Disclosure variant="inline" summary="其他已配置的模型">
                            {other.map(renderRecipient)}
                          </Disclosure>}
                          {accessError && <p role="alert">{accessError}{' '}
                            <Button type="button" size="sm" onClick={() => retryAccess(n => n + 1)}>重新读取</Button></p>}
                          {providers && newRecipients.length > 0 && <label className="field">
                            <span>确认将学习请求发给 {newRecipients.map(({ model }) => `${model.vendorName} · ${model.model}`).join('、')}。首次使用的接收方可读取已开放的学习材料。</span>
                            <input type="checkbox" checked={approvedDraft === draft}
                              onChange={event => setApprovedDraft(event.target.checked ? draft : undefined)}/>
                          </label>}
                        </div>

                        <div className="settings-subsection">
                          <h4>按场景分配模型与思考等级</h4>
                          <p className="field-help">
                            覆盖全部 8 类 AI 场景，可为每个场景单独指定模型与思考等级；思考档位直接按所选模型的远程能力动态提供。
                          </p>
                          <div className="settings-list">
                            {(Object.keys(taskLabels) as ModelTask[]).map(task => {
                        const assignedId = draft.routes?.[task] ?? '';
                        const effectiveModel = (assignedId ? enabledModels.find(m => m.id === assignedId) : activeModel) ?? activeModel;
                        const effortInfo = remoteReasoningLevelsFor(effectiveModel);
                        const taskEffort = draft.routeEfforts?.[task] ?? '';
                        const effectiveDefaultLabel = effectiveModel ? formatEffortOption(effectiveModel.reasoningEffort) : '默认';
                        return (<div className="settings-route-card" key={task}>
                                  <div className="settings-route-meta">
                                    <strong id={`settings-route-label-${task}`}>{taskLabels[task]}</strong>
                                    <small>{taskDescriptions[task]}</small>
                                  </div>
                                  <div className="settings-route-controls">
                                    <select aria-labelledby={`settings-route-label-${task}`} value={assignedId} onChange={event => {
                                const nextId = event.target.value;
                                const routes = { ...draft.routes };
                                if (nextId)
                                    routes[task] = nextId;
                                else
                                    delete routes[task];
                                const nextModel = (nextId ? enabledModels.find(m => m.id === nextId) : activeModel) ?? activeModel;
                                const nextInfo = remoteReasoningLevelsFor(nextModel);
                                const routeEfforts = { ...draft.routeEfforts };
                                const curEffort = routeEfforts[task];
                                if (curEffort && (!nextInfo.supported || (curEffort !== 'default' && !nextInfo.levels.includes(curEffort)))) {
                                    delete routeEfforts[task];
                                }
                                setDraft({ ...draft, routes, routeEfforts });
                            }}>
                                      <option value="">跟随默认 · {activeModel ? `${activeModel.vendorName} / ${activeModel.model}` : ''}</option>
                                      <VendorModelOptions draft={draft}/>
                                    </select>
                                    <select className="settings-route-effort" aria-label={`${taskLabels[task]}思考等级`} value={effortInfo.supported ? taskEffort : ''} disabled={saving || !effortInfo.supported} onChange={event => {
                                const routeEfforts = { ...draft.routeEfforts };
                                if (event.target.value)
                                    routeEfforts[task] = event.target.value;
                                else
                                    delete routeEfforts[task];
                                setDraft({ ...draft, routeEfforts });
                            }}>
                                      {!effortInfo.supported ? (<option value="">无思考档位</option>) : (<>
                                          <option value="">跟随模型默认（{effectiveDefaultLabel}）</option>
                                          <EffortOptions model={effectiveModel} extra={taskEffort}/>
                                        </>)}
                                    </select>
                                  </div>
                                </div>);
                    })}
                          </div>
                        </div>
                      </>)}
                  </section>)}

                {section === 'vendors' && (<section className="settings-section" aria-labelledby="vendors-title">
                    <SettingsHeading id="vendors-title" title="模型供应商" help="配置接口地址与密钥后拉取并勾选需要的模型，再去「模型配置」指定默认与分任务模型。" action={<Button variant="tonal" size="sm" icon={<Icon name="plus"/>} disabled={draft.vendors.length >= 20} onClick={addVendor}>添加供应商</Button>}/>
                    <div className="settings-list" role="group" aria-label="供应商列表">
                      {draft.vendors.map(vendor => (<VendorCard key={vendor.id} vendor={vendor} open={vendor.id === editingVendor} canRemove={draft.vendors.length > 1 && draft.vendors.some(v => v.id !== vendor.id && v.models.length > 0)} totalModelsCount={enabledModels.length} disabled={saving} onToggle={() => setEditingVendor(editingVendor === vendor.id ? undefined : vendor.id)} onRemove={() => removeVendor(vendor.id)} onChange={update => updateVendor(vendor.id, update)}/>))}
                    </div>
                  </section>)}

                {section === 'search' && <SearchSettings draft={draft} onChange={setDraft}/>}

                {section === 'tools' && (<section className="settings-section" aria-labelledby="mcp-title">
                    <SettingsHeading id="mcp-title" title="连接器" help="统一管理 MCP 工具连接与外部知识库（如 Notion），勾选允许同伴调用的能力。" action={<Button variant="tonal" size="sm" icon={<Icon name="plus"/>} disabled={draft.mcpServers.length >= 100} onClick={addMcp}>添加 MCP 连接</Button>}/>
                    {!draft.mcpServers.length && <p className="settings-empty">还没有 MCP 工具连接。</p>}
                    <div className="settings-list">
                      {draft.mcpServers.map(server => (<McpCard key={server.id} server={server} disabled={saving} open={server.id === editingTool} onToggle={() => setEditingTool(editingTool === server.id ? undefined : server.id)} onChange={update => changeMcp(server.id, update)} onRemove={() => removeMcp(server.id)}/>))}
                    </div>
                  </section>)}
              </fieldset>
            </form>)}

          {draft && section === 'tools' && (<section className="settings-section settings-connector-notion" aria-label="Notion 连接器">
              <div className="settings-subsection">
                <h4>Notion 知识库连接器</h4>
                <p className="field-help">连接你的 Notion 页面或数据库作为只读参考来源，变更会即时保存。</p>
              </div>
              <Suspense fallback={<p className="field-help" role="status">正在加载 Notion 连接器…</p>}>
                <NotionSettings />
              </Suspense>
            </section>)}
        </div>
      </div>

      {confirmDiscard ? (<div className="settings-dialog-actions" role="group" aria-label="确认放弃设置">
          <p role="alert" className="settings-footer-status">离开会丢弃未保存的更改。</p>
          <button ref={discardFocusRef} type="button" className="m3-btn m3-btn--text" onClick={() => setConfirmDiscard(undefined)}>
            继续编辑
          </button>
          <Button variant="danger" onClick={confirmDiscard}>放弃更改</Button>
        </div>) : draft && (<div className="settings-dialog-actions">
          {error && <Banner tone="danger" className="settings-save-error">{error}</Banner>}
          <div className="settings-footer-meta">
            {updates.data && (<p className="settings-version-foot">
                v{updates.data.current.version}
                {updates.data.available && (<a href="/me?section=about">
                    <span className="settings-update-pill">新版 v{updates.data.available.version}</span>
                  </a>)}
              </p>)}
            <p className="settings-footer-status" role="status">
              {saving ? '正在保存设置…' : dirty ? '有未保存的更改' : '所有更改已保存'}
            </p>
          </div>
          <Button variant="text" disabled={saving} onClick={() => leave(close)}>关闭</Button>
          <Button type="submit" form="settings-dialog-form" variant="filled" disabled={!dirty || saving} loading={saving}>
            保存设置
          </Button>
        </div>)}
    </dialog>);
}
function effortChoicesFor(model: VendorModelDraft | undefined, extraEffort?: string): string[] {
    const info = remoteReasoningLevelsFor(model);
    if (!info.supported)
        return ['default'];
    const set = new Set<string>(['default', ...info.levels]);
    if (model?.reasoningEffort && (model.reasoningEffort === 'default' || info.levels.includes(model.reasoningEffort))) {
        set.add(model.reasoningEffort);
    }
    if (extraEffort)
        set.add(extraEffort);
    return [...set];
}
function validAddress(value: string) {
    if (!URL.canParse(value.trim()))
        return false;
    const url = new URL(value.trim());
    return url.protocol === 'http:' || url.protocol === 'https:';
}
function SearchSettings({ draft, onChange }: {
    draft: SettingsDraft;
    onChange: (draft: SettingsDraft) => void;
}) {
    return (<section className="settings-section" aria-labelledby="search-title">
      <h3 id="search-title">联网搜索公开资料</h3>
      <label className="settings-toggle settings-card">
        <span>
          <strong id="settings-visual-mode-label">视觉呈现偏好（GenUI 2.0）</strong>
          <small id="settings-visual-mode-desc">自动按学科需要呈现交互图解与微画布；切至简洁纯文模式后不再弹出复杂微应用。</small>
        </span>
        <select aria-labelledby="settings-visual-mode-label" aria-describedby="settings-visual-mode-desc" value={draft.visualMode} onChange={event => onChange({ ...draft, visualMode: event.target.value as SettingsDraft['visualMode'] })}>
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
        <input type="checkbox" role="switch" aria-labelledby="settings-search-label" aria-describedby="settings-search-description" checked={draft.allowSearch} onChange={event => onChange({ ...draft, allowSearch: event.target.checked })}/>
      </label>
      <Disclosure className="settings-disclosure" summary="使用自己的联网搜索密钥（选填）">
        <label className="field">
          <span>搜索服务密钥</span>
          <input type="password" maxLength={8192} autoComplete="new-password" value={draft.exaKey} placeholder={draft.hasExaKey ? '已配置 · 输入新密钥可替换' : '选填'} disabled={draft.removeExaKey} onChange={event => onChange({ ...draft, exaKey: event.target.value, removeExaKey: false })}/>
        </label>
        <p className="field-help">
          {draft.removeExaKey ? '保存设置后会移除自定义密钥，改回默认免费搜索。' : '留空将使用内置免密钥搜索。'}
        </p>
        {(draft.hasExaKey || draft.removeExaKey) && (<Button variant="text" size="sm" onClick={() => onChange({ ...draft, exaKey: '', removeExaKey: !draft.removeExaKey })}>
            {draft.removeExaKey ? '保留已有密钥' : '移除已有密钥'}
          </Button>)}
      </Disclosure>
    </section>);
}
function VendorCard({ vendor, open, canRemove, totalModelsCount, disabled, onToggle, onRemove, onChange }: {
    vendor: VendorDraft;
    open: boolean;
    canRemove: boolean;
    totalModelsCount: number;
    disabled: boolean;
    onToggle: () => void;
    onRemove: () => void;
    onChange: (update: Partial<VendorDraft>) => void;
}) {
    const [showKey, setShowKey] = useState(false);
    const [discovering, setDiscovering] = useState(false);
    const [discoverError, setDiscoverError] = useState('');
    const [discovered, setDiscovered] = useState<DiscoveredModel[] | null>(null);
    const [modelFilter, setModelFilter] = useState('');
    const [manualModel, setManualModel] = useState('');
    const [expandedModelId, setExpandedModelId] = useState<string>();
    const destinationChanged = vendor.hasKey && (vendor.protocol !== vendor.savedProtocol || !sameEndpoint(vendor.baseUrl, vendor.savedBaseUrl));
    const configured = vendorKeyConfigured(vendor);
    const trimmedUrl = vendor.baseUrl.trim();
    const missingV1 = /^https?:\/\/(?:api\.deepseek\.com|api\.openai\.com|127\.0\.0\.1:11434|localhost:11434)\/?$/i.test(trimmedUrl);
    const looksAnthropicKey = vendor.apiKey.trim().startsWith('sk-ant-') && vendor.protocol !== 'anthropic';
    const selectedIds = useMemo(() => new Set(vendor.models.map(m => m.model)), [vendor.models]);
    async function fetchModels() {
        if (!trimmedUrl || discovering)
            return;
        setDiscovering(true);
        setDiscoverError('');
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
            setDiscovered(result.models);
            setModelFilter('');
            // Auto-sync endpoint capabilities onto already-selected models from this vendor.
            const byId = new Map(result.models.map(m => [m.id, m]));
            const refreshed = vendor.models.map(item => {
                const hit = byId.get(item.model);
                if (!hit)
                    return item;
                return { ...item, capabilities: hit.capabilities };
            });
            onChange({ models: refreshed });
            if (result.models.length === 0)
                setDiscoverError('服务端返回了空的模型列表，你可以直接在下方手动添加模型名称。');
        }
        catch (failure) {
            setDiscoverError(failure instanceof ApiError ? failure.message : '无法拉取模型列表，请检查地址与密钥。');
        }
        finally {
            setDiscovering(false);
        }
    }
    function toggleDiscoveredModel(item: DiscoveredModel) {
        const exists = vendor.models.find(m => m.model === item.id);
        if (exists) {
            if (totalModelsCount <= 1)
                return;
            onChange({ models: vendor.models.filter(m => m.id !== exists.id) });
            return;
        }
        const levels = item.capabilities.reasoningLevels;
        const defaultEffort = !item.capabilities.supportsReasoning
            ? 'default'
            : levels?.includes('high')
                ? 'high'
                : 'default';
        onChange({
            models: [
                ...vendor.models,
                {
                    id: newLocalId('provider'),
                    model: item.id,
                    label: `${vendor.name || '供应商'} · ${item.displayName}`,
                    reasoningEffort: defaultEffort,
                    capabilities: item.capabilities,
                },
            ],
        });
    }
    function addManualModel() {
        const id = manualModel.trim();
        if (!id || selectedIds.has(id))
            return;
        onChange({
            models: [
                ...vendor.models,
                {
                    id: newLocalId('provider'),
                    model: id,
                    label: `${vendor.name || '供应商'} · ${id}`,
                    reasoningEffort: 'default',
                },
            ],
        });
        setManualModel('');
    }
    function updateModel(modelId: string, patch: Partial<VendorModelDraft>) {
        onChange({
            models: vendor.models.map(m => (m.id === modelId ? { ...m, ...patch } : m)),
        });
    }
    function removeModel(modelId: string) {
        if (totalModelsCount <= 1)
            return;
        onChange({ models: vendor.models.filter(m => m.id !== modelId) });
        if (expandedModelId === modelId)
            setExpandedModelId(undefined);
    }
    function updateModelCaps(item: VendorModelDraft, patch: Partial<ModelCapabilities>) {
        const base: ModelCapabilities = item.capabilities ?? {
            contextWindow: 128000,
            maxOutputTokens: 8192,
            supportsVision: false,
            supportsReasoning: false,
            supportsTools: true,
        };
        updateModel(item.id, { capabilities: { ...base, ...patch, source: 'manual' } });
    }
    const visibleDiscovered = useMemo(() => {
        if (!discovered)
            return [];
        const q = modelFilter.trim().toLowerCase();
        return q
            ? discovered.filter(m => m.id.toLowerCase().includes(q) || m.displayName.toLowerCase().includes(q))
            : discovered;
    }, [discovered, modelFilter]);
    return (<div className="settings-card">
      <div className="settings-card-head">
        <div className="settings-vendor-summary">
          <strong>{vendor.name || '未命名供应商'}</strong>
          <small>{vendor.baseUrl || '待填写接口地址'}</small>
        </div>
        <div className="settings-card-actions">
          <Chip tone={vendor.models.length > 0 ? 'sage' : 'amber'}>已选 {vendor.models.length} 个模型</Chip>
          {!configured && !vendor.apiKey.trim() && <Chip tone="amber">未配密钥</Chip>}
          <Button variant="text" size="sm" aria-expanded={open} disabled={disabled} onClick={onToggle}>
            {open ? '收起' : '配置与筛选'}
          </Button>
        </div>
      </div>

      <div className="m3e-collapse" data-open={open} inert={!open}>
        <div className="m3e-collapse-inner">
          <div className="settings-card-body">
            <div className="settings-presets" role="group" aria-label="快捷供应商预设">
              <span className="field-help">快速填充：</span>
              {VENDOR_PRESETS.map(preset => (<Chip key={preset.id} selected={sameEndpoint(vendor.baseUrl, preset.baseUrl)} onClick={() => onChange({
                name: preset.name,
                baseUrl: preset.baseUrl,
                protocol: preset.protocol,
                models: vendor.models.length
                    ? vendor.models
                    : [{ id: newLocalId('provider'), model: preset.defaultModel, label: `${preset.name} · ${preset.defaultModel}`, reasoningEffort: 'default' }],
            })}>
                  {preset.name}
                </Chip>))}
            </div>

            <div className="settings-grid">
              <TextField label="供应商名称" maxLength={120} value={vendor.name} disabled={disabled} onText={name => onChange({ name })}/>
              <label className="field">
                <span>接口格式</span>
                <select value={vendor.protocol} disabled={disabled} onChange={event => onChange({ protocol: event.target.value === 'anthropic' ? 'anthropic' : 'openai' })}>
                  <option value="openai">OpenAI 兼容（多数服务）</option>
                  <option value="anthropic">Anthropic（Claude）</option>
                </select>
              </label>
            </div>

            <TextField label="接口地址" type="url" required maxLength={2000} value={vendor.baseUrl} placeholder="https://api.deepseek.com/v1" disabled={disabled} onText={baseUrl => onChange({ baseUrl })}/>
            {missingV1 && (<div className="settings-smart-hint">
                <span>该服务接口通常需要以 <code>/v1</code> 结尾</span>
                <Button variant="tonal" size="sm" onClick={() => onChange({ baseUrl: `${trimmedUrl.replace(/\/+$/, '')}/v1` })}>
                  自动补全 /v1
                </Button>
              </div>)}

            <label className="field">
              <span>API 密钥</span>
              <div className="settings-secret-row">
                <input type={showKey ? 'text' : 'password'} maxLength={8192} autoComplete="new-password" aria-describedby={`${vendor.id}-key-help`} value={vendor.apiKey} disabled={disabled || vendor.removeKey} placeholder={configured ? '已保存 · 输入新密钥可替换' : '粘贴 API 密钥（本地模型可留空）'} onChange={event => onChange({ apiKey: event.target.value, removeKey: false })}/>
                {vendor.apiKey.length > 0 && (<Button variant="text" size="sm" onClick={() => setShowKey(v => !v)}>
                    {showKey ? '隐藏' : '显示'}
                  </Button>)}
              </div>
            </label>

            {looksAnthropicKey && (<div className="settings-smart-hint">
                <span>检测到 Claude 密钥格式，是否切换为 Anthropic 接口格式？</span>
                <Button variant="tonal" size="sm" onClick={() => onChange({ protocol: 'anthropic' })}>
                  一键切换
                </Button>
              </div>)}

            {(configured || vendor.removeKey) && (<SecretRemoveButton marked={vendor.removeKey} disabled={disabled} label="密钥" onToggle={() => onChange({ apiKey: '', removeKey: !vendor.removeKey })}/>)}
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
                <Button variant="tonal" size="sm" loading={discovering} disabled={disabled || !trimmedUrl || discovering} onClick={() => void fetchModels()}>
                  {discovering ? '拉取中…' : discovered ? '刷新模型列表' : '拉取并筛选模型'}
                </Button>
              </div>

              {discoverError && <p className="error-text" role="alert">{discoverError}</p>}

              {discovered && discovered.length > 0 && (<div className="settings-model-picker" aria-label="从供应商筛选模型">
                  <div className="settings-model-picker-head">
                    <input type="search" value={modelFilter} placeholder={`搜索 ${discovered.length} 个模型并勾选启用…`} onChange={event => setModelFilter(event.target.value)}/>
                    <Button variant="text" size="sm" onClick={() => setDiscovered(null)}>收起列表</Button>
                  </div>
                  <div className="settings-model-list" role="group" aria-label="勾选模型">
                    {visibleDiscovered.slice(0, 80).map(item => {
                const checked = selectedIds.has(item.id);
                const disableUncheck = checked && totalModelsCount <= 1;
                return (<label key={item.id} className={`settings-model-option settings-model-check${checked ? ' selected' : ''}`}>
                          <input type="checkbox" checked={checked} disabled={disabled || disableUncheck} onChange={() => toggleDiscoveredModel(item)}/>
                          <div className="settings-model-check-body">
                            <span className="settings-model-title">
                              <strong>{item.displayName}</strong>
                              {item.displayName !== item.id && <code>{item.id}</code>}
                            </span>
                            <span className="settings-model-meta">
                              {formatTokenCount(item.capabilities.contextWindow)} 上下文 · 输出 {formatTokenCount(item.capabilities.maxOutputTokens)}
                              {item.capabilities.supportsVision ? ' · 视觉' : ''}
                              {item.capabilities.supportsReasoning ? ' · 深度思考' : ''}
                              {item.capabilities.supportsTools ? ' · 工具' : ''}
                            </span>
                          </div>
                        </label>);
            })}
                    {visibleDiscovered.length === 0 && <p className="field-help">没有匹配的模型。</p>}
                  </div>
                </div>)}

              <div className="settings-selected-models">
                {vendor.models.map(item => {
            const caps = item.capabilities;
            const paramsOpen = expandedModelId === item.id;
            return (<div key={item.id} className="settings-selected-model-row">
                      <div className="settings-selected-model-head">
                        <div className="settings-selected-model-info">
                          <strong>{item.model}</strong>
                          {caps && (<ModelBadges model={item} detailed/>)}
                        </div>
                        <div className="settings-card-actions">
                          <Button variant="text" size="sm" disabled={disabled} onClick={() => setExpandedModelId(paramsOpen ? undefined : item.id)}>
                            {paramsOpen ? '收起参数' : '参数'}
                          </Button>
                          {totalModelsCount > 1 && (<Button variant="text" size="sm" disabled={disabled} onClick={() => removeModel(item.id)}>
                              移除
                            </Button>)}
                        </div>
                      </div>

                      {paramsOpen && (<div className="settings-grid settings-selected-model-params">
                          <label className="field">
                            <span>思考等级</span>
                            <ReasoningSelect item={item} disabled={disabled} onChange={effort => updateModel(item.id, { reasoningEffort: effort })}/>
                          </label>
                          <NumberField label="上下文窗口（tokens）" min={1024} max={10000000} step={1024} disabled={disabled} value={caps?.contextWindow ?? 128000} onNumber={n => n !== undefined && updateModelCaps(item, { contextWindow: n })}/>
                          <NumberField label="最大输出（tokens）" min={128} max={2000000} step={256} disabled={disabled} value={caps?.maxOutputTokens ?? 8192} onNumber={n => n !== undefined && updateModelCaps(item, { maxOutputTokens: n })}/>
                          <NumberField label="自动压缩阈值（tokens，可选）" min={1024} max={caps?.contextWindow ?? 10000000} step={1024} disabled={disabled} placeholder="默认可用窗口 85%" value={caps?.autoCompactTokenLimit ?? ''} onNumber={n => {
                        if (n === undefined) {
                            const rest = { ...(caps ?? { contextWindow: 128000, maxOutputTokens: 8192, supportsVision: false, supportsReasoning: false, supportsTools: true }) };
                            delete rest.autoCompactTokenLimit;
                            updateModel(item.id, { capabilities: { ...rest, source: 'manual' } });
                        }
                        else
                            updateModelCaps(item, { autoCompactTokenLimit: n });
                    }}/>
                          <div className="field">
                            <span>模型能力</span>
                            <div className="settings-cap-toggles">
                              <label><input type="checkbox" checked={Boolean(caps?.supportsVision)} disabled={disabled} onChange={e => updateModelCaps(item, { supportsVision: e.target.checked })}/> 视觉</label>
                              <label><input type="checkbox" checked={Boolean(caps?.supportsReasoning)} disabled={disabled} onChange={e => updateModelCaps(item, { supportsReasoning: e.target.checked })}/> 深度思考</label>
                              <label><input type="checkbox" checked={caps?.supportsTools ?? true} disabled={disabled} onChange={e => updateModelCaps(item, { supportsTools: e.target.checked })}/> 工具</label>
                            </div>
                          </div>
                        </div>)}
                    </div>);
        })}
              </div>

              <div className="settings-secret-row">
                <input type="text" maxLength={200} value={manualModel} disabled={disabled} placeholder="手动输入模型 ID 添加（如 deepseek-chat）" onChange={event => setManualModel(event.target.value)} onKeyDown={event => {
            if (isImeComposing(event))
                return;
            if (event.key === 'Enter') {
                event.preventDefault();
                addManualModel();
            }
        }}/>
                <Button variant="tonal" size="sm" disabled={disabled || !manualModel.trim() || selectedIds.has(manualModel.trim())} onClick={addManualModel}>
                  添加模型 ID
                </Button>
              </div>
            </div>

            {canRemove && (<Button variant="danger" size="sm" disabled={disabled} onClick={onRemove}>移除供应商</Button>)}
          </div>
        </div>
      </div>
    </div>);
}
function McpCard({ server, disabled, open, onToggle, onChange, onRemove }: {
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
    return (<div className={`settings-card${server.enabled ? '' : ' inactive'}`}>
      <div className="settings-card-head">
        <label className="settings-choice">
          <input type="checkbox" checked={server.enabled} disabled={disabled} onChange={event => onChange({ enabled: event.target.checked })}/>
          <span>
            <strong>{server.label || '未命名连接'}</strong>
            <small>{tools.length ? `${tools.length} 个已选工具` : '未选择工具'}</small>
          </span>
        </label>
        <div className="settings-card-actions">
          <Button variant="text" size="sm" aria-expanded={open} disabled={disabled} onClick={onToggle}>
            {open ? '收起' : '编辑'}
          </Button>
        </div>
      </div>
      <div className="m3e-collapse" data-open={open} inert={!open}>
        <div className="m3e-collapse-inner">
          <div className="settings-card-body">
            <TextField label="名称" maxLength={120} value={server.label ?? ''} placeholder="可选" disabled={disabled} onText={label => onChange({ label })}/>
            <TextField label="工具连接地址" type="url" required maxLength={2000} value={server.url} placeholder="https://example.com/tools" disabled={disabled} onText={url => onChange({ url, allowedToolsText: '', allowedTools: [] })}/>
            <label className="field">
              <span>访问令牌</span>
              <input type="password" maxLength={4096} autoComplete="new-password" value={server.token} disabled={disabled || server.removeToken} placeholder={configured ? '已配置，留空保持不变' : '选填'} onChange={event => onChange({ token: event.target.value, removeToken: false })}/>
            </label>
            {(configured || server.removeToken) && (<SecretRemoveButton marked={server.removeToken} disabled={disabled} label="令牌" onToggle={() => onChange({ token: '', removeToken: !server.removeToken })}/>)}
            {server.removeToken && <p role="status" className="field-help">保存设置后会移除访问令牌。</p>}
            {destinationChanged && server.hasToken && !server.removeToken && (<p className="field-help">地址已变更，请重新输入新地址对应的访问令牌。</p>)}
            <McpToolPicker server={server} disabled={disabled} onChange={onChange}/>
            <Button variant="danger" size="sm" disabled={disabled} onClick={onRemove}>移除连接</Button>
          </div>
        </div>
      </div>
    </div>);
}

