import { expect, it } from 'vitest';
import { defaultStored, flatten, publicSettings } from './provider-settings.ts';

it('仅本机无密钥模型标为零费，默认和批改模型分别判断', () => {
  const settings = defaultStored('https://remote.example/v1');
  const local = defaultStored('http://127.0.0.1:3425/v1').providers[0]!;
  const result = publicSettings(flatten({
    ...settings, routes: { assessment: 'local' },
    providers: [...settings.providers, { ...local, id: 'local' }, { ...local, id: 'paid', apiKey: 'secret' }],
  }));
  expect(result.localZeroCost).toBe(false);
  expect(result.providers.map(profile => profile.localZeroCost)).toEqual([false, true, false]);
  expect(JSON.stringify(result)).not.toContain('secret');
});
