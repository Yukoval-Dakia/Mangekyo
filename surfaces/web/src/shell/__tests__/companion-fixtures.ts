import { vi } from 'vitest';
import { watermarked } from '../../__tests__/http';
import { AUTH_REQUIRED_EVENT, AUTH_RESTORED_EVENT, type Settings, type Turn } from '../../api.ts';
import { latestKey, notifyAccessChange } from '../../deletion-watermark.ts';

export function stubViewport(desktop: boolean) {
  vi.stubGlobal('matchMedia', (media: string) => ({
    matches: desktop && media.includes('min-width'), media, onchange: null, dispatchEvent: vi.fn(),
    addEventListener: vi.fn(), removeEventListener: vi.fn(), addListener: vi.fn(), removeListener: vi.fn(),
  }));
}

export async function turnOnlyReceipt(id: string, init?: RequestInit) {
  const form = init?.body as FormData;
  const fullText = await (form.get('file') as File).text();
  const body = { id, title: '仅本轮提问', rev: 1, fullText, purposePreset: form.get('purposePreset') };
  return watermarked(body, 201);
}

export function advanceWatermark(value: string) {
  localStorage.setItem(latestKey, value);
  window.dispatchEvent(new Event(latestKey));
}

export const invalidations = {
  authRequired: () => window.dispatchEvent(new Event(AUTH_REQUIRED_EVENT)),
  authRestored: () => window.dispatchEvent(new Event(AUTH_RESTORED_EVENT)),
  deletion: () => advanceWatermark('2'),
  access: notifyAccessChange,
};

const provider = {
  protocol: 'openai' as const, model: 'gpt-4o', reasoningEffort: 'low' as const, baseUrl: 'http://127.0.0.1/v1',
  hasKey: true, accountRevision: '00000000-0000-4000-8000-000000000001',
};

export const settings: Settings = {
  ...provider, activeProviderId: 'p1', allowSearch: false, hasExaKey: false, mcpServers: [],
  providers: [{ ...provider, id: 'p1', label: '测试' }],
};
const local = { ...provider, baseUrl: 'http://127.0.0.1:11434/v1', model: 'm' };
export const localSettings: Settings = {
  ...settings, ...local, providers: [{ ...local, id: 'p1', label: '本机模型' }],
};

export const lensProps = () => ({
  settings, chats: { data: [], error: false, reload: vi.fn() },
  onOpenCompanion: vi.fn(), onOpenSettings: vi.fn(),
});

export const turn: Turn = {
  turnId: 't1', action: 'companion_reply', message: '先看单位。', answer: '不会做', hintRung: 1,
  model: 'm', reads: [], evidenceIds: [], rationale: '',
};
