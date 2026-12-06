import type { ConnectorDescriptor, SourceConnector } from './connector-types.ts';
import { createCredentialVault, type CredentialVault } from './credential-vault.ts';
import { createNotionConnector } from './notion/index.ts';
import type { ConnectorRegistry } from './registry.ts';

export * from './bounded-http.ts';
export * from './connector-types.ts';
export * from './credential-vault.ts';
export * from './mcp-transport.ts';
export * from './registry.ts';

function createApiKeyConnector(
  descriptor: ConnectorDescriptor,
  vault: CredentialVault,
  namespace: string,
  envFallbacks: readonly string[],
): SourceConnector {
  return {
    descriptor,
    vault,
    async getAuthStatus() {
      const stored = vault.getSync<Record<string, unknown>>(namespace);
      const token = vault.resolveSecretSync(namespace, 'apiKey', envFallbacks);
      return {
        connected: Boolean(token),
        authSource: stored?.apiKey ? 'vault' : token ? 'env' : 'none',
        ...(typeof stored?.baseUrl === 'string' ? { baseUrl: stored.baseUrl } : {}),
      };
    },
    async saveConfig(input: Record<string, unknown>) {
      const prior = vault.getSync<Record<string, unknown>>(namespace) ?? {};
      const next: Record<string, unknown> = { ...prior };
      for (const field of descriptor.configSchema) {
        if (input[field.key] === undefined) continue;
        const val = typeof input[field.key] === 'string' ? (input[field.key] as string).trim() : input[field.key];
        if (val === '' || val === null) delete next[field.key];
        else next[field.key] = val;
      }
      vault.setSync(namespace, next);
      return this.getAuthStatus();
    },
    async disconnect(_mode, clearLocal) {
      await clearLocal('api_key');
      vault.deleteSync(namespace);
      return { disconnected: true, revision: String(Date.now()), remoteRevoked: false };
    },
    hasActiveRemote() {
      return Boolean(vault.resolveSecretSync(namespace, 'apiKey', envFallbacks));
    },
  };
}

export function registerBuiltinConnectors(registry: ConnectorRegistry, vault: CredentialVault = createCredentialVault()): void {
  registry.register(createNotionConnector(vault));
  registry.register(createApiKeyConnector({
    id: 'mineru', kind: 'ocr', label: 'MinerU 云端解析',
    description: '复杂 PDF / 扫描件云端版面解析与公式识别。',
    authModes: ['api_key'],
    configSchema: [
      { key: 'apiKey', label: 'API Token', type: 'secret', required: true, placeholder: '输入 MinerU Token' },
      { key: 'baseUrl', label: '服务地址（可选）', type: 'url', required: false, placeholder: 'https://mineru.net' },
    ],
  }, vault, 'connector:mineru', ['MANGEKYO_MINERU_TOKEN']));
  registry.register(createApiKeyConnector({
    id: 'exa', kind: 'search', label: 'Exa 在线检索',
    description: '高质量学术与网页检索（未配置密钥时使用免密 MCP 模式）。',
    authModes: ['api_key', 'none'],
    configSchema: [{ key: 'apiKey', label: 'Exa API Key', type: 'secret', required: false, placeholder: '输入 Exa API Key' }],
  }, vault, 'connector:exa', ['MANGEKYO_EXA_API_KEY', 'EXA_API_KEY']));
  registry.register(createApiKeyConnector({
    id: 'speech', kind: 'ocr', label: '语音转写',
    description: '课堂口述与语音回答转写服务。',
    authModes: ['api_key'],
    configSchema: [{ key: 'apiKey', label: 'Speech API Key', type: 'secret', required: false }],
  }, vault, 'connector:speech', ['MANGEKYO_SPEECH_API_KEY']));
  registry.register(createApiKeyConnector({
    id: 'vision-ocr', kind: 'ocr', label: '视觉 OCR',
    description: '手写拍照与图片题目视觉识别模型。',
    authModes: ['api_key'],
    configSchema: [{ key: 'apiKey', label: 'Vision OCR API Key', type: 'secret', required: false }],
  }, vault, 'connector:vision-ocr', ['MANGEKYO_VISION_OCR_API_KEY']));
}
