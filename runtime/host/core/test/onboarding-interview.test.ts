import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import { createStudioRouteKit } from '../endpoint-kit.ts';
import { onboardingInterviewRoutePack, openOnboarding } from '../onboarding.ts';
import type { ProviderSettings } from '../settings.ts';

function fakeDb(opts: { existingGoal?: string; carePaused?: boolean } = {}) {
  const goalId = '01ARZ3NDEKTSV4RRFFQ69G5FAV';
  const tx = {
    query: vi.fn(async (sql: string, params?: unknown[]) => {
      if (opts.carePaused && /WHERE f\.learner_id=\$1 AND f\.id=\$2/i.test(sql) && Array.isArray(params)) {
        return {
          rows: [{
            id: params[1], type: 'companion.carePause', current_rev: 1, retracted_rev: null,
            rev: 1, kind: 'value', equivalent_rev: 1,
            data: { active: true, scope: 'all', expiresAt: '2099-01-01T00:00:00.000Z' },
            purpose: ['storage'], revision_purpose: ['storage'], access_epoch: '0',
          }],
        };
      }
      if (opts.existingGoal && /object_catalog|fact_revs/i.test(sql)) {
        if (/COUNT\(/i.test(sql)) return { rows: [{ subkind: 'discipline', count: 1 }] };
        if (/id = ANY/i.test(sql) || /f\.id = ANY/i.test(sql) || /f\.id=ANY/i.test(sql)) {
          return {
            rows: [{
              id: goalId, type: 'plan.goal', current_rev: 1, rev: 1,
              data: { text: opts.existingGoal }, purpose: ['storage'], sticky: false,
            }],
          };
        }
        return { rows: [{ id: goalId, type: 'plan.goal', current_rev: 1, changed_tick: '1' }] };
      }
      return { rows: [] };
    }),
    learner: 'learner-1',
    withLearnerWrite: vi.fn(),
  };
  return {
    snapshot: vi.fn(async (_opts: unknown, fn: (t: typeof tx) => Promise<unknown>) => fn(tx)),
    tx: vi.fn(),
    query: vi.fn(),
    _tx: tx,
  };
}

function provider(overrides: Partial<ProviderSettings> = {}): ProviderSettings {
  const profile = {
    id: 'p1',
    label: '测试模型',
    baseUrl: 'https://llm.example.test/v1',
    model: 'test-model',
    protocol: 'openai' as const,
    reasoningEffort: 'medium',
    apiKey: 'sk-test-1234',
    credentialRevision: 'rev-1',
  };
  return {
    baseUrl: profile.baseUrl,
    model: profile.model,
    protocol: profile.protocol,
    reasoningEffort: profile.reasoningEffort,
    apiKey: profile.apiKey,
    activeProviderId: profile.id,
    providers: [profile],
    mcpServers: [],
    exaApiKey: 'exa-secret',
    allowSearch: true,
    ...overrides,
  };
}

let tempDir = '';
let accessPath = '';
let prevAccessEnv: string | undefined;

function writeAccess(routes: Record<string, unknown>) {
  writeFileSync(accessPath, JSON.stringify({ version: 1, routes }));
}

describe('openOnboarding.interview', () => {
  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'mangekyo-ob-iv-'));
    accessPath = join(tempDir, 'access.json');
    prevAccessEnv = process.env.MANGEKYO_WORKSPACE_ACCESS_FILE;
    process.env.MANGEKYO_WORKSPACE_ACCESS_FILE = accessPath;
    writeAccess({});
  });

  afterEach(() => {
    if (prevAccessEnv === undefined) delete process.env.MANGEKYO_WORKSPACE_ACCESS_FILE;
    else process.env.MANGEKYO_WORKSPACE_ACCESS_FILE = prevAccessEnv;
    rmSync(tempDir, { recursive: true, force: true });
  });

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

  it('blocks revoked or unauthorized providers with 403 and isolates existingGoal during carePause', async () => {
    const transport = vi.fn<CompletionTransport>(async () => ({
      content: JSON.stringify({ reply: '收到', ready: false, suggestions: [] }),
      finishReason: 'stop',
      model: 'test-model',
    }));

    // 1. Explicitly revoked provider (enabled: false) rejected on cold start with zero DB/model calls.
    writeAccess({
      p1: {
        enabled: false, baseUrl: 'https://llm.example.test/v1', protocol: 'openai',
        credentialRevision: 'rev-1', revision: 'g1',
      },
    });
    const coldDb = fakeDb();
    const revokedOb = openOnboarding(coldDb as never, {} as never, {
      loadProvider: async () => provider(),
      transport,
    });
    await expect(revokedOb.interview({ messages: [{ role: 'user', content: '想学物理' }] }))
      .rejects.toMatchObject({ status: 403, responseCode: 'provider_not_authorized' });
    expect(coldDb.snapshot).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();

    // 2. Unauthorized provider (empty routes) rejected when existing learner records exist.
    writeAccess({});
    const existingDb = fakeDb({ existingGoal: '私密历史目标-不可外发' });
    const unauthOb = openOnboarding(existingDb as never, {} as never, {
      loadProvider: async () => provider(),
      transport,
    });
    await expect(unauthOb.interview({ messages: [{ role: 'user', content: '更新计划' }] }))
      .rejects.toMatchObject({ status: 403, responseCode: 'provider_not_authorized' });
    expect(transport).not.toHaveBeenCalled();

    // 3. Authorized provider under active carePause must NOT read or forward existingGoal.
    writeAccess({
      p1: {
        enabled: true, baseUrl: 'https://llm.example.test/v1', protocol: 'openai',
        credentialRevision: 'rev-1', revision: 'g2',
      },
    });
    const pausedDb = fakeDb({ existingGoal: '私密历史目标-暂停期间禁止外发', carePaused: true });
    const pausedOb = openOnboarding(pausedDb as never, {} as never, {
      loadProvider: async () => provider(),
      transport,
    });
    await pausedOb.interview({ messages: [{ role: 'user', content: '慢慢来' }] });
    expect(pausedDb._tx.query).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[1]).not.toContain('私密历史目标');

    // 4. Stale grant (credentialRevision mismatch) is rejected with 403 before DB or model access.
    writeAccess({
      p1: {
        enabled: true, baseUrl: 'https://llm.example.test/v1', protocol: 'openai',
        credentialRevision: 'rev-old', revision: 'g3',
      },
    });
    const staleDb = fakeDb();
    const staleOb = openOnboarding(staleDb as never, {} as never, {
      loadProvider: async () => provider(),
      transport,
    });
    await expect(staleOb.interview({ messages: [{ role: 'user', content: '学物理' }] }))
      .rejects.toMatchObject({ status: 403, responseCode: 'provider_not_authorized' });
    expect(staleDb.snapshot).not.toHaveBeenCalled();

    // 5. Authorized provider without carePause forwards existingGoal normally.
    writeAccess({
      p1: {
        enabled: true, baseUrl: 'https://llm.example.test/v1', protocol: 'openai',
        credentialRevision: 'rev-1', revision: 'g2',
      },
    });
    const normalDb = fakeDb({ existingGoal: '高二物理冲刺目标' });
    const normalOb = openOnboarding(normalDb as never, {} as never, {
      loadProvider: async () => provider(),
      transport,
    });
    await normalOb.interview({ messages: [{ role: 'user', content: '加一门数学' }] });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1]?.[1]).toContain('高二物理冲刺目标');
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
