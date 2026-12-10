import { afterEach, expect, it } from 'vitest';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { resolveVisionIntakeTarget } from '../intake-vision.ts';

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
