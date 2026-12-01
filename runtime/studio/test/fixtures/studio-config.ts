import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function openStudioTestConfig(prefix: string, environment: Record<string, string> = {}) {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  const settings = join(directory, 'provider.json');
  const access = join(directory, 'access.json');
  const overrides = { MANGEKYO_SETTINGS_FILE: settings, MANGEKYO_WORKSPACE_ACCESS_FILE: access, ...environment };
  const prior = Object.keys(overrides).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, overrides);
  return {
    writeSettings: (data: unknown) => writeFileSync(settings, JSON.stringify(data)),
    writeAccess: (data: unknown) => writeFileSync(access, JSON.stringify(data)),
    close() {
      for (const [name, value] of prior) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(directory, { recursive: true, force: true });
    },
  };
}
