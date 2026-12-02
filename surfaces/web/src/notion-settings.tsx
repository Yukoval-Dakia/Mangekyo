import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError, requestId } from './api';
import { latestKey, validWatermark, verifyGenerationReceipt } from './deletion-watermark';
import { publishNotionConnectionChange, subscribeNotionConnection } from './notion-connection-events';
import { Banner, Button, Chip, Disclosure, LoadingIndicator, ModalDialog, SurfaceCard } from './ui';
import './notion-settings.css';

const purposes = { storage: '仅自己保存', learning: '允许用于学习', 'turn-only': '仅本轮使用', temporary: '不留存临时' };
type Preset = keyof typeof purposes;
type Root = { kind: 'page' | 'data-source'; id: string };
type Recipient = { id: string; purpose: string; label?: string };
type Source = { id: string; rev: number; accessEpoch?: string; purpose?: string[] };
type Selection = {
  selectionId: string;
  epoch: string;
  active: boolean;
  label: string;
  root: Root;
  preset: Preset;
  recipients: Recipient[];
  sources: Source[];
  remote: 'rest' | 'mcp';
};
type OAuthStatus = {
  state: 'none' | 'connected' | 'reauth_required' | 'disconnecting';
  connected: boolean;
  workspaceName?: string;
  workspaceId?: string;
  connectedAt?: string;
  endpoint: string;
  revision?: string;
};
type RestStatus = {
  hasClientConfig: boolean;
  connected: boolean;
  authSource: 'oauth' | 'env_token' | 'none';
  workspaceName?: string;
  redirectUri: string;
};
type Settings = {
  configured: boolean;
  watermark: string;
  selections: Selection[];
  presets: { id: Preset; available: boolean; reason?: string; allowedRecipients: Recipient[] }[];
  oauth?: OAuthStatus;
  rest?: RestStatus;
};
type Command = {
  action: 'grant' | 'sync' | 'revoke' | 'purpose' | 'verify';
  sourceId?: string;
  body: {
    requestId: string;
    selectionId: string;
    expectedEpoch: string;
    deletionWatermark: string;
    root?: Root;
    preset?: Preset;
    recipients?: Recipient[];
    recipient?: Recipient;
    expectedRev?: number;
    accessEpoch?: string;
    remote?: 'mcp';
  };
};

const normalized = (id: string) => id.toLowerCase().replaceAll('-', '');
const sameRoot = (a: Root, b: Root) => a.kind === b.kind && normalized(a.id) === normalized(b.id);
const sameRecipient = (a: Recipient, b: Recipient) => a.id === b.id && a.purpose === b.purpose;
const purposeLabel = (purpose: string) => ({ storage: '仅自己保存', learning: '学习阅读', teaching: '教学讲解' }[purpose] || purpose);

function subscribeOnline(onStoreChange: () => void) {
  window.addEventListener('online', onStoreChange);
  window.addEventListener('offline', onStoreChange);
  return () => {
    window.removeEventListener('online', onStoreChange);
    window.removeEventListener('offline', onStoreChange);
  };
}

function useOnlineStatus() {
  return useSyncExternalStore(subscribeOnline, () => (typeof navigator === 'undefined' ? true : navigator.onLine), () => true);
}

async function readSettings(signal?: AbortSignal): Promise<Settings> {
  const response = await fetch('/api/notion/settings', { cache: 'no-store', signal: signal ?? null });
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

type Confirmation = { epoch: string; sources: Source[] };

function checkReceipt(cmd: Command, receipt: Record<string, unknown>): Confirmation {
  if (cmd.action === 'purpose') {
    if (receipt.id !== cmd.sourceId || typeof receipt.id !== 'string' || receipt.rev !== (cmd.body.expectedRev ?? 0) + 1 ||
        !validWatermark(receipt.accessEpoch) || !Array.isArray(receipt.purpose) ||
        receipt.purpose.length !== 1 || receipt.purpose[0] !== 'storage') throw new Error();
    return {
      epoch: cmd.body.expectedEpoch,
      sources: [{ id: receipt.id, rev: receipt.rev, accessEpoch: receipt.accessEpoch, purpose: ['storage'] }],
    };
  }
  const epoch = cmd.action === 'sync' ? cmd.body.expectedEpoch : String(BigInt(cmd.body.expectedEpoch) + 1n);
  if (cmd.action === 'verify') {
    if (receipt.selectionId !== cmd.body.selectionId || receipt.epoch !== cmd.body.expectedEpoch || receipt.verified !== true) throw new Error();
    return { epoch: cmd.body.expectedEpoch, sources: [] };
  }
  if (receipt.selectionId !== cmd.body.selectionId || receipt.epoch !== epoch) throw new Error();
  if (cmd.action === 'sync') {
    if (!Array.isArray(receipt.sources) || !receipt.sources.every(r =>
      r && typeof r.id === 'string' && Number.isSafeInteger(r.rev) && r.rev > 0)) throw new Error();
    return { epoch, sources: receipt.sources };
  }
  if (receipt.active !== (cmd.action === 'grant' || !!cmd.body.recipient)) throw new Error();
  return { epoch, sources: [] };
}

function NotionGlyph() {
  return (
    <svg className="notion-glyph" aria-hidden="true" viewBox="0 0 40 40" fill="none">
      <path d="m6 9 23-2 6 5v23l-23 2-6-6z" fill="var(--surface-container-lowest)" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" />
      <path d="m6 9 6 5 23-2M12 14v23m5-7V19l10 9V17" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function parseNotionInput(raw: string, allowRawId: boolean): { id?: string; hint?: string } {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  if (allowRawId) {
    const rawId = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.exec(trimmed)?.[0];
    if (rawId) return { id: rawId };
  }
  const urlMatch = /https?:\/\/[^\s]+/i.exec(trimmed)?.[0]
    ?? (/^(?:www\.)?notion\.(?:so|site)\/[^\s]+/i.test(trimmed) ? `https://${trimmed}` : trimmed);
  try {
    const url = new URL(urlMatch);
    if (url.protocol !== 'https:' || url.username || url.password || url.port ||
        (!['notion.so', 'www.notion.so'].includes(url.hostname) && !url.hostname.endsWith('.notion.site'))) {
      return { hint: '请粘贴以 notion.so 或 notion.site 开头的笔记网址。' };
    }
    const tail = url.pathname.split('/').filter(Boolean).at(-1) ?? '';
    const id = /(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{32})$/i.exec(tail)?.[0];
    if (!id) {
      return { hint: '这看起来像工作区首页链接，请先点进具体的一篇笔记，再点右上角「复制链接」。' };
    }
    return { id };
  } catch {
    return { hint: '未能识别为 Notion 笔记网址，请从 Notion 页面右上角复制完整链接后粘贴。' };
  }
}

function ConnectionCard({
  oauth,
  busy,
  online,
  onConnect,
  onDisconnect,
}: {
  oauth: OAuthStatus;
  busy: boolean;
  online: boolean;
  onConnect: () => void;
  onDisconnect: () => void;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const connected = oauth.state === 'connected';
  const reauth = oauth.state === 'reauth_required';
  const disconnecting = oauth.state === 'disconnecting';

  return (
    <>
      <SurfaceCard as="section" tone="lowest" className="notion-card" aria-label="Notion 账号连接">
        <header className="notion-card-head">
          <NotionGlyph />
          <div className="notion-card-title">
            <strong>Notion 账号连接（推荐）</strong>
            {connected && <Chip tone="sage">已连接{oauth.workspaceName ? ` · ${oauth.workspaceName}` : ''}</Chip>}
            {reauth && <Chip tone="amber">需要重新授权</Chip>}
          </div>
        </header>

        {oauth.state === 'none' && (
          <>
            <p className="notion-copy">直接登录你的 Notion 账号并勾选允许 Mangekyō 只读的笔记，无需手填密钥。</p>
            <Button variant="filled" className="notion-connect" disabled={!online} loading={busy} onClick={onConnect}>
              {busy ? '正在前往 Notion 授权…' : '使用 Notion 账号连接'}
            </Button>
          </>
        )}

        {connected && (
          <>
            <p className="notion-copy">已开启只读授权，你可以随时调整允许读取的页面或断开连接。</p>
            <div className="notion-actions">
              <Button variant="tonal" disabled={!online} loading={busy} onClick={onConnect}>
                更改授权页面
              </Button>
              <Button variant="danger" disabled={busy} onClick={() => setConfirmOpen(true)}>
                断开连接
              </Button>
            </div>
          </>
        )}

        {reauth && (
          <>
            <p className="notion-copy">Notion 授权已过期或被撤销，重新连接前不会读取任何页面。</p>
            <div className="notion-actions">
              <Button variant="filled" disabled={!online} loading={busy} onClick={onConnect}>
                重新连接 Notion
              </Button>
              <Button variant="danger" disabled={busy} onClick={() => setConfirmOpen(true)}>
                移除连接
              </Button>
            </div>
          </>
        )}

        {disconnecting && (
          <Banner tone="amber" action={<Button variant="danger" size="sm" disabled={busy} onClick={onDisconnect}>重试断开</Button>}>
            本地已停止读取，还差最后一步向 Notion 通知撤回授权。
          </Banner>
        )}
      </SurfaceCard>

      <ModalDialog
        open={confirmOpen}
        onClose={() => setConfirmOpen(false)}
        title={connected ? '断开 Notion 连接？' : '移除 Notion 连接？'}
        footer={
          <>
            <Button variant="tonal" onClick={() => setConfirmOpen(false)}>取消</Button>
            <Button variant="danger" onClick={() => { setConfirmOpen(false); onDisconnect(); }}>
              {connected ? '确认断开' : '确认移除'}
            </Button>
          </>
        }
      >
        <p className="notion-copy">断开后，Mangekyō 将不再读取这些 Notion 笔记，也不会删除你在 Notion 里的原稿。</p>
      </ModalDialog>
    </>
  );
}

function GrantForm({
  settings,
  remote,
  submit,
}: {
  settings: Settings;
  remote: 'rest' | 'mcp';
  submit: (cmd: Command) => void;
}) {
  const [link, setLink] = useState('');
  const [kind, setKind] = useState<Root['kind']>('page');
  const [preset, setPreset] = useState<Preset>('storage');
  const [checked, setChecked] = useState<string[]>([]);
  const option = settings.presets.find(item => item.id === preset);
  const reader = option?.allowedRecipients.find(item => item.id === 'studio:learning-reader' && item.purpose === 'learning');
  const models = option?.allowedRecipients.filter(r => r.purpose === 'teaching') ?? [];
  const recipients = preset === 'learning'
    ? [...(reader ? [reader] : []), ...models.filter(r => checked.includes(r.id))]
    : [];
  const mcp = remote === 'mcp';
  const parsed = parseNotionInput(link, !mcp);
  const root = parsed.id ? { kind, id: parsed.id } : undefined;
  const allowed = (mcp ? settings.oauth?.connected : settings.configured) && option?.available && !!root &&
    (preset === 'storage' || (preset === 'learning' && recipients.length > 0));
  const previous = root && settings.selections.find(item => item.remote === remote && sameRoot(item.root, root));

  return (
    <form
      className="notion-grant"
      onSubmit={event => {
        event.preventDefault();
        if (!allowed || !root) return;
        submit({
          action: 'grant',
          body: {
            requestId: requestId(),
            deletionWatermark: settings.watermark,
            selectionId: previous?.selectionId ?? requestId(),
            expectedEpoch: previous?.epoch ?? '0',
            root,
            preset,
            recipients: recipients.map(({ id, purpose }) => ({ id, purpose })),
            ...(mcp ? { remote: 'mcp' } : {}),
          },
        });
      }}
    >
      {!mcp && (
        <label className="field">
          内容类型
          <select value={kind} onChange={event => setKind(event.target.value as Root['kind'])}>
            <option value="page">单篇笔记</option>
            <option value="data-source">数据库表格</option>
          </select>
        </label>
      )}
      <label className="field">
        粘贴 Notion 笔记网址
        <input
          type={mcp ? 'url' : 'text'}
          value={link}
          placeholder="https://www.notion.so/..."
          onChange={event => { setLink(event.target.value); setChecked([]); }}
        />
      </label>
      {parsed.hint && <p className="notion-hint" role="alert">{parsed.hint}</p>}

      {root && !mcp && (
        <fieldset className="notion-presets">
          <legend>读取用途</legend>
          {settings.presets.map(item => {
            const usable = item.available && (item.id === 'storage' || (item.id === 'learning' &&
              item.allowedRecipients.some(r => r.purpose === 'teaching' || (r.id === 'studio:learning-reader' && r.purpose === 'learning'))));
            return (
              <label key={item.id} className="notion-choice">
                <input
                  type="radio"
                  name="notion-purpose"
                  checked={preset === item.id && !!usable}
                  disabled={!usable}
                  onChange={() => { setPreset(item.id); setChecked([]); }}
                />
                <span>{purposes[item.id]}</span>
                {item.reason && <small>{item.reason}</small>}
              </label>
            );
          })}
        </fieldset>
      )}

      {root && (preset === 'storage' ? (
        <p className="notion-copy">读取范围：仅自己保存</p>
      ) : (
        <>
          {reader && <p className="notion-copy">读取范围：{reader.label || '学习空间'}（学习阅读）</p>}
          {models.length > 0 && (
            <fieldset className="notion-presets">
              <legend>允许在讲解时参考的模型</legend>
              {models.map(model => (
                <label key={model.id} className="notion-choice">
                  <input
                    type="checkbox"
                    checked={checked.includes(model.id)}
                    onChange={e => setChecked(e.target.checked
                      ? [...checked, model.id]
                      : checked.filter(id => id !== model.id))}
                  />
                  <span>{model.label || model.id}（教学讲解）</span>
                </label>
              ))}
            </fieldset>
          )}
        </>
      ))}

      {previous?.active && <p className="notion-copy">更新后会按新的用途与权限替换这份笔记的旧授权。</p>}
      {root && <Button type="submit" variant="tonal" disabled={!allowed}>{previous?.active ? '更新授权' : '添加这份笔记'}</Button>}
    </form>
  );
}

function RestAdvancedCard({
  status,
  busy,
  connect,
  disconnect,
  children,
}: {
  status: RestStatus;
  busy: boolean;
  connect: (credentials?: { clientId: string; clientSecret: string }) => void;
  disconnect: () => void;
  children?: React.ReactNode;
}) {
  const [id, setId] = useState('');
  const [secret, setSecret] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const environmentToken = status.authSource === 'env_token';

  return (
    <Disclosure
      variant="card"
      defaultOpen={status.connected}
      summary={<><strong>高级：自建 Notion 应用同步</strong><span>仅在需要同步整张数据库表格或使用自建应用时展开。</span></>}
    >
      <div className="notion-advanced-body">
        <p className="notion-copy" role="status">
          {status.connected ? `已连接${status.workspaceName ? ` · ${status.workspaceName}` : ''}` : '尚未配置自建应用同步。'}
        </p>
        <div className="notion-actions">
          {status.hasClientConfig && (
            <Button variant="tonal" size="sm" disabled={busy} onClick={() => connect()}>
              {status.connected ? '重新授权' : '连接自建应用'}
            </Button>
          )}
          {status.connected && (
            <Button variant="danger" size="sm" disabled={busy} onClick={() => setConfirmOpen(true)}>
              {environmentToken ? '撤回已授权笔记' : '断开自建应用'}
            </Button>
          )}
        </div>

        <Disclosure variant="inline" summary="填写应用编号与密钥">
          <div className="notion-grant">
            <label className="field">应用编号（Client ID）<input value={id} onChange={event => setId(event.target.value)} /></label>
            <label className="field">应用密钥（Client Secret）<input type="password" value={secret} onChange={event => setSecret(event.target.value)} /></label>
            <p className="notion-copy">回调地址：<code>{status.redirectUri}</code></p>
            <Button variant="tonal" size="sm" disabled={busy || !id || !secret} onClick={() => connect({ clientId: id, clientSecret: secret })}>
              保存并前往授权
            </Button>
          </div>
        </Disclosure>

        {children}

        <ModalDialog
          open={confirmOpen}
          onClose={() => setConfirmOpen(false)}
          title={environmentToken ? '撤回已授权的 Notion 笔记？' : '断开自建应用连接？'}
          footer={
            <>
              <Button variant="tonal" onClick={() => setConfirmOpen(false)}>取消</Button>
              <Button variant="danger" onClick={() => { setConfirmOpen(false); disconnect(); }}>确认断开</Button>
            </>
          }
        >
          <p className="notion-copy">
            {environmentToken
              ? '将撤回本机对这些笔记的同步授权；环境变量由当前运行环境管理。'
              : '将清除已保存的应用授权并停止同步，不会改动你的 Notion 原稿。'}
          </p>
        </ModalDialog>
      </div>
    </Disclosure>
  );
}

function SelectionList({
  selections,
  settings,
  submit,
}: {
  selections: readonly Selection[];
  settings: Settings;
  submit: (cmd: Command) => void;
}) {
  if (!selections.length) return <p className="notion-copy">还没有授权的 Notion 笔记。</p>;
  return (
    <ul className="notion-selection-list">
      {selections.map(s => (
        <li key={s.selectionId} className="notion-selection-item">
          <div className="notion-selection-head">
            <strong>{s.label || 'Notion 笔记'}</strong>
            <Chip tone={s.active ? 'sage' : 'neutral'}>
              {s.active ? purposes[s.preset] : '已撤销'}
            </Chip>
          </div>
          <p className="notion-copy">
            {s.root.kind === 'page' ? '单篇笔记' : '数据库表格'} · {s.active ? '已授权只读' : '已停止读取'}
          </p>

          {s.remote === 'mcp' && s.active && (
            <div className="notion-actions">
              <Button
                variant="tonal"
                size="sm"
                onClick={() => submit({
                  action: 'verify',
                  body: {
                    requestId: requestId(),
                    selectionId: s.selectionId,
                    expectedEpoch: s.epoch,
                    deletionWatermark: settings.watermark,
                    remote: 'mcp',
                  },
                })}
              >
                核查访问权限
              </Button>
              <Button
                variant="text"
                size="sm"
                onClick={() => submit({
                  action: 'revoke',
                  body: {
                    requestId: requestId(),
                    selectionId: s.selectionId,
                    expectedEpoch: s.epoch,
                    deletionWatermark: settings.watermark,
                  },
                })}
              >
                撤销授权
              </Button>
            </div>
          )}

          {s.remote === 'rest' && s.active && (
            <>
              {s.recipients.length > 0 && (
                <div className="notion-recipients">
                  {s.recipients.map(recipient => {
                    const option = settings.presets.find(p => p.id === s.preset)?.allowedRecipients.find(r => sameRecipient(r, recipient));
                    const name = option?.label || recipient.label || recipient.id;
                    return (
                      <div className="notion-recipient" key={`${recipient.id}:${recipient.purpose}`}>
                        <span>{name}（{purposeLabel(recipient.purpose)}）{!option && ' · 已失效'}</span>
                        <Button
                          variant="text"
                          size="sm"
                          onClick={() => submit({
                            action: 'revoke',
                            body: {
                              requestId: requestId(),
                              selectionId: s.selectionId,
                              expectedEpoch: s.epoch,
                              deletionWatermark: settings.watermark,
                              recipient: { id: recipient.id, purpose: recipient.purpose },
                            },
                          })}
                        >
                          停止供其使用
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}
              {s.sources.length > 0 && (
                <ul className="notion-source-refs">
                  {s.sources.map(ref => (
                    <li key={ref.id}>
                      <span>已同步笔记（更新 {ref.rev} 次）{ref.purpose ? ` · ${ref.purpose.map(purposeLabel).join('、')}` : ''}</span>
                      {validWatermark(ref.accessEpoch) && ref.purpose?.some(p => p !== 'storage') && (
                        <Button
                          variant="text"
                          size="sm"
                          onClick={() => submit({
                            action: 'purpose',
                            sourceId: ref.id,
                            body: {
                              requestId: requestId(),
                              selectionId: s.selectionId,
                              expectedEpoch: s.epoch,
                              deletionWatermark: settings.watermark,
                              expectedRev: ref.rev,
                              accessEpoch: ref.accessEpoch!,
                              preset: 'storage',
                            },
                          })}
                        >
                          改为仅自己保存
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              <div className="notion-actions">
                <Button
                  variant="tonal"
                  size="sm"
                  disabled={!settings.configured}
                  onClick={() => submit({
                    action: 'sync',
                    body: {
                      requestId: requestId(),
                      deletionWatermark: settings.watermark,
                      selectionId: s.selectionId,
                      expectedEpoch: s.epoch,
                    },
                  })}
                >
                  立即同步
                </Button>
                <Button
                  variant="text"
                  size="sm"
                  onClick={() => submit({
                    action: 'revoke',
                    body: {
                      requestId: requestId(),
                      deletionWatermark: settings.watermark,
                      selectionId: s.selectionId,
                      expectedEpoch: s.epoch,
                    },
                  })}
                >
                  撤销授权
                </Button>
              </div>
            </>
          )}
        </li>
      ))}
    </ul>
  );
}

export function NotionSettings() {
  const online = useOnlineStatus();
  const [settings, setSettings] = useState<Settings>();
  const [version, setVersion] = useState(0);
  const [error, setError] = useState(false);
  const [notice, setNotice] = useState<{ tone: 'sage' | 'amber' | 'danger'; text: string } | null>(null);
  const [pending, setPending] = useState<{ cmd: Command; basis: string }>();
  const [success, setSuccess] = useState<{ config: string; cmd: Command; epoch: string; sources: Selection['sources'] }>();
  const [busy, setBusy] = useState(false);
  const [oauthBusy, setOauthBusy] = useState(false);
  const lock = useRef(false);
  const lastFetchedRef = useRef(0);

  // 静默 SWR 刷新：绝不清空已有 settings，防止切回浏览器标签时卸载用户正在填写的表单
  const softRefresh = useCallback((force = false) => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) return;
    if (!force && Date.now() - lastFetchedRef.current < 15_000) return;
    lastFetchedRef.current = Date.now();
    setError(false);
    setVersion(v => v + 1);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const state = params.get('notion');
    if (state) {
      if (state === 'connected' || state === 'rest-connected') {
        const connection = state === 'connected' ? 'mcp' : 'rest';
        publishNotionConnectionChange(connection);
        setNotice({ tone: 'sage', text: '已完成 Notion 账号授权。' });
      }
      if (state === 'error') {
        setNotice({ tone: 'danger', text: params.get('reason') || 'Notion 授权未完成，请重试。' });
      }
      params.delete('notion');
      params.delete('reason');
      const next = params.toString();
      window.history.replaceState(null, '', window.location.pathname + (next ? '?' + next : ''));
    }
  }, []);

  async function launchOAuth(connection: 'rest' | 'mcp', credentials?: { clientId: string; clientSecret: string }) {
    if (oauthBusy) return;
    setOauthBusy(true);
    setNotice(null);
    try {
      const send = (path: string, body: object) => fetch(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (credentials) {
        const config = await send('/api/notion/oauth/config', credentials);
        if (!config.ok) throw new Error('未能保存自建应用配置，请检查编号与密钥。');
      }
      const res = await send('/api/notion/oauth/start', { connection });
      const body = await res.json().catch(() => ({})) as { authorizeUrl?: string; error?: string };
      if (!res.ok || !body.authorizeUrl) throw new Error(body.error || '暂时无法发起 Notion 授权。');
      window.location.assign(body.authorizeUrl);
    } catch (e) {
      setNotice({ tone: 'danger', text: e instanceof Error ? e.message : '暂时无法发起 Notion 授权。' });
      setOauthBusy(false);
    }
  }

  async function disconnectOAuth(connection: 'rest' | 'mcp') {
    if (oauthBusy) return;
    setOauthBusy(true);
    setNotice(null);
    try {
      const res = await fetch('/api/notion/oauth/disconnect', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmed: true, connection }),
      });
      if (!res.ok) throw new Error('断开 Notion 连接失败，请稍后重试。');
      const receipt = await res.json();
      if (receipt.disconnected !== true || typeof receipt.revision !== 'string') throw new Error('断开确认超时，请刷新核对状态。');
      publishNotionConnectionChange(connection, receipt.revision);
      setNotice({ tone: 'sage', text: receipt.remoteRevoked ? '已断开 Notion 连接。' : '已撤回本机连接授权。' });
    } catch (e) {
      setNotice({ tone: 'danger', text: e instanceof Error ? e.message : '断开 Notion 连接失败。' });
      if (connection === 'mcp') {
        void readSettings().then(current => {
          if (current.oauth?.state === 'disconnecting' && typeof current.oauth.revision === 'string') {
            publishNotionConnectionChange('mcp', current.oauth.revision);
          }
        }).catch(() => {});
      }
      softRefresh(true);
    } finally {
      setOauthBusy(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    readSettings(controller.signal).then(state => {
      if (!controller.signal.aborted) {
        lastFetchedRef.current = Date.now();
        setSettings(state);
        setError(false);
        setPending(previous => (previous && commandBasis(state, previous.cmd) === previous.basis ? previous : undefined));
      }
    }).catch(() => {
      if (!controller.signal.aborted && !settings) setError(true);
    });
    return () => controller.abort();
  }, [version]);

  useEffect(() => {
    const invalidate = () => { setSuccess(undefined); softRefresh(true); };
    const onFocus = () => softRefresh(false);
    const stored = (e: StorageEvent) => { if (e.key === latestKey) invalidate(); };
    const disconnectRest = subscribeNotionConnection('rest', invalidate);
    const disconnectMcp = subscribeNotionConnection('mcp', invalidate);
    window.addEventListener('online', invalidate);
    window.addEventListener('focus', onFocus);
    window.addEventListener(latestKey, invalidate);
    window.addEventListener('storage', stored);
    return () => {
      disconnectRest();
      disconnectMcp();
      window.removeEventListener('online', invalidate);
      window.removeEventListener('focus', onFocus);
      window.removeEventListener(latestKey, invalidate);
      window.removeEventListener('storage', stored);
    };
  }, [softRefresh]);

  async function submit(cmd: Command) {
    if (lock.current || !settings || !online) return;
    const basis = commandBasis(settings, cmd);
    lock.current = true;
    setBusy(true);
    setNotice(null);
    setSuccess(undefined);
    setPending(undefined);
    let sent = false;
    try {
      const current = await readSettings();
      if (commandBasis(current, cmd) !== basis) {
        setNotice({ tone: 'amber', text: '页面权限刚才已在别处更新，已为你刷新最新状态，请确认后再操作。' });
        return;
      }
      sent = true;
      const path = cmd.action === 'purpose'
        ? '/sources/' + cmd.sourceId + '/purpose'
        : cmd.action === 'verify'
          ? '/mcp/verify'
          : '/selections/' + cmd.action;
      const response = await fetch('/api/notion' + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(cmd.body),
      });
      if (!response.ok) throw new ApiError(response.status);
      verifyGenerationReceipt(response, cmd.action === 'verify' ? current.watermark : cmd.body.deletionWatermark);
      const confirmation = checkReceipt(cmd, await response.json());
      setSuccess({ config: configuration(current), cmd, ...confirmation });
    } catch (e) {
      if (!sent) {
        setNotice({ tone: 'amber', text: '暂时无法核对当前授权状态，本次操作未提交。' });
      } else if (e instanceof ApiError && e.status < 500) {
        setNotice({
          tone: 'danger',
          text: e.status === 403
            ? 'Notion 端的读取权限已失效，请点击「更改授权页面」重新放行。'
            : e.status === 409
              ? '权限状态刚才已在别处更新，已为你刷新，请核对后再试。'
              : '这次更改未生效，请核对页面权限后重试。',
        });
      } else {
        setNotice({ tone: 'amber', text: '未能确认更改是否生效，请刷新核对最新状态。' });
        setPending({ cmd, basis });
      }
    } finally {
      softRefresh(true);
      lock.current = false;
      setBusy(false);
    }
  }

  const current = settings?.selections.find(s => s.selectionId === success?.cmd.body.selectionId);
  const confirmed = settings && success && current && configuration(settings) === success.config &&
    current.epoch === success.epoch && success.sources.every(ref => current.sources.some(r => r.id === ref.id && r.rev === ref.rev &&
      (!ref.accessEpoch || (r.accessEpoch === ref.accessEpoch && r.purpose?.length === 1 && r.purpose[0] === 'storage'))));

  const mcpConnected = Boolean(settings?.oauth?.connected);
  const mcpSelections = mcpConnected ? (settings?.selections.filter(s => s.remote === 'mcp') ?? []) : [];
  const restSelections = settings?.selections.filter(s => s.remote === 'rest') ?? [];

  return (
    <div className="notion-root">
      {!online && (
        <Banner tone="amber">当前处于离线状态：可查看已有授权，恢复联网后再进行连接或同步。</Banner>
      )}
      {confirmed && (
        <Banner tone="sage">{success.cmd.action === 'verify' ? '已确认可以正常读取这篇笔记。' : '授权更改已生效。'}</Banner>
      )}
      {notice && <Banner tone={notice.tone}>{notice.text}</Banner>}

      {error && !settings ? (
        <Banner tone="danger" action={<Button variant="tonal" size="sm" onClick={() => softRefresh(true)}>重新读取</Button>}>
          暂时无法读取 Notion 连接状态。
        </Banner>
      ) : !settings ? (
        <LoadingIndicator inline label="正在读取 Notion 连接状态…" />
      ) : (
        <>
          {settings.oauth && (
            <ConnectionCard
              oauth={settings.oauth}
              busy={oauthBusy}
              online={online}
              onConnect={() => void launchOAuth('mcp')}
              onDisconnect={() => void disconnectOAuth('mcp')}
            />
          )}

          {pending && commandBasis(settings, pending.cmd) === pending.basis && (
            <Banner tone="amber" action={<Button variant="tonal" size="sm" onClick={() => void submit(pending.cmd)}>重试上次操作</Button>}>
              上次操作尚未确认结果。
            </Banner>
          )}

          {(mcpConnected || mcpSelections.length > 0) && (
            <fieldset className="notion-sources" disabled={busy || !online}>
              <legend>已授权只读的笔记</legend>
              {mcpConnected && <GrantForm settings={settings} submit={submit} remote="mcp" />}
              <SelectionList selections={mcpSelections} settings={settings} submit={submit} />
            </fieldset>
          )}

          {settings.rest && (
            <RestAdvancedCard
              status={settings.rest}
              busy={oauthBusy}
              connect={credentials => void launchOAuth('rest', credentials)}
              disconnect={() => void disconnectOAuth('rest')}
            >
              {(settings.configured || restSelections.length > 0) && (
                <fieldset className="notion-sources" disabled={busy || !online}>
                  <legend>自建应用同步的笔记</legend>
                  {settings.configured && <GrantForm settings={settings} submit={submit} remote="rest" />}
                  <SelectionList selections={restSelections} settings={settings} submit={submit} />
                </fieldset>
              )}
            </RestAdvancedCard>
          )}
        </>
      )}
    </div>
  );
}
