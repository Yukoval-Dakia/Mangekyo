import type { ConnectorDescriptor, SourceConnector } from './connector-types.ts';
import { createCredentialVault, type CredentialVault } from './credential-vault.ts';
import { createNotionConnector } from './notion/index.ts';
import type { ConnectorRegistry } from './registry.ts';

export * from './bounded-http.ts';
export * from './connector-types.ts';
export * from './credential-vault.ts';
export * from './mcp-transport.ts';
export * from './registry.ts';
export { packSource } from './pack-source.ts';

function createApiKeyConnector(
  descriptor: ConnectorDescriptor, vault: CredentialVault, namespace: string, envFallbacks: readonly string[],
): SourceConnector {
  const resolve = () => vault.resolveSecretSync(namespace, 'apiKey', envFallbacks);
  return {
    descriptor, vault,
    async getAuthStatus() {
      const stored = vault.getSync<Record<string, unknown>>(namespace), token = resolve();
      return {
        connected: Boolean(token), authSource: stored?.apiKey ? 'vault' : token ? 'env' : 'none',
        ...(typeof stored?.baseUrl === 'string' ? { baseUrl: stored.baseUrl } : {}),
      };
    },
    async saveConfig(input: Record<string, unknown>) {
      const next: Record<string, unknown> = { ...(vault.getSync<Record<string, unknown>>(namespace) ?? {}) };
      for (const { key } of descriptor.configSchema) {
        if (input[key] === undefined) continue;
        const val = typeof input[key] === 'string' ? (input[key] as string).trim() : input[key];
        if (val === '' || val === null) delete next[key];
        else next[key] = val;
      }
      vault.setSync(namespace, next);
      return this.getAuthStatus();
    },
    async disconnect(_mode, clearLocal) {
      await clearLocal('api_key');
      vault.deleteSync(namespace);
      return { disconnected: true, revision: String(Date.now()), remoteRevoked: false };
    },
    hasActiveRemote: () => Boolean(resolve()),
  };
}

export function registerBuiltinConnectors(registry: ConnectorRegistry, vault: CredentialVault = createCredentialVault()): void {
  registry.register(createNotionConnector(vault));
  // 只注册有运行时解析点的凭据：mineru → host/core/intake.ts:mineruToken，exa → host/core/settings.ts:environmentExaApiKey。
  // 语音转写与视觉 OCR 凭据已收口到各自设置解析，不得在此重新引入无人解析的 connector 命名空间。
  // MinerU 服务地址只认 MANGEKYO_MINERU_BASE_URL（由 mineru.ts 校验并消费），connector schema 不再重复配置 baseUrl。
  const specs: [ConnectorDescriptor, readonly string[]][] = [
    [{
      id: 'mineru', kind: 'ocr', label: 'MinerU 云端解析', description: '复杂 PDF / 扫描件云端版面解析与公式识别。',
      authModes: ['api_key'],
      configSchema: [
        { key: 'apiKey', label: 'API Token', type: 'secret', required: true, placeholder: '输入 MinerU Token' },
      ],
    }, ['MANGEKYO_MINERU_TOKEN']],
    [{
      id: 'exa', kind: 'search', label: 'Exa 在线检索', description: '高质量学术与网页检索（未配置密钥时使用免密 MCP 模式）。',
      authModes: ['api_key', 'none'],
      configSchema: [{ key: 'apiKey', label: 'Exa API Key', type: 'secret', required: false, placeholder: '输入 Exa API Key' }],
    }, ['MANGEKYO_EXA_API_KEY', 'EXA_API_KEY']],
  ];
  for (const [desc, env] of specs) registry.register(createApiKeyConnector(desc, vault, `connector:${desc.id}`, env));
}
