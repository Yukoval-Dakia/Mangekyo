import { afterEach, expect, it } from 'vitest';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { resolveVisionIntakeTarget } from '../intake-vision.ts';
import { intakeOptions } from '../intake.ts';

const envVision = {
  MANGEKYO_VISION_OCR_BASE_URL: 'https://env-vision.test/v1',
  MANGEKYO_VISION_OCR_MODEL: 'env-ocr-model',
  MANGEKYO_VISION_OCR_API_KEY: 'env-ocr-key',
  MANGEKYO_VISION_OCR_PROTOCOL: 'anthropic',
};
const provider = (model = 'group/powerful') => ({
  id: 'vision-route', label: '视觉模型', baseUrl: 'https://settings-vision.test/v1', protocol: 'openai' as const,
  model, reasoningEffort: 'default', apiKey: 'settings-key', credentialRevision: 'cred-vision-1',
});
const grant = (target: ReturnType<typeof provider>) => ({
  version: 1 as const,
  routes: {
    [target.id]: {
      enabled: true, baseUrl: target.baseUrl, protocol: target.protocol,
      revision: 'grant-1', credentialRevision: target.credentialRevision,
    },
  },
});

let config: ReturnType<typeof openStudioTestConfig> | undefined;
afterEach(() => {
  config?.close();
  config = undefined;
});

async function optionsFor(host: string) {
  config = openStudioTestConfig('man329-vision-');
  const active = {
    ...provider('auto/vision-v4.1-flash'), baseUrl: `https://${host}:8443/v1`,
    capabilities: { source: 'manual', supportsVision: true, contextWindow: 8192, maxOutputTokens: 1024 },
  };
  config.writeSettings({
    version: 2, activeProviderId: active.id, mcpServers: [], allowSearch: false,
    providers: [active], routes: { vision: active.id },
  });
  config.writeAccess(grant(active));
  return intakeOptions();
}

it.each([
  '127.0.0.1', '127.0.0.2', 'localhost', '[::1]', '0.0.0.0', '10.0.1.2', '172.16.0.1', '172.31.255.254',
  '192.168.1.1', '169.254.1.1', '[fc00::1]', '[fdff::1]', '[fe80::1]', '[febf::1]', '[::ffff:7f00:1]', 'vision.local',
])('MAN-329 %s 隐藏内部地址和路由，仍显示识别模型', async host => {
  await expect(optionsFor(host)).resolves.toMatchObject({
    visionOcr: true, visionRecipient: '当前设置的图片识别模型（vision-v4.1-flash）',
  });
});

it.each(['vision.example.org', '172.15.0.1', '172.32.0.1', '[2606:4700::1]'])(
  'MAN-329 公网识别保留接收方 %s 和模型名', async host => {
    await expect(optionsFor(host)).resolves.toMatchObject({ visionOcr: true, visionRecipient: `${host} · vision-v4.1-flash` });
  },
);

it('MAN-174 resolves vision OCR from authorized settings, never from MANGEKYO_VISION_OCR_*', async () => {
  config = openStudioTestConfig('man174-vision-settings-', envVision);
  const active = provider();
  config.writeSettings({
    version: 2, activeProviderId: active.id, mcpServers: [], allowSearch: false,
    providers: [active], routes: { vision: active.id },
  });
  config.writeAccess(grant(active));

  await expect(resolveVisionIntakeTarget()).resolves.toMatchObject({
    route: 'vision',
    config: { baseUrl: active.baseUrl, model: active.model, apiKey: active.apiKey, protocol: active.protocol },
  });
});

it('MAN-174 ignores env vision credentials when the settings route lacks workspace consent', async () => {
  config = openStudioTestConfig('man174-vision-consent-', envVision);
  const active = provider();
  config.writeSettings({
    version: 2, activeProviderId: active.id, mcpServers: [], allowSearch: false,
    providers: [active], routes: { vision: active.id },
  });

  await expect(resolveVisionIntakeTarget()).resolves.toBeNull();
});

it('MAN-174 no longer turns MANGEKYO_VISION_OCR_* alone into a vision route', async () => {
  config = openStudioTestConfig('man174-vision-env-only-', { ...envVision, MANGEKYO_LLM_BASE_URL: '', MANGEKYO_LLM_API_KEY: '' });

  await expect(resolveVisionIntakeTarget()).resolves.toBeNull();
});
