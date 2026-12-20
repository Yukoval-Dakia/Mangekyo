import { afterEach, expect, it } from 'vitest';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { resolveVisionIntakeTarget } from '../intake-vision.ts';
import { intakeOptions } from '../intake.ts';

const envVision = {
  MANGEKYO_VISION_OCR_BASE_URL: 'https://env-vision.test/v1', MANGEKYO_VISION_OCR_MODEL: 'env-ocr-model',
  MANGEKYO_VISION_OCR_API_KEY: 'env-ocr-key', MANGEKYO_VISION_OCR_PROTOCOL: 'anthropic',
};
const provider = (model = 'group/powerful') => ({
  id: 'vision-route', label: '视觉模型', baseUrl: 'https://settings-vision.test/v1', protocol: 'openai' as const,
  model, reasoningEffort: 'default', apiKey: 'settings-key', credentialRevision: 'cred-vision-1',
});

let config: ReturnType<typeof openStudioTestConfig> | undefined;
afterEach(() => {
  config?.close();
  config = undefined;
});

function setupVision(
  prefix: string, active?: ReturnType<typeof provider> & { capabilities?: Record<string, unknown> },
  env: Record<string, string> = {}, withGrant = true,
) {
  config = openStudioTestConfig(prefix, env);
  if (!active) return;
  config.writeSettings({ version: 2, activeProviderId: active.id, mcpServers: [], allowSearch: false,
    providers: [active], routes: { vision: active.id } });
  if (withGrant) config.writeAccess({ version: 1 as const, routes: { [active.id]: {
    enabled: true, baseUrl: active.baseUrl, protocol: active.protocol,
    revision: 'grant-1', credentialRevision: active.credentialRevision,
  } } });
}

async function optionsFor(host: string) {
  setupVision('man329-vision-', { ...provider('auto/vision-v4.1-flash'), baseUrl: `https://${host}:8443/v1`,
    capabilities: { source: 'manual', supportsVision: true, contextWindow: 8192, maxOutputTokens: 1024 } });
  return intakeOptions();
}

it.each([
  '127.0.0.1', '127.0.0.2', 'localhost', '[::1]', '0.0.0.0', '10.0.1.2', '172.16.0.1', '172.31.255.254',
  '192.168.1.1', '169.254.1.1', '[fc00::1]', '[fdff::1]', '[fe80::1]', '[febf::1]', '[::ffff:7f00:1]', 'vision.local',
])('MAN-329 %s 隐藏内部地址和路由，仍显示识别模型', async host => {
  await expect(optionsFor(host))
    .resolves.toMatchObject({ visionOcr: true, visionRecipient: '当前设置的图片识别模型（vision-v4.1-flash）' });
});

it.each(['vision.example.org', '172.15.0.1', '172.32.0.1', '[2606:4700::1]'])(
  'MAN-329 公网识别保留接收方 %s 和模型名', async host => {
    await expect(optionsFor(host)).resolves.toMatchObject({ visionOcr: true, visionRecipient: `${host} · vision-v4.1-flash` });
  },
);

it('MAN-174 resolves vision OCR from authorized settings, never from MANGEKYO_VISION_OCR_*', async () => {
  const active = provider();
  setupVision('man174-vision-settings-', active, envVision);
  await expect(resolveVisionIntakeTarget()).resolves.toMatchObject({
    route: 'vision',
    config: { baseUrl: active.baseUrl, model: active.model, apiKey: active.apiKey, protocol: active.protocol },
  });
});

it.each([
  ['unconsented settings route', provider(), envVision],
  ['MANGEKYO_VISION_OCR_* alone', undefined, { ...envVision, MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' }],
] as const)('MAN-174 returns null for %s', async (_label, active, env) => {
  setupVision('man174-vision-null-', active, env, false);
  await expect(resolveVisionIntakeTarget()).resolves.toBeNull();
});
