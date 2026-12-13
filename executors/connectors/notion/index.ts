import { randomUUID } from 'node:crypto';
import type { ExternalSourceVerifyOutcome } from '@mangekyo/kernel';
import type { ConnectorDescriptor, ConnectorFetchedSource, ConnectorRoot, SourceConnector } from '../connector-types.ts';
import { createCredentialVault, type CredentialVault } from '../credential-vault.ts';
import {
  notionConfirmPageAccess, notionId, notionReadPage, notionReadRows, notionRecord,
  NotionSourceUnavailable, NotionTemporaryFailure, notionVersion, type NotionRoot,
} from './api.ts';
import {
  completeNotionOAuthCallback, disconnectNotionOAuth, getNotionOAuthStatus, legacyNotionAccessToken,
  legacyNotionCallback, legacyNotionDisconnect, legacyNotionSaveConfig, legacyNotionStart, legacyNotionStatus,
  notionGrantId, notionOAuthCallbackPath, NotionOAuthError, officialNotionEndpoint, resolveNotionAccessToken,
  startNotionOAuth, testNotionEndpoint,
} from './oauth.ts';
import { openNotionReadTransport, openRestNotionReadTransport } from './transport.ts';

export * from './api.ts';
export * from './oauth.ts';
export * from './transport.ts';

export const NOTION_CONNECTOR_DESCRIPTOR: ConnectorDescriptor = {
  id: 'notion', kind: 'source', label: 'Notion',
  description: '授权读取指定 Notion 页面或数据源，并在每次模型或工具读取前确认远程权限。',
  authModes: ['oauth_pkce', 'oauth_client'],
  configSchema: [
    { key: 'clientId', label: 'OAuth Client ID', type: 'text', required: true, placeholder: '输入 Notion OAuth Client ID' },
    { key: 'clientSecret', label: 'OAuth Client Secret', type: 'secret', required: true, placeholder: '输入 Notion OAuth Client Secret' },
    {
      key: 'redirectUri', label: '回调地址（可选）', type: 'url', required: false,
      placeholder: `http://127.0.0.1:4317${notionOAuthCallbackPath}`,
    },
  ],
  legacyRoutePrefix: '/api/notion', readToolAlias: 'read_notion_source',
};

function toNotionRoot(input: unknown): NotionRoot {
  const record = notionRecord(input);
  if (record.kind !== 'page' && record.kind !== 'data-source') throw new Error('Notion 根来源类型无效。');
  return { kind: record.kind, id: notionId(record.id) };
}

function restOrigin(): string {
  const local = process.env.MANGEKYO_NOTION_TEST_ORIGIN?.trim();
  if (local) {
    if (!/^http:\/\/127\.0\.0\.1:(?!(?:4317|55432)$)[1-9]\d{0,4}$/.test(local)) throw new Error('Invalid local Notion test origin');
    return local;
  }
  return process.env.MANGEKYO_NOTION_API_ORIGIN?.trim() || 'https://api.notion.com';
}

const restAccessToken = (vault: CredentialVault) => process.env.MANGEKYO_NOTION_TEST_ORIGIN?.trim() ? 'isolated-notion-fixture' : legacyNotionAccessToken(vault);

export function createNotionConnector(vault: CredentialVault = createCredentialVault()): SourceConnector {
  const unavailable = (status: 502 | 503, message: string) => new NotionOAuthError(message, status, 'notion_unavailable');
  const openTransport = (remote?: string) => {
    if (remote === 'mcp') {
      const grantId = notionGrantId(vault);
      return openNotionReadTransport(testNotionEndpoint() ?? officialNotionEndpoint, grantId ? r => resolveNotionAccessToken(grantId, r, vault) : undefined, unavailable);
    }
    return openRestNotionReadTransport(restOrigin(), restAccessToken(vault), notionVersion, unavailable);
  };
  return {
    descriptor: NOTION_CONNECTOR_DESCRIPTOR, vault,
    getAuthStatus: async (hostHeader?: string) => ({ oauth: getNotionOAuthStatus(vault), rest: legacyNotionStatus(hostHeader, vault) }),
    saveConfig: async (input: Record<string, unknown>, hostHeader?: string) => legacyNotionSaveConfig(input, hostHeader, vault),
    async startOAuth(mode, hostHeader, binder, callbackPath) {
      if (mode === 'mcp' || mode === 'oauth_pkce') {
        if (!binder) throw new NotionOAuthError('缺少授权会话绑定令牌。', 400, 'notion_oauth_binder_missing');
        return startNotionOAuth(hostHeader, binder, vault, callbackPath);
      }
      return legacyNotionStart(hostHeader, vault, callbackPath);
    },
    async completeOAuth(params, binder, hostHeader, beforeConnect, callbackPath) {
      if (params.get('state')?.startsWith('mcp-')) {
        const res = await completeNotionOAuthCallback(params, binder, hostHeader, () => beforeConnect('mcp'), vault, callbackPath);
        return res.ok ? { ok: true, mode: 'mcp' } : res;
      }
      const res = await legacyNotionCallback(params, vault);
      return res.ok ? { ok: true, mode: 'rest' } : res;
    },
    async disconnect(mode, clearLocal) {
      if (mode === 'mcp' || mode === 'oauth_pkce') return disconnectNotionOAuth(() => clearLocal('mcp'), vault);
      await clearLocal('rest');
      legacyNotionDisconnect(undefined, vault);
      return { disconnected: true, revision: randomUUID(), remoteRevoked: false };
    },
    normalizeRoot: (input: unknown): ConnectorRoot => toNotionRoot(input),
    async confirmResourceAccess({ remote, root, resourceId, authorize, signal }): Promise<ExternalSourceVerifyOutcome> {
      const notionRoot = toNotionRoot(root);
      try {
        await openTransport(remote).read(notionConfirmPageAccess(notionRoot, notionId(resourceId)), authorize, signal);
        return 'authorized';
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof NotionSourceUnavailable && error.invalidated) {
          return error.invalidated.kind === 'selection' ? 'selection-withdrawn' : 'withdrawn';
        }
        return error instanceof NotionTemporaryFailure ? 'temporary-failure' : 'unconfirmed';
      }
    },
    async fetchSelectionResources({ remote, root, resourceId, since, authorize, signal }): Promise<readonly ConnectorFetchedSource[]> {
      const notionRoot = toNotionRoot(root), transport = openTransport(remote);
      const cursor = since ? { pageId: notionId(since.resourceId), lastEditedTime: since.lastEditedTime } : undefined;
      const targets: string[] = resourceId ? [notionId(resourceId)]
        : notionRoot.kind === 'page' ? [notionRoot.id]
          : (await transport.read(notionReadRows(notionRoot, cursor), authorize, signal)).map(r => r.pageId);
      const fetched: ConnectorFetchedSource[] = [];
      for (const pageId of targets) {
        const page = await transport.read(notionReadPage(notionRoot, pageId), authorize, signal);
        fetched.push({ resourceId: page.pageId, title: page.title, lastEditedTime: page.lastEditedTime, blocks: page.blocks });
      }
      return fetched;
    },
    hasActiveRemote: () => Boolean(process.env.MANGEKYO_NOTION_TEST_ORIGIN?.trim() || notionGrantId(vault) || legacyNotionAccessToken(vault)),
    activeGrantId: (remote?: string) => remote === 'mcp' ? notionGrantId(vault) : restAccessToken(vault) ? 'rest' : undefined,
  };
}
