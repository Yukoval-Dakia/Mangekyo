import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { createHttpRouteKit, type CompiledHttpRoute } from '../../core/http-kit.ts';
import type { StudioRouteKit } from '../../core/context.ts';
import { studioLearner, studioModule } from '../../core/identity.ts';
import { openOrganizer } from '../organizer.ts';
import { createKnowledgeRoutePack, type KnowledgeRouteDeps } from '../routes.ts';

async function invokeRoute(routes: readonly CompiledHttpRoute[], method: string, path: string) {
  let status = 200;
  const headers: Record<string, string> = {};
  let rawBody = '';
  const url = new URL(path, 'http://local.test');
  const req = { method, url: path, headers: { 'content-type': 'application/json' } } as IncomingMessage;
  const res = {
    setHeader(k: string, v: string) { headers[k.toLowerCase()] = v; return this; },
    writeHead(code: number, h?: Record<string, string>) {
      status = code;
      if (h) for (const [k, v] of Object.entries(h)) headers[k.toLowerCase()] = v;
      return this;
    },
    end(chunk?: string | Buffer) { rawBody = chunk ? String(chunk) : ''; return this; },
  } as unknown as ServerResponse;
  for (const r of routes) {
    if (r.method !== method) continue;
    const params = r.match(url.pathname);
    if (!params) continue;
    await r.action(req, res, params, url);
    return { status, headers, rawBody, json: rawBody.startsWith('{') ? JSON.parse(rawBody) : null };
  }
  throw new Error(`Route not found: ${method} ${url.pathname}`);
}

describe('MAN-59: pocket cheatsheet reconcile & commute organizer bookmark HTTP routes', () => {
  it('persists POST /api/today/pocket-cheatsheet/reconcile marks and organizer bookmark notes with watermark receipt', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const [activity, plan] = await Promise.all([studioModule('activity'), studioModule('plan')]);
      const organizer = openOrganizer(db, activity, plan, undefined, undefined, undefined, () => '2026-12-08T08:00:00.000Z');
      await organizer.rule({
        requestId: 'exam-rule-1',
        expectedRev: null,
        data: { kind: 'exam', date: '2026-12-10', title: '物理期中', scope: ['电磁感应', '动量守恒'], weights: [] },
      });

      let currentBody: Record<string, unknown> = {};
      const routes: CompiledHttpRoute[] = [];
      const kit = createHttpRouteKit(routes, {
        readJson: async () => currentBody,
        parseWatermark: () => '0',
      });
      createKnowledgeRoutePack({
        iqdb: {} as KnowledgeRouteDeps['iqdb'],
        textbook: {} as KnowledgeRouteDeps['textbook'],
        relationReview: {} as KnowledgeRouteDeps['relationReview'],
        organizer,
      })(kit as StudioRouteKit);

      const today = await invokeRoute(routes, 'GET', '/api/today?timeZone=Asia/Shanghai');
      const legacyTaper = await invokeRoute(routes, 'GET', '/api/today/exam-taper?timeZone=Asia/Shanghai');
      expect(today.status).toBe(200);
      expect(legacyTaper.status).toBe(200);
      expect(legacyTaper.json).toEqual({ taper: today.json.examTaper, anxious: today.json.anxious });

      const sheetRes = await invokeRoute(routes, 'GET', '/api/today/pocket-cheatsheet?timeZone=Asia/Shanghai');
      expect(sheetRes.status).toBe(200);
      const sheetTitles = (sheetRes.json.panels as { items: { title: string; code: string }[] }[]).flatMap(p => p.items);
      expect(sheetTitles.some(i => i.title === '电磁感应' && /^PK-\d{2}$/.test(i.code))).toBe(true);

      const commuteRes = await invokeRoute(routes, 'GET', '/api/today/commute-audio?timeZone=Asia/Shanghai');
      expect(commuteRes.status).toBe(200);
      expect((commuteRes.json.segments as { spokenText: string }[]).some(s => s.spokenText.includes('电磁感应'))).toBe(true);

      currentBody = {
        requestId: 'reconcile-req-1',
        deletionWatermark: '0',
        marks: [
          { code: 'PK-01', topic: '电磁感应', mark: 'flagged' },
          { code: 'PK-02', topic: '动量守恒', mark: 'checked' },
        ],
      };
      const recRes = await invokeRoute(routes, 'POST', '/api/today/pocket-cheatsheet/reconcile');
      expect(recRes.status).toBe(200);
      expect(recRes.headers['x-deletion-watermark']).toBe('0');
      expect(recRes.json).toMatchObject({ stabilizedCount: 1, flaggedCount: 1 });
      expect(recRes.json.notesCreated).toHaveLength(1);
      expect(recRes.json.acknowledgment?.id).toBeTruthy();

      currentBody = {
        requestId: 'commute-bm-1',
        deletionWatermark: '0',
        title: '通勤书签 · 电磁感应',
        body: '记得先画磁感线方向再套右手螺旋。',
      };
      const bmRes = await invokeRoute(routes, 'POST', '/api/organizer/notes');
      expect(bmRes.status).toBe(200);
      expect(bmRes.headers['x-deletion-watermark']).toBe('0');

      const snap = await organizer.snapshot(false);
      expect(snap.notes.some(n => n.title === '口袋卡待复盘 · PK-01 电磁感应')).toBe(true);
      expect(snap.notes.some(n => n.title.startsWith('口袋卡已稳核销'))).toBe(true);
      expect(snap.notes.some(n => n.title === '通勤书签 · 电磁感应' && n.markdown.includes('磁感线方向'))).toBe(true);
    }, { postgres: false });
  });
});
