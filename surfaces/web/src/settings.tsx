import { taskLabels, type ModelTask } from './model-route';
import { McpToolPicker } from './mcp-tool-picker';
import { Disclosure } from './components/Disclosure';
import './settings.css';
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, ApiError, type Settings } from "./api";
import { Icon } from "./icons";
import { useUpdates } from './shell/update-signal';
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
} from "./settings-draft";

const effortLabels = {
  default: '跟随服务默认值',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高',
  max: '最高',
};

const sections = [
  { id: 'models', label: '模型', icon: 'chat' },
  { id: 'tasks', label: '任务分配', icon: 'activity' },
  { id: 'search', label: '公开搜索', icon: 'search' },
  { id: 'tools', label: '外部工具', icon: 'settings' },
] as const;
type SettingsSection = typeof sections[number]['id'];

export function SettingsDialog({ onClose, onSave, onOpenResearch }: {
  onOpenResearch: () => void;
  onClose: () => void;
  onSave: (settings: Settings) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const updates = useUpdates();
  const [draft, setDraft] = useState<SettingsDraft>();
  const [original, setOriginal] = useState<SettingsDraft>();
  const [editing, setEditing] = useState<string>();
  const [editingTool, setEditingTool] = useState<string>();
  const [section, setSection] = useState<SettingsSection>('models');
  const [loadAttempt, retryLoad] = useState(0);
  const [readFailed, setReadFailed] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState<(() => void)>();
  const pane = useRef<HTMLDivElement>(null);
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(original);

  function changeSection(next: SettingsSection) {
    setSection(next);
    pane.current?.scrollTo(0, 0);
  }

  function leave(action: () => void) {
    if (saving) return;
    if (dirty) setConfirmDiscard(() => action);
    else action();
  }
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    dialog.current?.showModal();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    api<Settings>("/settings", { signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      const initial = draftFromSettings(result);
      setDraft(initial);
      setOriginal(initial);
    }).catch(() => {
      if (!controller.signal.aborted) setReadFailed(true);
    });
    return () => controller.abort();
  }, [loadAttempt]);

  function changeProvider(id: string, update: Partial<ProviderDraft>) {
    setDraft((current) => current && {
      ...current,
      providers: current.providers.map((provider) => provider.id === id ? { ...provider, ...update } : provider),
    });
  }

  function changeMcp(id: string, update: Partial<McpDraft>) {
    setDraft((current) => current && {
      ...current,
      mcpServers: current.mcpServers.map((server) => server.id === id ? { ...server, ...update } : server),
    });
  }

  function addProvider() {
    if (!draft || draft.providers.length >= 100) return;
    const provider = newProvider("", "default");
    setDraft({ ...draft, providers: [...draft.providers, provider] });
    setEditing(provider.id);
  }

  function removeProvider(id: string) {
    if (!draft || draft.providers.length === 1) return;
    const providers = draft.providers.filter((provider) => provider.id !== id);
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
    setDraft((current) => current && {
      ...current,
      mcpServers: current.mcpServers.filter((server) => server.id !== id),
    });
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!draft || !dirty || saving) return;
    setError("");
    const badProvider = draft.providers.find(provider => !validAddress(provider.baseUrl) || !provider.model.trim());
    if (badProvider) {
      changeSection('models');
      setEditing(badProvider.id);
      setError("请填写模型名称和有效的服务地址。");
      return;
    }
    const badConnection = draft.mcpServers.find(server => !validAddress(server.url));
    if (badConnection) {
      changeSection('tools');
      setEditingTool(badConnection.id);
      setError("请为外部工具填写有效的服务地址。");
      return;
    }
    setSaving(true);
    try {
      const result = await api<Settings>("/settings", {
        method: "PUT",
        body: settingsPayload(draft),
      });
      onSave(result);
      dialog.current?.close();
    } catch (failure) {
      setError(failure instanceof ApiError && failure.message !== `HTTP ${failure.status}`
        ? failure.message
        : "无法保存设置，请检查服务地址和密钥后重试。");
    } finally {
      setSaving(false);
    }
  }

  const activeProvider = draft?.providers.find((provider) => provider.id === draft.activeProviderId);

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
        <button type="button" className="icon-button" aria-label="关闭学习设置" disabled={saving} onClick={() => leave(close)}><Icon name="close" /></button>
      </header>
      <div className="settings-layout" inert={!!confirmDiscard}>
        <nav className="settings-nav" aria-label="学习设置分区">
          {sections.map(item => (
            <button key={item.id} type="button" aria-current={section === item.id ? 'true' : undefined}
              disabled={saving} onClick={() => changeSection(item.id)}>
              <Icon name={item.icon} />{item.label}
            </button>
          ))}
          <button type="button" disabled={saving} onClick={() => leave(onOpenResearch)}>
            <Icon name="today" />后台主动整理<Icon name="chevron" />
          </button>
        </nav>
        <div className="settings-dialog-body" ref={pane}>
          {readFailed ? (
            <div className="settings-empty">
              <p role="alert">暂时无法读取学习设置。</p>
              <button type="button" className="tonal-button" onClick={() => {
                setReadFailed(false);
                retryLoad(attempt => attempt + 1);
              }}>重新读取</button>
            </div>
          ) : !draft ? <p className="settings-empty" role="status">正在读取设置…</p> : (
            <form id="settings-dialog-form" noValidate onSubmit={event => void save(event)}>
              <fieldset disabled={saving} className="settings-form-fields">
                {section === 'models' && (
                  <section className="settings-section" aria-labelledby="providers-title">
                    <div className="settings-section-heading">
                      <div>
                        <h3 id="providers-title">模型</h3>
                        <p className="field-help">未单独分配模型的任务使用默认模型。</p>
                      </div>
                      <button type="button" className="tonal-button" disabled={draft.providers.length >= 100} onClick={addProvider}><Icon name="plus" />添加模型</button>
                    </div>
                    <div className="settings-list" role="group" aria-label="默认模型">
                      {draft.providers.map(provider => (
                        <ProviderCard key={provider.id} provider={provider}
                          active={provider.id === draft.activeProviderId} open={provider.id === editing}
                          canRemove={draft.providers.length > 1} disabled={saving}
                          onActivate={() => setDraft({ ...draft, activeProviderId: provider.id })}
                          onToggle={() => setEditing(editing === provider.id ? undefined : provider.id)}
                          onRemove={() => removeProvider(provider.id)}
                          onChange={update => changeProvider(provider.id, update)} />
                      ))}
                    </div>
                  </section>
                )}
                {section === 'tasks' && (
                  <section className="settings-section" aria-labelledby="routes-title">
                    <h3 id="routes-title">任务分配</h3>
                    <p className="field-help">为需要的任务选用其他已添加的模型。</p>
                    <div className="settings-list">
                      {Object.entries(taskLabels).map(([task, label]) => (
                        <label className="settings-route field" key={task}>
                          <span id={`settings-route-label-${task}`}>{label}</span>
                          <select aria-labelledby={`settings-route-label-${task}`} value={draft.routes?.[task as ModelTask] ?? ''} onChange={event => {
                            const routes = { ...draft.routes };
                            if (event.target.value) routes[task as ModelTask] = event.target.value;
                            else delete routes[task as ModelTask];
                            setDraft({ ...draft, routes });
                          }}>
                            <option value="">默认 · {activeProvider?.label || activeProvider?.model}</option>
                            {draft.providers.map(provider => (
                              <option key={provider.id} value={provider.id}>{provider.label || provider.model || '未命名模型'}</option>
                            ))}
                          </select>
                        </label>
                      ))}
                    </div>
                  </section>
                )}
                {section === 'search' && <SearchSettings draft={draft} onChange={setDraft} />}
                {section === 'tools' && (
                  <section className="settings-section" aria-labelledby="mcp-title">
                    <div className="settings-section-heading">
                      <div>
                        <h3 id="mcp-title">外部工具</h3>
                        <p className="field-help">连接服务，选择可在同伴对话中使用的工具。</p>
                      </div>
                      <button type="button" className="tonal-button" disabled={draft.mcpServers.length >= 100} onClick={addMcp}><Icon name="plus" />添加连接</button>
                    </div>
                    {!draft.mcpServers.length && <p className="settings-empty">还没有外部工具连接。</p>}
                    <div className="settings-list">
                      {draft.mcpServers.map(server => (
                        <McpCard key={server.id} server={server} disabled={saving}
                          open={server.id === editingTool}
                          onToggle={() => setEditingTool(editingTool === server.id ? undefined : server.id)}
                          onChange={update => changeMcp(server.id, update)} onRemove={() => removeMcp(server.id)} />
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
          <p role="alert">离开会丢弃未保存的更改。</p>
          <button type="button" className="text-button" ref={button => button?.focus()} onClick={() => setConfirmDiscard(undefined)}>继续编辑</button>
          <button type="button" className="tonal-button" onClick={confirmDiscard}>放弃更改</button>
        </div>
      ) : draft && (
        <div className="settings-dialog-actions">
          {error && <p className="error-text settings-save-error" role="alert">{error}</p>}
          {updates.data && <p className="settings-version-foot">v{updates.data.current.version}
            {updates.data.available && <a href="/me?section=about"><span className="settings-update-pill">有新版本 v{updates.data.available.version}</span></a>}
          </p>}
          <p role="status">{saving ? '正在保存设置…' : dirty ? '有未保存的更改' : '所有更改已保存'}</p>
          <button type="button" className="text-button" disabled={saving} onClick={() => leave(close)}>关闭</button>
          <button type="submit" form="settings-dialog-form" className="primary-button" disabled={!dirty || saving}>保存设置</button>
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
      <h3 id="search-title">公开搜索</h3>
      <label className="settings-toggle settings-card">
        <span><strong id="settings-search-label">允许搜索公开资料</strong><small id="settings-search-description">开启后，同伴可以将公开检索词发送给 Exa。</small></span>
        <input type="checkbox" role="switch" aria-labelledby="settings-search-label" aria-describedby="settings-search-description" checked={draft.allowSearch} disabled={draft.removeExaKey}
          onChange={event => onChange({ ...draft, allowSearch: event.target.checked })} />
      </label>
      <Disclosure className="settings-disclosure" summary="使用自己的 Exa 账户">
        <label className="field">
          <span>Exa API 密钥</span>
          <input type="password" maxLength={8192} autoComplete="new-password" value={draft.exaKey}
            placeholder={draft.hasExaKey ? '已配置 · 输入新密钥可替换' : '选填'}
            disabled={draft.removeExaKey}
            onChange={event => onChange({ ...draft, exaKey: event.target.value, removeExaKey: false })} />
        </label>
        <p className="field-help">{draft.removeExaKey ? '保存后会移除密钥并关闭搜索。' : '没有配置密钥时使用 Exa 的公共额度。'}</p>
        {draft.hasExaKey && (
          <button type="button" className="text-button" onClick={() => onChange({
            ...draft, exaKey: '', removeExaKey: !draft.removeExaKey,
          })}>{draft.removeExaKey ? '保留已有密钥' : '移除已有密钥'}</button>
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
  const destinationChanged = provider.hasKey && (provider.protocol !== provider.savedProtocol || !sameEndpoint(provider.baseUrl, provider.savedBaseUrl));
  const configured = keyConfigured(provider);
  return (
    <div className={`settings-card${active ? " active" : ""}`}>
      <div className="settings-card-head">
        <label className="settings-choice">
          <input type="radio" name="active-provider" checked={active} disabled={disabled} onChange={onActivate} />
          <span><strong>{provider.label || "未命名模型"}</strong><small>{provider.model || "待填写模型"}{active ? " · 默认" : ""}</small></span>
        </label>
        <div className="settings-card-actions">
          <button type="button" className="text-button" aria-expanded={open} disabled={disabled} onClick={onToggle}>{open ? "收起" : "编辑"}</button>
        </div>
      </div>
      {open && (
        <div className="settings-card-body">
          <label className="field">
            <span>名称</span>
            <input type="text" maxLength={120} value={provider.label} disabled={disabled} onChange={(event) => onChange({ label: event.target.value })} />
          </label>
          <label className="field">
            <span>服务地址</span>
            <input type="url" required maxLength={2000} value={provider.baseUrl} placeholder="https://api.example.com/v1" disabled={disabled} onChange={(event) => onChange({ baseUrl: event.target.value, apiKey: "" })} />
          </label>
          <label className="field">
            <span>模型</span>
            <input type="text" required maxLength={200} value={provider.model} placeholder="auto/deepseek-v4.1-flash" disabled={disabled} onChange={(event) => onChange({ model: event.target.value })} />
          </label>
          <label className="field">
            <span>模型 API 密钥</span>
            <input
              type="password"
              maxLength={8192}
              autoComplete="new-password"
              aria-describedby={`${provider.id}-key-help`}
              value={provider.apiKey}
              disabled={disabled || provider.removeKey}
              placeholder={configured ? "输入新密钥" : "输入 API 密钥（如需）"}
              onChange={(event) => onChange({ apiKey: event.target.value, removeKey: false })}
            />
          </label>
          {(configured || provider.removeKey) && (
            <button type="button" className="text-button" disabled={disabled} onClick={() => onChange({ apiKey: "", removeKey: !provider.removeKey })}>
              {provider.removeKey ? "保留已有密钥" : "移除已有密钥"}
            </button>
          )}
          {provider.removeKey && <p role="status">保存设置后会移除密钥。</p>}
          <p className="field-help" id={`${provider.id}-key-help`}>
            {provider.removeKey
              ? "可在保存前选择保留原密钥。"
              : destinationChanged
                ? "服务地址或协议已变更，保存时请为新服务填写密钥。"
                : configured
                  ? "已配置密钥。留空可继续使用当前密钥。"
                  : "端点需要鉴权时填写。保存后仅显示密钥配置状态。"}
          </p>
          <Disclosure className="settings-disclosure" summary="协议与思考强度">
            <div className="settings-grid">
            <label className="field">
              <span>协议</span>
              <select value={provider.protocol} disabled={disabled} onChange={(event) => onChange({ protocol: event.target.value === "anthropic" ? "anthropic" : "openai", apiKey: "" })}>
                <option value="openai">OpenAI 兼容</option>
                <option value="anthropic">Anthropic</option>
              </select>
            </label>
            <label className="field">
              <span>思考强度</span>
              <select value={provider.reasoningEffort} disabled={disabled} onChange={(event) => onChange({ reasoningEffort: event.target.value })}>
                {!Object.hasOwn(effortLabels, provider.reasoningEffort) && provider.reasoningEffort && (
                  <option value={provider.reasoningEffort}>{provider.reasoningEffort}</option>
                )}
                {Object.entries(effortLabels).map(([effort, label]) => <option key={effort} value={effort}>{label}</option>)}
              </select>
            </label>
          </div>
          </Disclosure>
          {canRemove && <button type="button" className="text-button danger" disabled={disabled} onClick={onRemove}>移除模型</button>}
        </div>
      )}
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
    <div className={`settings-card${server.enabled ? "" : " inactive"}`}>
      <div className="settings-card-head">
        <label className="settings-choice">
          <input type="checkbox" checked={server.enabled} disabled={disabled} onChange={(event) => onChange({ enabled: event.target.checked })} />
          <span><strong>{server.label || "未命名连接"}</strong><small>{tools.length ? `${tools.length} 个已选工具` : "未选择工具"}</small></span>
        </label>
        <div className="settings-card-actions">
          <button type="button" className="text-button" aria-expanded={open} disabled={disabled} onClick={onToggle}>{open ? "收起" : "编辑"}</button>
        </div>
      </div>
      {open && <div className="settings-card-body">
        <label className="field">
          <span>名称</span>
          <input type="text" maxLength={120} value={server.label ?? ""} placeholder="可选" disabled={disabled} onChange={(event) => onChange({ label: event.target.value })} />
        </label>
        <label className="field">
          <span>服务地址</span>
          <input type="url" required maxLength={2000} value={server.url} placeholder="https://example.com/mcp" disabled={disabled} onChange={(event) => onChange({ url: event.target.value, token: "", allowedToolsText: "", allowedTools: [] })} />
        </label>
        <label className="field">
          <span>访问令牌</span>
          <input
            type="password"
            maxLength={8192}
            autoComplete="new-password"
            aria-describedby={`${server.id}-token-help`}
            value={server.token}
            disabled={disabled || server.removeToken}
            placeholder={configured ? "输入新令牌" : "输入访问令牌（如需）"}
            onChange={(event) => onChange({ token: event.target.value, removeToken: false })}
          />
        </label>
        {(configured || server.removeToken) && (
          <button type="button" className="text-button" disabled={disabled} onClick={() => onChange({ token: "", removeToken: !server.removeToken })}>
            {server.removeToken ? "保留已有令牌" : "移除已有令牌"}
          </button>
        )}
        {server.removeToken && <p role="status">保存设置后会移除令牌。</p>}
        <p className="field-help" id={`${server.id}-token-help`}>
          {server.removeToken
            ? "可在保存前选择保留原令牌。"
            : destinationChanged
              ? "地址已变更：保存后会清除此服务原有的令牌，需要重新填写。"
              : configured
                ? "已配置令牌。留空可继续使用当前令牌。"
                : "服务需要鉴权时填写。保存后仅显示令牌配置状态。"}
        </p>
        <McpToolPicker key={JSON.stringify([server.url, server.token, server.removeToken])} server={server} disabled={disabled} onChange={onChange} />
        <button type="button" className="text-button danger" disabled={disabled} onClick={onRemove}>移除连接</button>
      </div>}
    </div>
  );
}
