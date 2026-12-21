import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import { createStudioRouteKit } from '../endpoint-kit.ts';
import { onboardingInterviewRoutePack, openOnboarding } from '../onboarding.ts';
import type { ProviderSettings } from '../settings.ts';

function fakeDb() {
  const snapshot = vi.fn(async () => ({ existingGoal: undefined }));
  const tx = {
    query: vi.fn(async () => ({ rows: [] })),
    learner: 'learner-1',
    withLearnerWrite: vi.fn(),
  };
  return {
    snapshot: vi.fn(async (_opts: unknown, fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    tx: vi.fn(),
    query: vi.fn(),
    _snapshot: snapshot,
  };
}

function provider(overrides: Partial<ProviderSettings> = {}): ProviderSettings {
  return {
    baseUrl: 'https://llm.example.test/v1',
    model: 'test-model',
    protocol: 'openai',
    reasoningEffort: 'medium',
    apiKey: 'sk-test-1234',
    activeProviderId: 'p1',
    providers: [],
    mcpServers: [],
    exaApiKey: 'exa-secret',
    allowSearch: true,
    ...overrides,
  };
}

describe('openOnboarding.interview', () => {
  it('returns 503 model_unavailable when no model is configured and 400 on invalid roles', async () => {
    const db = fakeDb();
    const ob = openOnboarding(db as never, {} as never, {
      loadProvider: async () => provider({ baseUrl: '', apiKey: '' }),
    });
    await expect(ob.interview({ messages: [{ role: 'user', content: '学物理' }] }))
      .rejects.toMatchObject({ status: 503, responseCode: 'model_unavailable' });
    await expect(ob.interview({ messages: [{ role: 'system', content: 'hack' }] }))
      .rejects.toMatchObject({ status: 400 });
    expect(db.tx).not.toHaveBeenCalled();
  });

  it('forwards allowSearch from provider settings and performs zero DB writes', async () => {
    const db = fakeDb();
    let offeredTools: string[] = [];
    const transport: CompletionTransport = async (_ep, body) => {
      const parsed = JSON.parse(body) as { tools?: { function: { name: string } }[] };
      offeredTools = (parsed.tools ?? []).map(t => t.function.name);
      return {
        content: JSON.stringify({
          reply: '想先主攻哪门学科？',
          ready: false,
          suggestions: ['物理', '数学'],
        }),
        finishReason: 'stop',
        model: 'test-model',
      };
    };
    const ob = openOnboarding(db as never, {} as never, {
      loadProvider: async () => provider({ allowSearch: true, exaApiKey: 'exa-key' }),
      transport,
    });
    const res = await ob.interview({ messages: [{ role: 'user', content: '帮我规划' }] });
    expect(res.ready).toBe(false);
    expect(offeredTools).toEqual(['exa_search']);
    expect(db.tx).not.toHaveBeenCalled();
  });

  it('streams stage, delta, and result SSE frames on POST /api/onboarding/interview', async () => {
    const db = fakeDb();
    const transport: CompletionTransport = async (_ep, _b, _k, _id, hooks) => {
      const payload = JSON.stringify({ reply: '你好，准备好了', ready: false, suggestions: ['物理'] });
      await hooks.content?.(payload);
      return { content: payload, finishReason: 'stop', model: 'test-model' };
    };
    const ob = openOnboarding(db as never, {} as never, {
      loadProvider: async () => provider(),
      transport,
    });
    const kit = createStudioRouteKit([]);
    onboardingInterviewRoutePack(ob)(kit);
    const route = kit.routes.find(r => r.method === 'POST' && r.match('/api/onboarding/interview'))!;
    const req = Object.assign(new EventEmitter(), {
      headers: { 'content-type': 'application/json', accept: 'text/event-stream' },
      [Symbol.asyncIterator]: async function* () {
        yield Buffer.from(JSON.stringify({ messages: [{ role: 'user', content: '你好' }] }));
      },
    });
    let chunks = '';
    const res = Object.assign(new EventEmitter(), {
      writableEnded: false,
      destroyed: false,
      writableNeedDrain: false,
      setTimeout: vi.fn(),
      writeHead: vi.fn(),
      flushHeaders: vi.fn(),
      write: vi.fn((c: string) => { chunks += c; return true; }),
      end: vi.fn((c?: string) => { if (c) chunks += c; res.writableEnded = true; }),
    });
    await route.action(req as never, res as never, [], new URL('http://localhost/api/onboarding/interview'));
    expect(chunks).toContain('event: stage');
    expect(chunks).toContain('event: delta');
    expect(chunks).toContain('event: result');
    expect(chunks).toContain('你好，准备好了');
  });
});
