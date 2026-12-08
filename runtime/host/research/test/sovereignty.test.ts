import { createServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { describe, expect, it, onTestFinished } from 'vitest';
import {
  commandId, factId, listLiveFactRows, readLearnerClock, type Revision,
} from '../../../../kernel/src/host-api.ts';
import { eraseOriginal } from '../../../../kernel/src/lifecycle.ts';
import { factWriter } from '../../../../kernel/test/fact-writer.ts';
import { testDatabaseUrl, withLearnerDatabase } from '../../../../kernel/test/learner-database.ts';
import { memoryAssertionType } from '../../../../modules/companion/memory-assertion.ts';
import { playbookType } from '../../../../modules/learner/playbook.ts';
import { learnerPreferenceType } from '../../../../modules/learner/preference-values.ts';
import { loadStudioTestModules } from '../../companion/test/modules.ts';
import { createHostCoreHttp } from '../../companion/http.ts';
import { stableId, studioLearner } from '../../core/identity.ts';
import { openStandingMandates } from '../faculty-orchestrator.ts';
import { openRetentionComparison } from '../retention.ts';
import { sovereigntyRoutePack } from '../routes.ts';
import { openSovereigntyService } from '../sovereignty.ts';

const fid = (tag: string) => factId(stableId('sovereignty-test', tag));
const hooks = { async onFactsChanged() {}, async onSlotChanged() {} };

describe('Sovereignty Service (Season Molt, Dual-Layer Mind Capsule, Dual-Model Test-Drive, Cognition Shadow)', () => {
  it('runs Season Molt -> Dual-Layer Capsule export -> Replay & D06 watermark verification end-to-end', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const [learner, companion] = await loadStudioTestModules('learner', 'companion');
      const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
      const stalePrefId = fid('stale-grade7-pref');
      const stickyPrefId = fid('sticky-pref');
      const staleAssumpId = fid('stale-assumption');
      const verifiedPbId = fid('verified-playbook');
      const ephFactId = fid('ephemeral-turn');
      const rawEvidenceId = fid('raw-attempt');

      await write([
        {
          kind: 'create', id: rawEvidenceId, factType: 'activity.workbookAttempt',
          purpose: ['storage', 'teaching', 'background-research'], data: { submittedAt: '2026-08-01T00:00:00.000Z' },
        },
        {
          kind: 'create', id: stalePrefId, factType: learnerPreferenceType, purpose: ['storage', 'teaching'],
          data: { text: '高一基础阶段先做例题再刷变式', tags: ['高一'], scope: { context: '高一数学' } },
        },
        {
          kind: 'create', id: stickyPrefId, factType: learnerPreferenceType, purpose: ['storage', 'teaching'], sticky: true,
          data: { text: '高一立下的永久习惯：永远先给提示不直接给答案', tags: ['高一'], scope: { context: '高一' } },
        },
        {
          kind: 'create', id: staleAssumpId, factType: memoryAssertionType, purpose: ['storage', 'teaching'],
          data: { text: '高一立体几何辅助线薄弱', scope: '高一数学', recordedAt: '2026-01-01T00:00:00.000Z' },
        },
        {
          kind: 'create', id: verifiedPbId, factType: playbookType, purpose: ['storage', 'teaching', 'background-research'],
          data: {
            version: 1, strategyId: 'force-diagram-first', category: 'craft', polarity: 'effective', status: 'verified',
            scope: { subject: '物理', triggerConcepts: ['受力分析'] }, preconditions: ['多体连接'],
            trigger_when: ['题干含滑轮或斜面'], action_how: ['先隔离物体画受力图再列牛顿第二定律'],
            strategy_steps: ['先隔离物体画受力图再列牛顿第二定律'], counterexamples: [], exit_conditions: ['独立解出'],
            evidence_refs: [{ id: rawEvidenceId, rev: 1, accessEpoch: '0' }],
            dedup_meta: { origin: 'system_distilled', mergeCount: 0, conflictsWith: [] },
            governance: { learnerPin: true },
            reflection: { rationale: '多次迁移有效', metric: 'transfer_lift', evidence_refs: [{ id: rawEvidenceId, rev: 1, accessEpoch: '0' }] },
            lift: {
              verdict: 'verified', muHat: 0.22, probPositive: 0.94, nEff: 8, distinctDays: 5,
              lastEvidenceAt: '2026-08-20T00:00:00.000Z', computedAt: '2026-08-21T00:00:00.000Z',
            },
          },
        },
        {
          kind: 'create', id: ephFactId, factType: 'activity.studyTurn', purpose: ['storage', 'ephemeral_24h'],
          data: { text: '24小时临时隐私照片', purposePreset: 'ephemeral_24h' },
        },
      ], 1);

      const svc = openSovereigntyService({ db, learner, companion, hooks });

      // 1. Dry-run preview mutates ZERO facts
      const clockBeforeDryRun = await db.snapshot({ learner: studioLearner }, tx => readLearnerClock(tx));
      const preview = await svc.runSeasonMolt({
        requestId: 'molt-preview-1', seasonLabel: '2026-秋', retiredGradePrefix: '高一', dryRun: true,
      });
      expect(preview.dryRun).toBe(true);
      expect(preview.retiredIds).toContain(stalePrefId);
      expect(preview.retiredIds).toContain(staleAssumpId);
      expect(preview.retiredIds).not.toContain(stickyPrefId);
      expect(preview.retiredIds).not.toContain(verifiedPbId);
      expect(preview.preservedPlaybookCount).toBe(1);
      expect(preview.undoCommandIds).toEqual([]);
      expect(await db.snapshot({ learner: studioLearner }, tx => readLearnerClock(tx))).toBe(clockBeforeDryRun);

      // 2. Real Season Molt retires targeted non-sticky assumptions via kernel commands
      const executed = await svc.runSeasonMolt({
        requestId: 'molt-exec-1', seasonLabel: '2026-秋', retiredGradePrefix: '高一', dryRun: false,
      });
      expect(executed.dryRun).toBe(false);
      expect(executed.retiredCount).toBe(2);
      expect(executed.undoCommandIds).toHaveLength(2);
      expect(executed.preservedPlaybookCount).toBe(1);

      const remaining = await db.snapshot({ learner: studioLearner }, tx =>
        listLiveFactRows(tx, { types: [learnerPreferenceType, memoryAssertionType, playbookType] }),
      );
      const remainingIds = remaining.map(r => r.id);
      expect(remainingIds).not.toContain(stalePrefId);
      expect(remainingIds).not.toContain(staleAssumpId);
      expect(remainingIds).toContain(stickyPrefId);
      expect(remainingIds).toContain(verifiedPbId);

      // 3. Export Dual-Layer Mind Capsule
      const capsule = await svc.exportMindCapsule({ seasonLabel: '2026-秋' });
      expect(capsule.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(capsule.markdown).toContain('先隔离物体画受力图再列牛顿第二定律');
      expect(capsule.markdown).toContain('永远先给提示不直接给答案');
      expect(capsule.markdown).not.toContain('24小时临时隐私照片');
      expect(capsule.svg.startsWith('<svg ')).toBe(true);
      expect(capsule.svg).not.toMatch(/<script\b/i);
      expect(capsule.replayStream.events.some(e => e.factId === ephFactId)).toBe(false);
      expect(capsule.replayStream.events.some(e => e.factId === verifiedPbId)).toBe(true);

      // 4. Verify untampered capsule passes
      const verified = await svc.verifyCapsuleReplay({ capsule });
      expect(verified.ok).toBe(true);
      expect(verified.digestValid).toBe(true);
      expect(verified.watermarkSafe).toBe(true);
      expect(verified.preservedPlaybookCount).toBe(1);

      // 5. Tamper rejection
      const tampered = {
        ...capsule,
        replayStream: {
          ...capsule.replayStream,
          events: capsule.replayStream.events.map((e, i) => (i === 0 ? { ...e, value: { tampered: true } } : e)),
        },
      };
      const tamperResult = await svc.verifyCapsuleReplay({ capsule: tampered });
      expect(tamperResult.ok).toBe(false);
      expect(tamperResult.digestValid).toBe(false);

      // 6. D06 permanent erasure bumps deletionWatermark & blocks stale capsule resurrection!
      await eraseOriginal(
        db,
        { learner: studioLearner },
        { actor: 'learner', confirmed: true, requestId: commandId(stableId('erase-req', '1')), root: stickyPrefId, expectedRev: 1 as Revision },
        async () => ({ ids: [stickyPrefId], commandTypes: [] }),
        async () => {},
      );
      const staleCheck = await svc.verifyCapsuleReplay({ capsule });
      expect(staleCheck.ok).toBe(false);
      expect(staleCheck.watermarkSafe).toBe(false);
      expect(staleCheck.errors.some(e => e.includes('水位') || e.includes('永久删除'))).toBe(true);
    }, { postgres: Boolean(testDatabaseUrl) });
  });

  it('runs zero-write Dual-Model Test-Drive against real mock HTTP LLM server and Cognition Shadow Replay + HTTP routes', async () => {
    const receivedModels: string[] = [];
    const llmServer = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', c => chunks.push(c as Buffer));
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { model?: string; messages?: { content?: string }[] };
        const model = body.model ?? 'unknown';
        receivedModels.push(model);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          id: `chatcmpl-${model}`,
          model,
          choices: [{ index: 0, message: { role: 'assistant', content: `[${model}] 建议继续保持画图审题习惯。` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 40, completion_tokens: 18, total_tokens: 58 },
        }));
      });
    });
    await new Promise<void>(resolve => llmServer.listen(0, '127.0.0.1', resolve));
    onTestFinished(() => new Promise<void>(resolve => llmServer.close(() => resolve())));
    const llmPort = (llmServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${llmPort}/v1`;

    await withLearnerDatabase(studioLearner, async db => {
      const [learner, companion] = await loadStudioTestModules('learner', 'companion');
      const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
      await write([{
        kind: 'create', id: fid('teaching-pref'), factType: learnerPreferenceType, purpose: ['storage', 'teaching'],
        data: { text: '喜欢先用类比讲概念', tags: [], scope: {} },
      }], 2);

      const retentionComparison = openRetentionComparison(db);
      const mockSettings = {
        activeProviderId: 'prov-a', baseUrl, apiKey: '', protocol: 'openai' as const, model: 'model-alpha',
        reasoningEffort: 'low', exaApiKey: '', allowSearch: false, mcpServers: [],
        providers: [
          { id: 'prov-a', label: '模型甲', baseUrl, apiKey: '', protocol: 'openai' as const, model: 'model-alpha', reasoningEffort: 'low' },
          { id: 'prov-b', label: '模型乙', baseUrl, apiKey: '', protocol: 'openai' as const, model: 'model-beta', reasoningEffort: 'low' },
        ],
      };

      const svc = openSovereigntyService({
        db,
        loadSettings: async () => mockSettings,
        retentionComparison,
        learner,
        companion,
        hooks,
      });

      const clockBefore = await db.snapshot({ learner: studioLearner }, tx => readLearnerClock(tx));
      const factsBefore = await db.snapshot({ learner: studioLearner }, tx => listLiveFactRows(tx, { limit: 100 }));

      // Test-drive both models side by side over real HTTP
      const drive = await svc.runDualModelTestDrive({
        prompt: '今天物理复习怎么安排？', providerAId: 'prov-a', providerBId: 'prov-b',
      });
      expect(drive.contextDigest).toMatch(/^[0-9a-f]{64}$/);
      expect(drive.runs).toHaveLength(2);
      expect(drive.runs.every(r => r.ok)).toBe(true);
      expect(drive.runs[0]!.reply).toContain('model-alpha');
      expect(drive.runs[1]!.reply).toContain('model-beta');
      expect(receivedModels.sort()).toEqual(['model-alpha', 'model-beta']);

      // STRICT zero-write assertion!
      const clockAfter = await db.snapshot({ learner: studioLearner }, tx => readLearnerClock(tx));
      const factsAfter = await db.snapshot({ learner: studioLearner }, tx => listLiveFactRows(tx, { limit: 100 }));
      expect(clockAfter).toBe(clockBefore);
      expect(factsAfter.length).toBe(factsBefore.length);

      // Cognition Shadow Replay switching shipped -> builtin without touching live mastery slots
      const shadow = await svc.runCognitionShadowReplay({ priorBundle: 'builtin', method: 'cognition@6.1' });
      expect(shadow.activePriorBundle).toBe('builtin');
      expect(shadow.targetMethod).toBe('cognition@6.1');
      expect(shadow.baselineMethod).toBe('cognition@6');
      expect(shadow.liveMasteryUntouched).toBe(true);
      expect(shadow.comparison?.verdict).toBe('insufficient_sample');
      expect(await db.snapshot({ learner: studioLearner }, tx => readLearnerClock(tx))).toBe(clockBefore);

      // Also verify ALL 5 HTTP routes via sovereigntyRoutePack over real loopback HTTP
      const apiPort = await new Promise<number>((resolve, reject) => {
        const probe = createNetServer();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
          const port = (probe.address() as { port: number }).port;
          probe.close(() => resolve(port));
        });
      });
      const apiServer = createHostCoreHttp({ port: apiPort, routePacks: [sovereigntyRoutePack(svc)] });
      await new Promise<void>(resolve => apiServer.listen(apiPort, '127.0.0.1', resolve));
      onTestFinished(() => new Promise<void>(resolve => apiServer.close(() => resolve())));
      const origin = `http://127.0.0.1:${apiPort}`;
      const postJson = (path: string, body: unknown) =>
        fetch(`${origin}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

      const moltRes = await postJson('/api/sovereignty/season-molt', { requestId: 'http-molt', seasonLabel: '2026-http', dryRun: true });
      expect(moltRes.status).toBe(200);
      expect((await moltRes.json()) as { dryRun: boolean }).toMatchObject({ dryRun: true, seasonLabel: '2026-http' });

      const capRes = await fetch(`${origin}/api/sovereignty/capsule?seasonLabel=2026-http`);
      expect(capRes.status).toBe(200);
      const capJson = (await capRes.json()) as { seasonLabel: string; sha256: string };
      expect(capJson.seasonLabel).toBe('2026-http');

      const verRes = await postJson('/api/sovereignty/capsule/verify-replay', { capsule: capJson });
      expect(verRes.status).toBe(200);
      expect((await verRes.json()) as { ok: boolean }).toMatchObject({ ok: true, digestValid: true, watermarkSafe: true });

      const driveRes = await postJson('/api/sovereignty/model-test-drive', {
        prompt: '给两条学习建议', providerAId: 'prov-a', providerBId: 'prov-b',
      });
      expect(driveRes.status).toBe(200);
      expect(((await driveRes.json()) as { runs: unknown[] }).runs).toHaveLength(2);

      const shadowRes = await postJson('/api/sovereignty/cognition-shadow', { priorBundle: 'shipped', method: 'cognition@6.1' });
      expect(shadowRes.status).toBe(200);
      expect((await shadowRes.json()) as { activePriorBundle: string }).toMatchObject({
        activePriorBundle: 'shipped', liveMasteryUntouched: true,
      });
    }, { postgres: Boolean(testDatabaseUrl) });
  });

  it('MAN-73 surfaces active companion.claim directives inside openStandingMandates.read() while filtering forgotten/superseded ones', async () => {
    await withLearnerDatabase(studioLearner, async db => {
      const [companion] = await loadStudioTestModules('companion');
      const write = factWriter(db, { learner: studioLearner, purpose: 'storage' });
      const activeClaim = fid('rest-sat-active');
      const oldClaim = fid('rest-old');
      const forgotClaim = fid('rest-forgot');
      await write([
        {
          kind: 'create', id: oldClaim, factType: 'companion.claim', purpose: ['storage', 'teaching'],
          data: { version: 1, action: 'remember', category: 'preference', authority: 'directive', text: '旧规则：周日休息' },
        },
        {
          kind: 'create', id: activeClaim, factType: 'companion.claim', purpose: ['storage', 'teaching'],
          data: {
            version: 1, action: 'correct', category: 'refusal', authority: 'directive',
            text: '每周六彻底休息，不要排任何学习任务', supersedes: { id: oldClaim, rev: 1 },
          },
        },
        {
          kind: 'create', id: forgotClaim, factType: 'companion.claim', purpose: ['storage', 'teaching'],
          data: { version: 1, action: 'forget', category: 'preference', authority: 'directive', text: '已遗忘规则' },
        },
      ], 1);
      const rows = await openStandingMandates(db, companion).read();
      expect(rows.some(r => r.source === 'companion_directive' && r.directive.text === '每周六彻底休息，不要排任何学习任务')).toBe(true);
      expect(rows.some(r => r.directive.text === '旧规则：周日休息')).toBe(false);
      expect(rows.some(r => r.directive.text === '已遗忘规则')).toBe(false);
    }, { postgres: Boolean(testDatabaseUrl) });
  });
});
