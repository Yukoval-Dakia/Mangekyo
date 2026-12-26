import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CompletionTransport } from '@mangekyo/executor-llm-transport';
import { openStudioTestConfig } from '../../companion/test/fixtures/studio-config.ts';
import { auth, jsonType, withHttp } from './security-http-fixture.ts';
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
  const p = {
    id: 'p1', label: '测试模型', baseUrl: 'https://llm.example.test/v1', model: 'test-model',
    protocol: 'openai' as const, reasoningEffort: 'medium', apiKey: 'sk-test-1234', credentialRevision: 'rev-1',
  };
  return {
    ...p, activeProviderId: p.id, providers: [p], mcpServers: [], exaApiKey: 'exa-secret', allowSearch: true,
    ...overrides,
  };
}

const interviewHost = (
  db: ReturnType<typeof fakeDb>, transport?: CompletionTransport, overrides: Partial<ProviderSettings> = {},
) => openOnboarding(db as never, {} as never, {
  loadProvider: async () => provider(overrides), ...(transport && { transport }),
});
const message = (content: string, role = 'user') => ({ messages: [{ role, content }] });
const response = (reply: string, suggestions: string[] = []) => ({
  content: JSON.stringify({ reply, ready: false, suggestions }), finishReason: 'stop' as const, model: 'test-model',
});

let config: ReturnType<typeof openStudioTestConfig>;
const grant = (enabled: boolean, credentialRevision = 'rev-1', revision = 'g1') => ({
  p1: { enabled, baseUrl: 'https://llm.example.test/v1', protocol: 'openai', credentialRevision, revision },
});
const writeAccess = (routes: Record<string, unknown>) =>
  config.writeAccess({ version: 1, routes });

describe('openOnboarding.interview', () => {
  beforeEach(() => {
    config = openStudioTestConfig('mangekyo-ob-iv-');
    writeAccess({});
    return config.close;
  });

  it('returns 503 model_unavailable when no model is configured and 400 on invalid roles', async () => {
    const db = fakeDb();
    const ob = interviewHost(db, undefined, { baseUrl: '', apiKey: '' });
    await expect(ob.interview(message('学物理')))
      .rejects.toMatchObject({ status: 503, responseCode: 'model_unavailable' });
    await expect(ob.interview(message('hack', 'system'))).rejects.toMatchObject({ status: 400 });
    expect(db.tx).not.toHaveBeenCalled();
  });

  it('blocks revoked or unauthorized providers with 403 and isolates existingGoal during carePause', async () => {
    const transport = vi.fn<CompletionTransport>(async () => response('收到'));
    const run = (db: ReturnType<typeof fakeDb>, text: string) =>
      interviewHost(db, transport).interview(message(text));
    const denied = async (routes: Record<string, unknown>, text: string, db = fakeDb()) => {
      writeAccess(routes);
      const calls = transport.mock.calls.length;
      await expect(run(db, text)).rejects.toMatchObject({ status: 403, responseCode: 'provider_not_authorized' });
      expect(transport).toHaveBeenCalledTimes(calls);
      return db;
    };

    const cold = await denied(grant(false), '想学物理');
    expect(cold.snapshot).not.toHaveBeenCalled();
    await denied({}, '更新计划', fakeDb({ existingGoal: '私密历史目标-不可外发' }));

    writeAccess(grant(true, 'rev-1', 'g2'));
    const pausedDb = fakeDb({ existingGoal: '私密历史目标-暂停期间禁止外发', carePaused: true });
    await run(pausedDb, '慢慢来');
    expect(pausedDb._tx.query).toHaveBeenCalledTimes(1);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[1]).not.toContain('私密历史目标');

    const stale = await denied(grant(true, 'rev-old', 'g3'), '学物理');
    expect(stale.snapshot).not.toHaveBeenCalled();

    writeAccess(grant(true, 'rev-1', 'g2'));
    await run(fakeDb({ existingGoal: '高二物理冲刺目标' }), '加一门数学');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1]?.[1]).toContain('高二物理冲刺目标');
  });

  it('forwards allowSearch from provider settings and performs zero DB writes', async () => {
    const db = fakeDb();
    let offeredTools: string[] = [];
    const transport: CompletionTransport = async (_ep, body) => {
      const parsed = JSON.parse(body) as { tools?: { function: { name: string } }[] };
      offeredTools = (parsed.tools ?? []).map(t => t.function.name);
      return response('想先主攻哪门学科？', ['物理', '数学']);
    };
    const ob = interviewHost(db, transport, { allowSearch: true, exaApiKey: 'exa-key' });
    const res = await ob.interview(message('帮我规划'));
    expect(res.ready).toBe(false);
    expect(offeredTools).toEqual(['exa_search']);
    expect(db.tx).not.toHaveBeenCalled();
  });

  it('streams stage, delta, and result SSE frames on POST /api/onboarding/interview', async () => {
    const ob = interviewHost(fakeDb(), async (_ep, _b, _k, _id, hooks) => {
      const result = response('你好，准备好了', ['物理']);
      await hooks.content?.(result.content);
      return result;
    });
    await withHttp(async send => {
      const headers = { ...auth, ...jsonType, accept: 'text/event-stream' };
      const res = await send('POST', '/api/onboarding/interview', headers, [JSON.stringify(message('你好'))]);
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/event-stream');
      for (const event of ['stage', 'delta', 'result']) expect(res.body).toContain('event: ' + event);
      expect(res.body).toContain('你好，准备好了');
    }, onboardingInterviewRoutePack(ob));
  });
});
