import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { api, ApiError, type DiscoveredModel, type DiscoverModelsResponse, type ModelCapabilities, type Settings } from './api';
import { Icon } from './icons';
import { McpToolPicker } from './mcp-tool-picker';
import { taskLabels, type ModelTask } from './model-route';
import {
  draftFromSettings,
  keyConfigured,
  newMcpServer,
  newProvider,
  parseAllowedTools,
  sameEndpoint,
  settingsPayload,
  tokenConfigured,
  type McpDraft,
  type ProviderDraft,
  type SettingsDraft,
} from './settings-draft';
import { useUpdates } from './shell/update-signal';
import { Banner, Button, Chip, Disclosure } from './ui';
import './settings.css';

export const SETTINGS_SAVED_EVENT = 'mangekyo:settings-saved';

const PROVIDER_PRESETS: readonly {
  id: string;
  label: string;
  baseUrl: string;
  model: string;
  protocol: ProviderDraft['protocol'];
}[] = [
  { id: 'deepseek', label: 'DeepSeek', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', protocol: 'openai' },
  { id: 'openai', label: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o', protocol: 'openai' },
  { id: 'anthropic', label: 'Claude', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-4-5', protocol: 'anthropic' },
  { id: 'ollama', label: '本地 Ollama', baseUrl: 'http://127.0.0.1:11434/v1', model: 'qwen2.5:14b', protocol: 'openai' },
];

const effortLabels: Record<string, string> = {
  default: '跟随服务默认值',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
  ultra: '极限',
};

function formatTokenCount(tokens: number | undefined): string {
  if (!tokens || !Number.isFinite(tokens)) return '未知';
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(m >= 10 ? 0 : 1)}M`;
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`;
  return String(tokens);
}

function sameCapabilities(a?: ModelCapabilities, b?: ModelCapabilities): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

const sections = [
  { id: 'models', label: '模型', icon: 'chat' },
  { id: 'tasks', label: '任务分配', icon: 'activity' },
  { id: 'search', label: '联网搜索', icon: 'search' },
  { id: 'tools', label: '扩展工具', icon: 'settings' },
] as const;
type SettingsSection = typeof sections[number]['id'];

function isDraftDirty(draft: SettingsDraft | undefined, original: SettingsDraft | undefined): boolean {
  if (!draft || !original) return false;
  if (
    draft.activeProviderId !== original.activeProviderId ||
    draft.allowSearch !== original.allowSearch ||
    draft.exaKey !== original.exaKey ||
    draft.removeExaKey !== original.removeExaKey ||
    draft.providers.length !== original.providers.length ||
    draft.mcpServers.length !== original.mcpServers.length
  ) return true;
  const r1 = draft.routes ?? {};
  const r2 = original.routes ?? {};
  const rKeys = new Set([...Object.keys(r1), ...Object.keys(r2)]);
  for (const k of rKeys) {
    if (r1[k as ModelTask] !== r2[k as ModelTask]) return true;
  }
  for (let i = 0; i < draft.providers.length; i++) {
    const a = draft.providers[i]!;
    const b = original.providers[i]!;
    if (
      a.id !== b.id || a.label !== b.label || a.baseUrl !== b.baseUrl ||
      a.protocol !== b.protocol || a.model !== b.model || a.reasoningEffort !== b.reasoningEffort ||
      a.apiKey !== b.apiKey || a.removeKey !== b.removeKey || !sameCapabilities(a.capabilities, b.capabilities)
    ) return true;
  }
  for (let i = 0; i < draft.mcpServers.length; i++) {
    const a = draft.mcpServers[i]!;
    const b = original.mcpServers[i]!;
    if (
      a.id !== b.id || a.label !== b.label || a.url !== b.url || a.enabled !== b.enabled ||
      a.token !== b.token || a.removeToken !== b.removeToken || a.allowedToolsText !== b.allowedToolsText
    ) return true;
  }
  return false;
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
  const [editing, setEditing] = useState<string>();
  const [editingTool, setEditingTool] = useState<string>();
  const [section, setSection] = useState<SettingsSection>('models');
  const [loadAttempt, retryLoad] = useState(0);
  const [readFailed, setReadFailed] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<(() => void)>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const dirty = useMemo(() => isDraftDirty(draft, original), [draft, original]);

  function changeSection(next: SettingsSection) {
    setSection(next);
    pane.current?.scrollTo(0, 0);
  }

  function leave(action: () => void) {
    if (saving) return;
    if (dirty) setConfirmDiscard(() => action);
    else action();
  }

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    if (confirmDiscard) discardFocusRef.current?.focus();
  }, [confirmDiscard]);

  useEffect(() => {
    const controller = new AbortController();
    api<Settings>('/settings', { signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return;
      const initial = draftFromSettings(result);
      setDraft(initial);
      setOriginal(initial);
      const active = initial.providers.find(p => p.id === initial.activeProviderId) ?? initial.providers[0];
      if (active && (!active.baseUrl.trim() || !active.model.trim() || !active.hasKey)) {
        setEditing(active.id);
      }
    }).catch(() => {
      if (!controller.signal.aborted) setReadFailed(true);
    });
    return () => controller.abort();
  }, [loadAttempt]);

  function changeProvider(id: string, update: Partial<ProviderDraft>) {
    setDraft(current => current && {
      ...current,
      providers: current.providers.map(provider => (provider.id === id ? { ...provider, ...update } : provider)),
    });
  }

  function changeMcp(id: string, update: Partial<McpDraft>) {
    setDraft(current => current && {
      ...current,
      mcpServers: current.mcpServers.map(server => (server.id === id ? { ...server, ...update } : server)),
    });
  }

  function addProvider() {
    if (!draft || draft.providers.length >= 100) return;
    const provider = newProvider('', 'default');
    setDraft({ ...draft, providers: [...draft.providers, provider] });
    setEditing(provider.id);
  }

  function removeProvider(id: string) {
    if (!draft || draft.providers.length === 1) return;
    const providers = draft.providers.filter(provider => provider.id !== id);
    const activeProviderId = draft.activeProviderId === id ? providers[0]!.id : draft.activeProviderId;
    const routes = Object.fromEntries(Object.entries(draft.routes ?? {}).filter(([, providerId]) => providerId !== id));
    setDraft({ ...draft, providers, activeProviderId, routes });
    if (editing === id) setEditing(activeProviderId);
  }

  function addMcp() {
    if (!draft || draft.mcpServers.length >= 100) return;
    const server = newMcpServer();
    setDraft({ ...draft, mcpServers: [...draft.mcpServers, server] });
    setEditingTool(server.id);
  }

  function removeMcp(id: string) {
    setDraft(current => current && {
      ...current,
      mcpServers: current.mcpServers.filter(server => server.id !== id),
    });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !dirty || saving) return;
    setError('');
    const badProvider = draft.providers.find(provider => !validAddress(provider.baseUrl) || !provider.model.trim());
    if (badProvider) {
      changeSection('models');
      setEditing(badProvider.id);
      setError('请填写模型名称和有效的接口地址（以 http:// 或 https:// 开头）。');
      return;
    }
    const badConnection = draft.mcpServers.find(server => !validAddress(server.url));
    if (badConnection) {
      changeSection('tools');
      setEditingTool(badConnection.id);
      setError('请为扩展工具填写有效的连接地址。');
      return;
    }
    setSaving(true);
    try {
      const result = await api<Settings>('/settings', {
        method: 'PUT',
        body: settingsPayload(draft),
      });
      onSave(result);
      window.dispatchEvent(new Event(SETTINGS_SAVED_EVENT));
      dialog.current?.close();
    } catch (failure) {
      setError(
        failure instanceof ApiError && failure.message !== `HTTP ${failure.status}`
          ? failure.message
          : '无法保存设置，请核对接口地址与密钥后重试。',
      );
    } finally {
      setSaving(false);
    }
  }

  const activeProvider = draft?.providers.find(provider => provider.id === draft.activeProviderId);
  const close = () => dialog.current?.close();

  return (
    <dialog
      ref={dialog}
      className="settings-dialog settings-dialog--structured"
      aria-labelledby="settings-title"
      onClose={onClose}
      onCancel={event => {
        event.preventDefault();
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
      <div className="settings-layout" inert={!!confirmDiscard}>
        <nav className="settings-nav" aria-label="学习设置分区">
          {sections.map(item => (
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
            <Icon name="today" />后台整理与隐私<Icon name="chevron" />
          </button>
        </nav>

        <div className="settings-dialog-body" ref={pane}>
          {readFailed ? (
            <div className="settings-empty">
              <p role="alert">暂时无法读取学习设置。</p>
              <Button variant="tonal" size="sm" onClick={() => { setReadFailed(false); retryLoad(a => a + 1); }}>
                重新读取
              </Button>
            </div>
          ) : !draft ? (
            <p className="settings-empty" role="status">正在读取设置…</p>
          ) : (
            <form id="settings-dialog-form" noValidate onSubmit={event => void save(event)}>
              <fieldset disabled={saving} className="settings-form-fields">
                {section === 'models' && (
                  <section className="settings-section" aria-labelledby="providers-title">
                    <div className="settings-section-heading">
                      <div>
                        <h3 id="providers-title">AI 模型</h3>
                        <p className="field-help">未单独分流的任务会使用默认模型；选一家常用服务商即可快速填好地址。</p>
                      </div>
                      <Button variant="tonal" size="sm" icon={<Icon name="plus" />} disabled={draft.providers.length >= 100} onClick={addProvider}>
                        添加模型
                      </Button>
                    </div>
                    <div className="settings-list" role="group" aria-label="默认模型">
                      {draft.providers.map(provider => (
                        <ProviderCard
                          key={provider.id}
                          provider={provider}
                          active={provider.id === draft.activeProviderId}
                          open={provider.id === editing}
                          canRemove={draft.providers.length > 1}
                          disabled={saving}
                          onActivate={() => setDraft({ ...draft, activeProviderId: provider.id })}
                          onToggle={() => setEditing(editing === provider.id ? undefined : provider.id)}
                          onRemove={() => removeProvider(provider.id)}
                          onChange={update => changeProvider(provider.id, update)}
                        />
                      ))}
                    </div>
                  </section>
                )}

                {section === 'tasks' && (
                  <section className="settings-section" aria-labelledby="routes-title">
                    <h3 id="routes-title">任务分配</h3>
                    {draft.providers.length <= 1 ? (
                      <div className="settings-empty">
                        <p>当前只有 1 个模型，所有学习任务都会自动使用它。再添加一个模型后即可按任务分别指定。</p>
                        <Button variant="tonal" size="sm" onClick={() => { changeSection('models'); addProvider(); }}>
                          去添加第二个模型
                        </Button>
                      </div>
                    ) : (
                      <>
                        <p className="field-help">按需要为不同学习任务选用其他已添加的模型。</p>
                        <div className="settings-list">
                          {Object.entries(taskLabels).map(([task, label]) => (
                            <label className="settings-route field" key={task}>
                              <span id={`settings-route-label-${task}`}>{label}</span>
                              <select
                                aria-labelledby={`settings-route-label-${task}`}
                                value={draft.routes?.[task as ModelTask] ?? ''}
                                onChange={event => {
                                  const routes = { ...draft.routes };
                                  if (event.target.value) routes[task as ModelTask] = event.target.value;
                                  else delete routes[task as ModelTask];
                                  setDraft({ ...draft, routes });
                                }}
                              >
                                <option value="">默认 · {activeProvider?.label || activeProvider?.model}</option>
                                {draft.providers.map(provider => (
                                  <option key={provider.id} value={provider.id}>
                                    {provider.label || provider.model || '未命名模型'}
                                  </option>
                                ))}
                              </select>
                            </label>
                          ))}
                        </div>
                      </>
                    )}
                  </section>
                )}

                {section === 'search' && <SearchSettings draft={draft} onChange={setDraft} />}

                {section === 'tools' && (
                  <section className="settings-section" aria-labelledby="mcp-title">
                    <div className="settings-section-heading">
                      <div>
                        <h3 id="mcp-title">扩展工具</h3>
                        <p className="field-help">连接外部工具服务，并勾选允许同伴调用的工具。</p>
                      </div>
                      <Button variant="tonal" size="sm" icon={<Icon name="plus" />} disabled={draft.mcpServers.length >= 100} onClick={addMcp}>
                        添加连接
                      </Button>
                    </div>
                    {!draft.mcpServers.length && <p className="settings-empty">还没有扩展工具连接。</p>}
                    <div className="settings-list">
                      {draft.mcpServers.map(server => (
                        <McpCard
                          key={server.id}
                          server={server}
                          disabled={saving}
                          open={server.id === editingTool}
                          onToggle={() => setEditingTool(editingTool === server.id ? undefined : server.id)}
                          onChange={update => changeMcp(server.id, update)}
                          onRemove={() => removeMcp(server.id)}
                        />
                      ))}
                    </div>
                  </section>
                )}
              </fieldset>
            </form>
          )}
        </div>
      </div>

      {confirmDiscard ? (
        <div className="settings-dialog-actions" role="group" aria-label="确认放弃设置">
          <p role="alert" className="settings-footer-status">离开会丢弃未保存的更改。</p>
          <button ref={discardFocusRef} type="button" className="m3-btn m3-btn--text" onClick={() => setConfirmDiscard(undefined)}>
            继续编辑
          </button>
          <Button variant="danger" onClick={confirmDiscard}>放弃更改</Button>
        </div>
      ) : draft && (
        <div className="settings-dialog-actions">
          {error && <Banner tone="danger" className="settings-save-error">{error}</Banner>}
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
          <Button variant="text" disabled={saving} onClick={() => leave(close)}>关闭</Button>
          <Button type="submit" form="settings-dialog-form" variant="filled" disabled={!dirty || saving} loading={saving}>
            保存设置
          </Button>
        </div>
      )}
    </dialog>
  );
}

function validAddress(value: string) {
  if (!URL.canParse(value.trim())) return false;
  const url = new URL(value.trim());
  return url.protocol === 'http:' || url.protocol === 'https:';
}

function SearchSettings({ draft, onChange }: { draft: SettingsDraft; onChange: (draft: SettingsDraft) => void }) {
  return (
    <section className="settings-section" aria-labelledby="search-title">
      <h3 id="search-title">联网搜索公开资料</h3>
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
          disabled={draft.removeExaKey}
          onChange={event => onChange({ ...draft, allowSearch: event.target.checked })}
        />
      </label>
      <Disclosure className="settings-disclosure" summary="使用自己的联网搜索密钥（选填）">
        <label className="field">
          <span>搜索服务密钥</span>
          <input
            type="password"
            maxLength={8192}
            autoComplete="new-password"
            value={draft.exaKey}
            placeholder={draft.hasExaKey ? '已配置 · 输入新密钥可替换' : '选填'}
            disabled={draft.removeExaKey}
            onChange={event => onChange({ ...draft, exaKey: event.target.value, removeExaKey: false })}
          />
        </label>
        <p className="field-help">
          {draft.removeExaKey ? '保存后会移除密钥并关闭联网搜索。' : '不填时默认使用公共查询额度。'}
        </p>
        {draft.hasExaKey && (
          <Button
            variant="text"
            size="sm"
            onClick={() => onChange({ ...draft, exaKey: '', removeExaKey: !draft.removeExaKey })}
          >
            {draft.removeExaKey ? '保留已有密钥' : '移除已有密钥'}
          </Button>
        )}
      </Disclosure>
    </section>
  );
}

function ProviderCard({ provider, active, open, canRemove, disabled, onActivate, onToggle, onRemove, onChange }: {
  provider: ProviderDraft;
  active: boolean;
  open: boolean;
  canRemove: boolean;
  disabled: boolean;
  onActivate: () => void;
  onToggle: () => void;
  onRemove: () => void;
  onChange: (update: Partial<ProviderDraft>) => void;
}) {
  const [showKey, setShowKey] = useState(false);
  const [discovering, setDiscovering] = useState(false);
  const [discoverError, setDiscoverError] = useState('');
  const [discovered, setDiscovered] = useState<DiscoveredModel[] | null>(null);
  const [modelFilter, setModelFilter] = useState('');
  const destinationChanged = provider.hasKey && (provider.protocol !== provider.savedProtocol || !sameEndpoint(provider.baseUrl, provider.savedBaseUrl));
  const configured = keyConfigured(provider);
  const trimmedUrl = provider.baseUrl.trim();
  const missingV1 = /^https?:\/\/(?:api\.deepseek\.com|api\.openai\.com|127\.0\.0\.1:11434|localhost:11434)\/?$/i.test(trimmedUrl);
  const looksAnthropicKey = provider.apiKey.trim().startsWith('sk-ant-') && provider.protocol !== 'anthropic';
  const caps = provider.capabilities;

  function applyDiscoveredModel(item: DiscoveredModel) {
    const levels = item.capabilities.reasoningLevels;
    let nextEffort = provider.reasoningEffort;
    if (!item.capabilities.supportsReasoning) {
      nextEffort = 'default';
    } else if (levels?.length && nextEffort !== 'default' && !levels.includes(nextEffort)) {
      nextEffort = levels.includes('high') ? 'high' : levels[0]!;
    }
    onChange({
      model: item.id,
      capabilities: item.capabilities,
      reasoningEffort: nextEffort,
    });
  }

  async function fetchModels() {
    if (!trimmedUrl || discovering) return;
    setDiscovering(true);
    setDiscoverError('');
    try {
      const result = await api<DiscoverModelsResponse>('/settings/models', {
        method: 'POST',
        body: {
          id: provider.id,
          baseUrl: trimmedUrl,
          protocol: provider.protocol,
          ...(provider.apiKey.trim() ? { apiKey: provider.apiKey.trim() } : {}),
        },
      });
      setDiscovered(result.models);
      setModelFilter('');
      const exact = result.models.find(m => m.id === provider.model.trim());
      if (exact) applyDiscoveredModel(exact);
      if (result.models.length === 0) setDiscoverError('服务端返回了空的模型列表。');
    } catch (failure) {
      setDiscoverError(failure instanceof ApiError ? failure.message : '无法拉取模型列表，请检查地址与密钥。');
    } finally {
      setDiscovering(false);
    }
  }

  function updateCaps(patch: Partial<ModelCapabilities>) {
    const base: ModelCapabilities = caps ?? {
      contextWindow: 128_000,
      maxOutputTokens: 8_192,
      supportsVision: false,
      supportsReasoning: false,
      supportsTools: true,
    };
    onChange({ capabilities: { ...base, ...patch, source: 'manual' } });
  }

  const visibleModels = useMemo(() => {
    if (!discovered) return [];
    const q = modelFilter.trim().toLowerCase();
    return q
      ? discovered.filter(m => m.id.toLowerCase().includes(q) || m.displayName.toLowerCase().includes(q))
      : discovered;
  }, [discovered, modelFilter]);

  const effortChoices = useMemo(() => {
    const allowed = caps?.reasoningLevels?.length ? ['default', ...caps.reasoningLevels] : Object.keys(effortLabels);
    const set = new Set(allowed);
    if (provider.reasoningEffort) set.add(provider.reasoningEffort);
    return [...set];
  }, [caps?.reasoningLevels, provider.reasoningEffort]);

  return (
    <div className={`settings-card${active ? ' active' : ''}`}>
      <div className="settings-card-head">
        <label className="settings-choice">
          <input type="radio" name="active-provider" checked={active} disabled={disabled} onChange={onActivate} />
          <span>
            <strong>{provider.label || '未命名模型'}</strong>
            <small>{provider.model || '待填写模型'}</small>
          </span>
        </label>
        <div className="settings-card-actions">
          {active && <Chip tone="sage">默认</Chip>}
          {!configured && !provider.apiKey.trim() && <Chip tone="amber">未配密钥</Chip>}
          <Button variant="text" size="sm" aria-expanded={open} disabled={disabled} onClick={onToggle}>
            {open ? '收起' : '编辑'}
          </Button>
        </div>
      </div>

      <div className="m3e-collapse" data-open={open} inert={!open}>
        <div className="m3e-collapse-inner">
          <div className="settings-card-body">
            <div className="settings-presets" role="group" aria-label="快捷服务商预设">
              <span className="field-help">快速填充：</span>
              {PROVIDER_PRESETS.map(preset => (
                <Chip
                  key={preset.id}
                  selected={sameEndpoint(provider.baseUrl, preset.baseUrl)}
                  onClick={() => onChange({
                    label: preset.label,
                    baseUrl: preset.baseUrl,
                    model: provider.model.trim() ? provider.model : preset.model,
                    protocol: preset.protocol,
                  })}
                >
                  {preset.label}
                </Chip>
              ))}
            </div>

            <label className="field">
              <span>名称</span>
              <input type="text" maxLength={120} value={provider.label} disabled={disabled} onChange={event => onChange({ label: event.target.value })} />
            </label>

            <label className="field">
              <span>接口地址</span>
              <input
                type="url"
                required
                maxLength={2000}
                value={provider.baseUrl}
                placeholder="https://api.deepseek.com/v1"
                disabled={disabled}
                onChange={event => onChange({ baseUrl: event.target.value })}
              />
            </label>
            {missingV1 && (
              <div className="settings-smart-hint">
                <span>该服务接口通常需要以 <code>/v1</code> 结尾</span>
                <Button variant="tonal" size="sm" onClick={() => onChange({ baseUrl: `${trimmedUrl.replace(/\/+$/, '')}/v1` })}>
                  自动补全 /v1
                </Button>
              </div>
            )}

            <label className="field">
              <span>模型名称</span>
              <div className="settings-secret-row">
                <input
                  type="text"
                  required
                  maxLength={200}
                  value={provider.model}
                  placeholder="例如 deepseek-chat / gpt-4o"
                  disabled={disabled}
                  onChange={event => onChange({ model: event.target.value, capabilities: undefined })}
                />
                <Button
                  variant="tonal"
                  size="sm"
                  loading={discovering}
                  disabled={disabled || !trimmedUrl || discovering}
                  onClick={() => void fetchModels()}
                >
                  {discovering ? '获取中…' : '自动获取模型'}
                </Button>
              </div>
            </label>

            {caps && (
              <div className="settings-cap-badges" aria-label="模型自动配置属性">
                <Chip tone="sage">{formatTokenCount(caps.contextWindow)} 上下文</Chip>
                <Chip>{formatTokenCount(caps.maxOutputTokens)} 输出</Chip>
                {caps.supportsVision && <Chip>视觉</Chip>}
                {caps.supportsReasoning && <Chip>深度思考</Chip>}
                {caps.supportsTools && <Chip>工具</Chip>}
                {caps.source && (
                  <span className="settings-cap-source">
                    {caps.source === 'endpoint' ? '服务端自动配置' : caps.source === 'manual' ? '已手动微调' : '标准目录推断'}
                  </span>
                )}
              </div>
            )}

            {discoverError && <p className="error-text" role="alert">{discoverError}</p>}

            {discovered && discovered.length > 0 && (
              <div className="settings-model-picker" aria-label="可用模型列表">
                <div className="settings-model-picker-head">
                  <input
                    type="search"
                    value={modelFilter}
                    placeholder={`筛选 ${discovered.length} 个可用模型…`}
                    onChange={event => setModelFilter(event.target.value)}
                  />
                  <Button variant="text" size="sm" onClick={() => setDiscovered(null)}>收起</Button>
                </div>
                <div className="settings-model-list" role="listbox" aria-label="选择模型">
                  {visibleModels.slice(0, 60).map(item => {
                    const selected = item.id === provider.model.trim();
                    return (
                      <button
                        type="button"
                        key={item.id}
                        role="option"
                        aria-selected={selected}
                        className={`settings-model-option${selected ? ' selected' : ''}`}
                        onClick={() => { applyDiscoveredModel(item); setDiscovered(null); }}
                      >
                        <span className="settings-model-title">
                          <strong>{item.displayName}</strong>
                          {item.displayName !== item.id && <code>{item.id}</code>}
                        </span>
                        <span className="settings-model-meta">
                          {formatTokenCount(item.capabilities.contextWindow)} · 输出 {formatTokenCount(item.capabilities.maxOutputTokens)}
                          {item.capabilities.supportsVision ? ' · 视觉' : ''}
                          {item.capabilities.supportsReasoning ? ' · 推理' : ''}
                        </span>
                      </button>
                    );
                  })}
                  {visibleModels.length === 0 && <p className="field-help">没有匹配的模型。</p>}
                </div>
              </div>
            )}

            <label className="field">
              <span>API 密钥</span>
              <div className="settings-secret-row">
                <input
                  type={showKey ? 'text' : 'password'}
                  maxLength={8192}
                  autoComplete="new-password"
                  aria-describedby={`${provider.id}-key-help`}
                  value={provider.apiKey}
                  disabled={disabled || provider.removeKey}
                  placeholder={configured ? '已保存 · 输入新密钥可替换' : '粘贴 API 密钥（本地模型可留空）'}
                  onChange={event => onChange({ apiKey: event.target.value, removeKey: false })}
                />
                {provider.apiKey.length > 0 && (
                  <Button variant="text" size="sm" onClick={() => setShowKey(v => !v)}>
                    {showKey ? '隐藏' : '显示'}
                  </Button>
                )}
              </div>
            </label>

            {looksAnthropicKey && (
              <div className="settings-smart-hint">
                <span>检测到 Claude 密钥格式，是否切换为 Anthropic 接口格式？</span>
                <Button variant="tonal" size="sm" onClick={() => onChange({ protocol: 'anthropic' })}>
                  一键切换
                </Button>
              </div>
            )}

            {(configured || provider.removeKey) && (
              <Button variant="text" size="sm" disabled={disabled} onClick={() => onChange({ apiKey: '', removeKey: !provider.removeKey })}>
                {provider.removeKey ? '保留已有密钥' : '移除已有密钥'}
              </Button>
            )}
            {provider.removeKey && <p role="status" className="field-help">保存设置后会移除密钥。</p>}
            <p className="field-help" id={`${provider.id}-key-help`}>
              {provider.removeKey
                ? '可在保存前选择保留原密钥。'
                : destinationChanged
                  ? '接口地址或格式已变更，请核对新服务对应的密钥。'
                  : configured
                    ? '已安全保存密钥，留空将继续使用当前密钥。'
                    : '需要身份验证时填写，保存后不再明文显示。'}
            </p>

            <Disclosure className="settings-disclosure" summary="高级连接、上下文窗口与思考深度">
              <div className="settings-grid">
                <label className="field">
                  <span>接口格式</span>
                  <select
                    value={provider.protocol}
                    disabled={disabled}
                    onChange={event => onChange({ protocol: event.target.value === 'anthropic' ? 'anthropic' : 'openai' })}
                  >
                    <option value="openai">OpenAI 兼容（多数模型）</option>
                    <option value="anthropic">Anthropic（Claude）</option>
                  </select>
                </label>
                <label className="field">
                  <span>思考深度</span>
                  <select
                    value={provider.reasoningEffort}
                    disabled={disabled || caps?.supportsReasoning === false}
                    onChange={event => onChange({ reasoningEffort: event.target.value })}
                  >
                    {effortChoices.map(effort => (
                      <option key={effort} value={effort}>{effortLabels[effort] ?? effort}</option>
                    ))}
                  </select>
                </label>
                <label className="field">
                  <span>上下文窗口（tokens）</span>
                  <input
                    type="number"
                    min={1024}
                    max={10000000}
                    step={1024}
                    disabled={disabled}
                    value={caps?.contextWindow ?? 128000}
                    onChange={event => {
                      const n = Math.floor(Number(event.target.value));
                      if (Number.isFinite(n) && n >= 1024) updateCaps({ contextWindow: Math.min(10_000_000, n) });
                    }}
                  />
                </label>
                <label className="field">
                  <span>最大输出（tokens）</span>
                  <input
                    type="number"
                    min={128}
                    max={2000000}
                    step={256}
                    disabled={disabled}
                    value={caps?.maxOutputTokens ?? 8192}
                    onChange={event => {
                      const n = Math.floor(Number(event.target.value));
                      if (Number.isFinite(n) && n >= 128) updateCaps({ maxOutputTokens: Math.min(2_000_000, n) });
                    }}
                  />
                </label>
                <label className="field">
                  <span>自动压缩阈值（tokens，可选）</span>
                  <input
                    type="number"
                    min={1024}
                    max={caps?.contextWindow ?? 10000000}
                    step={1024}
                    disabled={disabled}
                    placeholder="默认按可用窗口 85%"
                    value={caps?.autoCompactTokenLimit ?? ''}
                    onChange={event => {
                      if (!event.target.value.trim()) {
                        const rest = { ...(caps ?? { contextWindow: 128_000, maxOutputTokens: 8_192, supportsVision: false, supportsReasoning: false, supportsTools: true }) };
                        delete rest.autoCompactTokenLimit;
                        onChange({ capabilities: { ...rest, source: 'manual' } });
                        return;
                      }
                      const n = Math.floor(Number(event.target.value));
                      if (Number.isFinite(n) && n >= 1024) updateCaps({ autoCompactTokenLimit: n });
                    }}
                  />
                </label>
                <div className="field">
                  <span>模型能力开关</span>
                  <div className="settings-cap-toggles">
                    <label><input type="checkbox" checked={Boolean(caps?.supportsVision)} disabled={disabled} onChange={e => updateCaps({ supportsVision: e.target.checked })} /> 视觉</label>
                    <label><input type="checkbox" checked={Boolean(caps?.supportsReasoning)} disabled={disabled} onChange={e => updateCaps({ supportsReasoning: e.target.checked })} /> 深度思考</label>
                    <label><input type="checkbox" checked={caps?.supportsTools ?? true} disabled={disabled} onChange={e => updateCaps({ supportsTools: e.target.checked })} /> 工具调用</label>
                  </div>
                </div>
              </div>
            </Disclosure>

            {canRemove && (
              <Button variant="danger" size="sm" disabled={disabled} onClick={onRemove}>移除模型</Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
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
  return (
    <div className={`settings-card${server.enabled ? '' : ' inactive'}`}>
      <div className="settings-card-head">
        <label className="settings-choice">
          <input type="checkbox" checked={server.enabled} disabled={disabled} onChange={event => onChange({ enabled: event.target.checked })} />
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
            <label className="field">
              <span>名称</span>
              <input type="text" maxLength={120} value={server.label ?? ''} placeholder="可选" disabled={disabled} onChange={event => onChange({ label: event.target.value })} />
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
                onChange={event => onChange({ url: event.target.value, allowedToolsText: '', allowedTools: [] })}
              />
            </label>
            <label className="field">
              <span>授权口令（选填）</span>
              <input
                type="password"
                maxLength={8192}
                autoComplete="new-password"
                aria-describedby={`${server.id}-token-help`}
                value={server.token}
                disabled={disabled || server.removeToken}
                placeholder={configured ? '已保存 · 输入新口令可替换' : '服务需要验证时填写'}
                onChange={event => onChange({ token: event.target.value, removeToken: false })}
              />
            </label>
            {(configured || server.removeToken) && (
              <Button variant="text" size="sm" disabled={disabled} onClick={() => onChange({ token: '', removeToken: !server.removeToken })}>
                {server.removeToken ? '保留已有口令' : '移除已有口令'}
              </Button>
            )}
            {server.removeToken && <p role="status" className="field-help">保存设置后会移除口令。</p>}
            <p className="field-help" id={`${server.id}-token-help`}>
              {server.removeToken
                ? '可在保存前选择保留原口令。'
                : destinationChanged
                  ? '地址已变更，请核对新服务对应的口令。'
                  : configured
                    ? '已安全保存口令，留空将继续使用当前口令。'
                    : '该扩展需要身份验证时填写，保存后不再明文显示。'}
            </p>
            <McpToolPicker server={server} disabled={disabled} onChange={onChange} />
            <Button variant="danger" size="sm" disabled={disabled} onClick={onRemove}>移除连接</Button>
          </div>
        </div>
      </div>
    </div>
  );
}
