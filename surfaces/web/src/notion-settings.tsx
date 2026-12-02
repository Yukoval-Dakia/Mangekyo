import { useEffect, useRef, useState } from 'react';
import { ApiError, requestId } from './api';
import { latestKey, validWatermark, verifyGenerationReceipt } from './deletion-watermark';
import { publishNotionConnectionChange, subscribeNotionConnection } from './notion-connection-events';
import { Disclosure } from './research';
import './notion-settings.css';

const purposes = {storage: '仅保存', learning: '学习使用', 'turn-only': '仅本轮', temporary: '不留存临时'};
type Preset = keyof typeof purposes;
type Root = {kind: 'page' | 'data-source'; id: string};
type Recipient = {id: string; purpose: string; label?: string};
type Source = {id: string; rev: number; accessEpoch?: string; purpose?: string[]};
type Selection = {
  selectionId: string; epoch: string; active: boolean; label: string; root: Root;
  preset: Preset; recipients: Recipient[]; sources: Source[]; remote: 'rest' | 'mcp';
};
type OAuthStatus = {
  state: 'none' | 'connected' | 'reauth_required' | 'disconnecting'; connected: boolean;
  workspaceName?: string; workspaceId?: string; connectedAt?: string; endpoint: string;
  revision?: string;
};
type RestStatus = { hasClientConfig: boolean; connected: boolean; authSource: 'oauth' | 'env_token' | 'none'; workspaceName?: string; redirectUri: string };
type Settings = {
  configured: boolean; watermark: string; selections: Selection[];
  presets: {id: Preset; available: boolean; reason?: string; allowedRecipients: Recipient[]}[];
  oauth?: OAuthStatus;
  rest?: RestStatus;
};
type Command = {
  action: 'grant' | 'sync' | 'revoke' | 'purpose' | 'verify';
  sourceId?: string;
  body: {requestId: string; selectionId: string; expectedEpoch: string; deletionWatermark: string;
    root?: Root; preset?: Preset; recipients?: Recipient[]; recipient?: Recipient; expectedRev?: number; accessEpoch?: string; remote?: 'mcp'};
};

const normalized = (id: string) => id.toLowerCase().replaceAll('-', '');
const sameRoot = (a: Root, b: Root) => a.kind === b.kind && normalized(a.id) === normalized(b.id);
const sameRecipient = (a: Recipient, b: Recipient) => a.id === b.id && a.purpose === b.purpose;
const purposeLabel = (purpose: string) => ({storage: '本人存储', learning: '学习阅读', teaching: '教学'}[purpose] || purpose);

async function readSettings(signal?: AbortSignal): Promise<Settings> {
  const response = await fetch('/api/notion/settings', {cache: 'no-store', signal: signal ?? null});
  if (!response.ok) throw new Error();
  const state: Settings = await response.json();
  if (!validWatermark(state.watermark) || !Array.isArray(state.presets) || !Array.isArray(state.selections)) throw new Error();
  return state;
}

function configuration(settings: Settings) {
  return JSON.stringify([settings.watermark, settings.configured, settings.presets]);
}

function commandBasis(state: Settings, cmd: Command) {
  const remote = cmd.body.remote ?? 'rest';
  const selection = state.selections.find(s => s.selectionId === cmd.body.selectionId ||
    (s.remote === remote && cmd.body.root && sameRoot(s.root, cmd.body.root)));
  const source = cmd.action === 'purpose' ? selection?.sources.find(r => r.id === cmd.sourceId) : undefined;
  return JSON.stringify([configuration(state), selection?.selectionId, selection?.epoch, selection?.remote, source,
    remote === 'mcp' ? state.oauth?.revision : undefined]);
}

type Confirmation = {epoch: string; sources: Source[]};

function checkReceipt(cmd: Command, receipt: Record<string, unknown>): Confirmation {
  if (cmd.action === 'purpose') {
    if (receipt.id !== cmd.sourceId || typeof receipt.id !== 'string' || receipt.rev !== (cmd.body.expectedRev ?? 0) + 1 ||
        !validWatermark(receipt.accessEpoch) || !Array.isArray(receipt.purpose) ||
        receipt.purpose.length !== 1 || receipt.purpose[0] !== 'storage') throw new Error();
    return {epoch: cmd.body.expectedEpoch, sources: [
      {id: receipt.id, rev: receipt.rev, accessEpoch: receipt.accessEpoch, purpose: ['storage']},
    ]};
  }
  const epoch = cmd.action === 'sync' ? cmd.body.expectedEpoch : String(BigInt(cmd.body.expectedEpoch) + 1n);
  if (cmd.action === 'verify') {
    if (receipt.selectionId !== cmd.body.selectionId || receipt.epoch !== cmd.body.expectedEpoch || receipt.verified !== true) throw new Error();
    return {epoch: cmd.body.expectedEpoch, sources: []};
  }
  if (receipt.selectionId !== cmd.body.selectionId || receipt.epoch !== epoch) throw new Error();
  if (cmd.action === 'sync') {
    if (!Array.isArray(receipt.sources) || !receipt.sources.every(r =>
      r && typeof r.id === 'string' && Number.isSafeInteger(r.rev) && r.rev > 0)) throw new Error();
    return {epoch, sources: receipt.sources};
  }
  if (receipt.active !== (cmd.action === 'grant' || !!cmd.body.recipient)) throw new Error();
  return {epoch, sources: []};
}

function NotionGlyph() {
  return <svg className="notion-glyph" aria-hidden="true" viewBox="0 0 40 40" fill="none">
    <path d="m6 9 23-2 6 5v23l-23 2-6-6z" fill="var(--surface)" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
    <path d="m6 9 6 5 23-2M12 14v23m5-7V19l10 9V17" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

function Spinner() {
  return <span className="notion-spinner" aria-hidden="true" />;
}

type ConnectionCardProps = {
  oauth: OAuthStatus;
  busy: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
};

function ConnectionCard({ oauth, busy, onConnect, onDisconnect }: ConnectionCardProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const connected = oauth.state === 'connected';
  const reauth = oauth.state === 'reauth_required';
  const disconnecting = oauth.state === 'disconnecting';
  return <>
    <section className="notion-card" aria-label="Notion 官方 MCP 连接">
      <header className="notion-card-head">
        <NotionGlyph />
        <div className="notion-card-title">
          <strong>官方 MCP 连接</strong>
          {connected && <p className="notion-status-line"><span className="notion-dot notion-dot-ok" aria-hidden="true" />已连接{oauth.workspaceName ? ` · ${oauth.workspaceName}` : ''}</p>}
          {reauth && <p className="notion-status-line"><span className="notion-dot notion-dot-warn" aria-hidden="true" /><span className="notion-warn-text">需要重新授权</span></p>}
        </div>
      </header>
      {oauth.state === 'none' && <>
        <p className="notion-copy">使用 Notion 账号连接工作区，再选择允许 Mangekyō 读取的页面。</p>
        <p className="notion-copy">无需手填页面 ID 或密钥。</p>
        <button type="button" className="primary-button notion-connect" disabled={busy || !navigator.onLine} onClick={onConnect}>
          {busy && <Spinner />}
          {busy ? '正在完成 Notion 授权…' : '使用 Notion 账号连接'}
        </button>
      </>}
      {connected && <>
        <div className="notion-summary">
          <p>核实所选页面的访问权限。内容与数据库同步使用 REST。</p>
          <Disclosure title="连接详情">
            <p className="notion-endpoint">MCP 端点：<code>{oauth.endpoint}</code></p>
          </Disclosure>
        </div>
        <div className="notion-actions">
          <button type="button" className="tonal-button" disabled={busy || !navigator.onLine} onClick={onConnect}>
            {busy && <Spinner />}
            {busy ? '正在完成 Notion 授权…' : '更改授权页面'}
          </button>
          <button type="button" className="text-button danger" disabled={busy} onClick={() => dialog.current?.showModal()}>断开连接</button>
        </div>
      </>}
      {reauth && <>
        <p className="notion-copy">Notion 端的授权已过期或被撤销。本地缓存的访问令牌已清除，重新连接前不会读取任何页面。</p>
        <div className="notion-actions">
          <button type="button" className="primary-button" disabled={busy || !navigator.onLine} onClick={onConnect}>
            {busy && <Spinner />}
            {busy ? '正在完成 Notion 授权…' : '重新连接 Notion'}
          </button>
          <button type="button" className="text-button danger" disabled={busy} onClick={() => dialog.current?.showModal()}>移除连接</button>
        </div>
      </>}
      {disconnecting && <div className="notion-actions">
        <p role="status">读取已暂停。请重试以完成撤回授权。</p>
        <button type="button" className="text-button danger" disabled={busy} onClick={onDisconnect}>重试断开连接</button>
      </div>}
    </section>
    <dialog ref={dialog} className="settings-dialog notion-dialog" role="alertdialog" aria-label={connected ? '确认断开 Notion 连接' : '确认移除 Notion 连接'}>
      <h2>{connected ? '断开 Notion 连接？' : '移除 Notion 连接？'}</h2>
      <p>将清除 MCP 凭据并撤回 MCP 选源授权。REST 同步可继续使用。</p>
      <div className="notion-dialog-actions">
        <button type="button" className="tonal-button" autoFocus onClick={() => dialog.current?.close()}>取消</button>
        <button type="button" className="text-button danger" onClick={() => { dialog.current?.close(); onDisconnect(); }}>
          {connected ? '确认断开连接' : '确认移除连接'}
        </button>
      </div>
    </dialog>
  </>;
}

function GrantForm({settings, remote, submit}: {settings: Settings; remote: 'rest' | 'mcp'; submit: (cmd: Command) => void}) {
  const [link, setLink] = useState('');
  const [kind, setKind] = useState<Root['kind']>('page');
  const [preset, setPreset] = useState<Preset>('storage');
  const [checked, setChecked] = useState<string[]>([]);
  const option = settings.presets.find(item => item.id === preset);
  const reader = option?.allowedRecipients.find(item => item.id === 'studio:learning-reader' && item.purpose === 'learning');
  const models = option?.allowedRecipients.filter(r => r.purpose === 'teaching') ?? [];
  const recipients = preset === 'learning'
    ? [...(reader ? [reader] : []), ...models.filter(r => checked.includes(r.id))] : [];
  const mcp = remote === 'mcp';
  const trimmedLink = link.trim();
  const id = (mcp ? undefined : /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(trimmedLink)?.[0]) || notionLinkPage(trimmedLink);
  const root = id ? { kind, id } : undefined;
  const allowed = (mcp ? settings.oauth?.connected : settings.configured) && option?.available && !!root &&
    (preset === 'storage' || preset === 'learning' && recipients.length > 0);
  const previous = root && settings.selections.find(item => item.remote === remote && sameRoot(item.root, root));

  return <form className="notion-grant" onSubmit={event => {
    event.preventDefault();
    if (!allowed || !root) return;
    submit({action: 'grant', body: {requestId: requestId(), deletionWatermark: settings.watermark,
      selectionId: previous?.selectionId ?? requestId(), expectedEpoch: previous?.epoch ?? '0', root, preset,
      recipients: recipients.map(({id, purpose}) => ({id, purpose})), ...(mcp ? { remote: 'mcp' } : {})}});
  }}>
    {!mcp && <label className="field">来源类型<select value={kind} onChange={event => setKind(event.target.value as Root['kind'])}>
      <option value="page">页面</option><option value="data-source">数据源</option>
    </select></label>}
    <label className="field">{mcp ? 'Notion 页面链接' : 'Notion 页面链接或来源 ID'}<input type={mcp ? 'url' : 'text'}
      value={link} onChange={event => { setLink(event.target.value); setChecked([]); }} /></label>
    {trimmedLink && !root && <p className="notion-copy" role="status">
      {mcp
        ? '请粘贴以 https://www.notion.so/ 或 https://*.notion.site/ 开头、末尾含 32 位页面 ID 的链接。'
        : '请粘贴有效的 Notion 页面链接（https://www.notion.so/...），或 32 位来源 ID。'}
    </p>}
    {root && !mcp && <fieldset className="notion-presets"><legend>授权用途</legend>{settings.presets.map(item => {
      const usable = item.available && (item.id === 'storage' || item.id === 'learning' &&
        item.allowedRecipients.some(r => r.purpose === 'teaching' || (r.id === 'studio:learning-reader' && r.purpose === 'learning')));
      return <label key={item.id} className="notion-choice"><input type="radio" name="notion-purpose"
        checked={preset === item.id && !!usable} disabled={!usable} onChange={() => { setPreset(item.id); setChecked([]); }}/><span>{purposes[item.id]}</span>
        {item.reason && <small>{item.reason}</small>}</label>;
    })}</fieldset>}
    {root && (preset === 'storage' ? <p>接收方 · 仅本人</p> : <>
      {reader && <p>接收方 · {reader.label || reader.id}（学习阅读）</p>}
      {models.length > 0 && <fieldset className="notion-presets"><legend>允许用于教学的模型</legend>
        {models.map(model => <label key={model.id} className="notion-choice"><input type="checkbox"
          checked={checked.includes(model.id)} onChange={e => setChecked(e.target.checked
            ? [...checked, model.id] : checked.filter(id => id !== model.id))}/><span>{model.label || model.id}（教学）</span></label>)}
      </fieldset>}
    </>)}
    {previous?.active && <p>更新会用本次所选用途和接收方替换当前授权。</p>}
    {root && <button className="tonal-button" disabled={!allowed}>{previous?.active ? '更新授权' : '授权来源'}</button>}
  </form>;
}

function notionLinkPage(input: string) {
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        !['notion.so', 'www.notion.so'].includes(url.hostname) && !url.hostname.endsWith('.notion.site')) return;
    const tail = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
    return /(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{32})$/i.exec(tail)?.[0];
  } catch { return undefined; }
}

function RestConnection({status, busy, connect, disconnect}: {status: RestStatus; busy: boolean;
  connect: (credentials?: {clientId: string; clientSecret: string}) => void; disconnect: () => void}) {
  const [id, setId] = useState(''), [secret, setSecret] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const environmentToken = status.authSource === 'env_token';
  return <section className="notion-card" aria-label="Notion REST 连接">
    <strong>REST 同步</strong>
    <p role="status">{status.connected ? `已连接${status.workspaceName ? ` · ${status.workspaceName}` : ''}` : '保留现有页面、块和数据源同步。'}</p>
    {status.connected && <div className="notion-actions">
      <button type="button" className="text-button danger" disabled={busy} onClick={() => dialog.current?.showModal()}>
        {environmentToken ? '撤回 REST 选源' : '断开 REST 连接'}
      </button>
    </div>}
    {status.hasClientConfig && <button type="button" className="tonal-button" disabled={busy} onClick={() => connect()}>
      {status.connected ? '重新授权' : '连接 REST'}
    </button>}
    <Disclosure title="REST 凭据">
      <label className="field">OAuth Client ID<input value={id} onChange={event => setId(event.target.value)} /></label>
      <label className="field">OAuth Client Secret<input type="password" value={secret} onChange={event => setSecret(event.target.value)} /></label>
      <p className="notion-copy">回调：{status.redirectUri}</p>
      <button type="button" className="tonal-button" disabled={busy || !id || !secret} onClick={() => connect({clientId: id, clientSecret: secret})}>使用 REST 应用授权</button>
    </Disclosure>
    <dialog ref={dialog} className="settings-dialog notion-dialog" role="alertdialog" aria-label="确认断开 REST 连接">
      <h2>{environmentToken ? '撤回 REST 选源？' : '断开 REST 连接？'}</h2>
      <p>{environmentToken ? '将撤回本机的 REST 选源授权。环境变量由宿主管理。' : '将清除已保存的 REST 令牌并撤回 REST 选源授权。'}</p>
      <div className="notion-dialog-actions">
        <button type="button" className="tonal-button" autoFocus onClick={() => dialog.current?.close()}>取消</button>
        <button type="button" className="text-button danger" onClick={() => { dialog.current?.close(); disconnect(); }}>确认断开 REST 连接</button>
      </div>
    </dialog>
  </section>;
}

export function NotionSettings() {
  const [settings, setSettings] = useState<Settings>();
  const [version, setVersion] = useState(0);
  const [error, setError] = useState(false);
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState<{cmd: Command; basis: string}>();
  const [success, setSuccess] = useState<{config: string; cmd: Command; epoch: string; sources: Selection['sources']}>();
  const [busy, setBusy] = useState(false);
  const [oauthBusy, setOauthBusy] = useState(false);
  const [remote, setRemote] = useState<'rest' | 'mcp'>('rest');
  const lock = useRef(false);
  function refresh() { setSettings(undefined); setError(false); setVersion(v => v + 1); }
  function silentRefresh() { setError(false); setVersion(v => v + 1); }
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const state = params.get('notion');
    if (state) {
      if (state === 'connected' || state === 'rest-connected') {
        const connection = state === 'connected' ? 'mcp' : 'rest';
        setRemote(connection);
        publishNotionConnectionChange(connection);
        setNotice('已完成 Notion 授权连接。');
      }
      if (state === 'error') setNotice(params.get('reason') || 'Notion 连接未完成。');
      params.delete('notion'); params.delete('reason');
      const next = params.toString();
      window.history.replaceState(null, '', window.location.pathname + (next ? '?' + next : ''));
    }
  }, []);
  async function launchOAuth(connection: 'rest' | 'mcp', credentials?: { clientId: string; clientSecret: string }) {
    if (oauthBusy) return;
    setOauthBusy(true);
    setNotice('');
    try {
      const send = (path: string, body: object) => fetch(path, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (credentials) {
        const config = await send('/api/notion/oauth/config', credentials);
        if (!config.ok) throw new Error('未能保存 Notion REST 凭据。');
      }
      const res = await send('/api/notion/oauth/start', { connection });
      const body = await res.json().catch(() => ({})) as { authorizeUrl?: string; error?: string };
      if (!res.ok || !body.authorizeUrl) throw new Error(body.error || '无法发起 Notion 连接。');
      window.location.assign(body.authorizeUrl);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '无法发起 Notion 连接。');
      setOauthBusy(false);
    }
  }
  async function disconnectOAuth(connection: 'rest' | 'mcp') {
    if (oauthBusy) return;
    setOauthBusy(true);
    setNotice('');
    try {
      const res = await fetch('/api/notion/oauth/disconnect', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true, connection }) });
      if (!res.ok) throw new Error('断开 Notion 连接失败。');
      const receipt = await res.json();
      if (receipt.disconnected !== true || typeof receipt.revision !== 'string') throw new Error('未收到断连回执。');
      publishNotionConnectionChange(connection, receipt.revision);
      setNotice(receipt.remoteRevoked ? '已断开 Notion MCP 连接。' : '已撤回本机连接授权。');
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '断开 Notion 连接失败。');
      if (connection === 'mcp') void readSettings().then(current => {
        if (current.oauth?.state === 'disconnecting' && typeof current.oauth.revision === 'string')
          publishNotionConnectionChange('mcp', current.oauth.revision);
      }).catch(() => {});
      refresh();
    } finally {
      setOauthBusy(false);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    readSettings(controller.signal).then(state => {
      if (!controller.signal.aborted) {
        setSettings(state);
        setPending(previous => previous && commandBasis(state, previous.cmd) === previous.basis ? previous : undefined);
      }
    }).catch(() => {
      if (!controller.signal.aborted) {
        setSettings(previous => {
          if (!previous) setError(true);
          return previous;
        });
      }
    });
    return () => controller.abort();
  }, [version]);
  useEffect(() => {
    const invalidate = () => { setSuccess(undefined); refresh(); };
    const stored = (e: StorageEvent) => { if (e.key === latestKey) invalidate(); };
    const events = ['online', 'offline', latestKey];
    const disconnectRest = subscribeNotionConnection('rest', invalidate);
    const disconnectMcp = subscribeNotionConnection('mcp', invalidate);
    events.forEach(name => window.addEventListener(name, invalidate));
    window.addEventListener('focus', silentRefresh);
    window.addEventListener('storage', stored);
    return () => {
      disconnectRest();
      disconnectMcp();
      events.forEach(name => window.removeEventListener(name, invalidate));
      window.removeEventListener('focus', silentRefresh);
      window.removeEventListener('storage', stored);
    };
  }, []);
  async function submit(cmd: Command) {
    if (lock.current || !settings || !navigator.onLine) return;
    const basis = commandBasis(settings, cmd);
    lock.current = true;
    setBusy(true);
    setNotice('');
    setSuccess(undefined);
    setPending(undefined);
    let sent = false;
    try {
      const current = await readSettings();
      if (commandBasis(current, cmd) !== basis) {
        setNotice('授权或配置已变化，请重新选择。');
        return;
      }
      sent = true;
      const path = cmd.action === 'purpose' ? '/sources/' + cmd.sourceId + '/purpose' :
        cmd.action === 'verify' ? '/mcp/verify' : '/selections/' + cmd.action;
      const response = await fetch('/api/notion' + path, {
        method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(cmd.body),
      });
      if (!response.ok) throw new ApiError(response.status);
      verifyGenerationReceipt(response, cmd.action === 'verify' ? current.watermark : cmd.body.deletionWatermark);
      const confirmation = checkReceipt(cmd, await response.json());
      setSuccess({config: configuration(current), cmd, ...confirmation});
    } catch (e) {
      if (!sent) setNotice('无法复核当前授权，操作未提交。');
      else if (e instanceof ApiError && e.status < 500) {
        setNotice(e.status === 403 ? '读取权限已失效，请核对 Notion 端访问权限及本机授权。' :
          e.status === 409 ? '授权版本或删除水位已变化，请核对最新状态。' : '宿主未接受操作，请核对最新授权状态。');
      } else {
        setNotice('未能确认操作结果。请核对最新授权状态。');
        setPending({cmd, basis});
      }
    } finally {
      refresh();
      lock.current = false;
      setBusy(false);
    }
  }
  const current = settings?.selections.find(s => s.selectionId === success?.cmd.body.selectionId);
  const confirmed = settings && success && current && configuration(settings) === success.config &&
    current.epoch === success.epoch && success.sources.every(ref => current.sources.some(r => r.id === ref.id && r.rev === ref.rev &&
      (!ref.accessEpoch || (r.accessEpoch === ref.accessEpoch && r.purpose?.length === 1 && r.purpose[0] === 'storage'))));
  const connected = remote === 'mcp' ? settings?.oauth?.connected : settings?.configured;
  const selections = remote === 'mcp' && !connected ? [] :
    settings?.selections.filter(selection => selection.remote === remote) ?? [];
  return <>
    {confirmed && <p role="status">{success.cmd.action === 'verify' ? '已核实此页访问权限。' : '已收到操作回执。'}</p>}
    {notice && <p role="status">{notice}</p>}
    {error ? <p role="alert">无法读取 Notion 授权状态。 <button onClick={refresh}>重新读取</button></p> :
      !settings ? <p role="status">正在读取 Notion 授权…</p> : <>
        <div className="notion-actions" role="group" aria-label="Notion 连接方式">
          <button className="tonal-button" aria-pressed={remote === 'rest'} onClick={() => { setRemote('rest'); setSuccess(undefined); }}>REST 同步</button>
          <button className="tonal-button" aria-pressed={remote === 'mcp'} onClick={() => { setRemote('mcp'); setSuccess(undefined); }}>官方 MCP</button>
        </div>
        {remote === 'rest' && settings.rest && <RestConnection status={settings.rest} busy={oauthBusy}
          connect={credentials => void launchOAuth('rest', credentials)} disconnect={() => void disconnectOAuth('rest')} />}
        {remote === 'mcp' && settings.oauth && <ConnectionCard oauth={settings.oauth} busy={oauthBusy}
          onConnect={() => void launchOAuth('mcp')} onDisconnect={() => void disconnectOAuth('mcp')} />}
        {(connected || selections.length > 0) && <fieldset className="notion-sources" disabled={busy || !navigator.onLine}>
          <legend>只读来源</legend>
          {pending && commandBasis(settings, pending.cmd) === pending.basis && <button onClick={() => void submit(pending.cmd)}>重试原操作</button>}
          {connected && <GrantForm key={remote} settings={settings} submit={submit} remote={remote}/>}
          <h3>已有授权</h3>
          {!selections.length && <p>还没有授权来源。</p>}
          {selections.map(s => <section key={s.selectionId}>
            <strong>{s.label || s.root.id}</strong>
            <p>{s.root.kind === 'page' ? '页面' : '数据源'}{s.label && s.label !== s.root.id && ' · ' + s.root.id} · 授权版本 {s.epoch}</p>
            <p>{s.active ? '本机已授权' : '本机已撤销'} · {purposes[s.preset]}</p>
              {s.remote === 'mcp' && s.active && <button className="tonal-button" onClick={() => void submit({action: 'verify',
                body: {requestId: requestId(), selectionId: s.selectionId, expectedEpoch: s.epoch,
                  deletionWatermark: settings.watermark, remote: 'mcp'}})}>核实此页访问</button>}
              {s.remote === 'mcp' && s.active && <button className="text-button" onClick={() => void submit({action: 'revoke',
                body: {requestId: requestId(), selectionId: s.selectionId, expectedEpoch: s.epoch,
                  deletionWatermark: settings.watermark}})}>撤销授权</button>}
              {s.remote === 'rest' && s.active && <><p>接收方 · 本人（保存）</p>
              {s.recipients.map(recipient => {
                const option = settings.presets.find(p => p.id === s.preset)?.allowedRecipients.find(r => sameRecipient(r, recipient));
                const name = option?.label || recipient.label || recipient.id;
                return <div className="notion-recipient" key={JSON.stringify([recipient.id, recipient.purpose])}>
                  <span>{name}（{purposeLabel(recipient.purpose)}）{!option && ' · 当前配置已失效'}</span>
                  <button className="text-button" aria-label={'撤销 ' + name + ' 的' + purposeLabel(recipient.purpose) + '授权'}
                    onClick={() => void submit({action: 'revoke', body: {requestId: requestId(), selectionId: s.selectionId,
                      expectedEpoch: s.epoch, deletionWatermark: settings.watermark, recipient: {id: recipient.id, purpose: recipient.purpose}}})}>撤销此接收方</button>
                </div>;
              })}
              <ul>{s.sources.map(ref => <li key={ref.id}>{ref.id} · 第 {ref.rev} 版
                {ref.purpose && <span> · {ref.purpose.map(purposeLabel).join('、')}</span>}
                {validWatermark(ref.accessEpoch) && ref.purpose?.some(p => p !== 'storage') &&
                  <button className="text-button" aria-label={'将 ' + ref.id + ' 设为仅本人存储'}
                    onClick={() => void submit({action: 'purpose', sourceId: ref.id, body: {
                      requestId: requestId(), selectionId: s.selectionId, expectedEpoch: s.epoch,
                      deletionWatermark: settings.watermark, expectedRev: ref.rev, accessEpoch: ref.accessEpoch!, preset: 'storage',
                    }})}>仅本人存储</button>}
              </li>)}</ul>
              {(['sync', 'revoke'] as const).map(action => <button key={action} className="text-button"
                disabled={action === 'sync' && !settings.configured}
                onClick={() => void submit({action, body: {requestId: requestId(), deletionWatermark: settings.watermark,
                  selectionId: s.selectionId, expectedEpoch: s.epoch}})}>{action === 'sync' ? '同步来源' : '撤销授权'}</button>)}</>}
          </section>)}
        </fieldset>}
      </>}
  </>;
}
