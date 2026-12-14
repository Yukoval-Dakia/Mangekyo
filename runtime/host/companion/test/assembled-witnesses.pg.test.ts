import { afterEach, beforeEach, expect, vi } from 'vitest';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { acknowledgeStartedWork, relayPending } from '../../../../kernel/src/work/index.ts';
import { parseManifest } from '../../../../kernel/src/index.ts';
import { responseFrame, sseResponse } from '../../../../executors/teaching/test/chat.ts';
import { learningToolsMethod, stableId, studioLearner } from '../../core/identity.ts';
import * as context from '../../knowledge/learner-context.ts';
import { openStudio } from '../sessions.ts';
import { prepareSessionEvents } from '../stream.ts';
import { teach } from '../teach.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { openMemoryManagement } from '../memory-management.ts';
import { loadStudioTestModules, saveTurnDirective, studioTestCommands } from './modules.ts';

// Keep teaching in daytime without replacing network or database timers.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(2026, 5, 15, 12));
});
afterEach(() => {
  vi.useRealTimers();
});

const scenarios = [
  'late hold', 'C5 only', 'automatic recall', 'JIT', 'scoped preference', 'JIT late hold',
  'refusal', 'expired refusal', 'claim', 'revoked source', 'late revoke', 'forgotten', 'corrected', 'late expiry refusal',
  'JIT expired refusal', 'JIT revoked source', 'JIT forgotten', 'JIT corrected', 'JIT late revoke', 'JIT late expiry refusal',
] as const;
for (const scenario of scenarios) {
  studioPgTest(`MAN-203 companion request tracks rendered evidence once — ${scenario}`, async db => {
    const example = scenario.replace(/^JIT /, '');
    const deadline = Date.now() + 60_000;
    const clock = vi.spyOn(Date, 'now');
    const hold = scenario.endsWith('late hold');
    const jit = scenario.startsWith('JIT');
    const workspace = jit || scenario === 'automatic recall' || scenario === 'scoped preference';
    const config = openStudioTestConfig('c5-witness-');
    const text = '分数题优先用数轴表示七分之一';
    const id = stableId('preference', text);
    const route = {
      providerId: 'default', baseUrl: 'http://127.0.0.1:9/v1', model: 'm-context', protocol: 'openai', reasoningEffort: 'high',
      accountRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7',
    };
    const payloads: string[] = [];
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      payloads.push(String(init?.body));
      return sseResponse(responseFrame({ content: '试试在数轴上标出它。' }, route.model, 'stop') + 'data: [DONE]\n\n');
    });
    let witnessed = false;
    let paused = false;
    let revoke: (() => Promise<unknown>) | undefined;
    const create = context.createLearnerContextAssembler;
    const assembly = vi.spyOn(context, 'createLearnerContextAssembler').mockImplementation((tx, options) => ({
      ...create(tx, options),
      async assemble(input) {
        const result = await create(tx, options).assemble(input);
        witnessed ||= result.witnesses.some(w => w.id === id);
        if (!paused && hold) {
          paused = true;
          await db.tx({ learner: studioLearner }, writer => writer.withLearnerWrite(tick =>
            seedStudioFact(writer, tick, stableId('hold', id), memoryHoldType, { target: id, held: true }, ['storage']),
          ));
        }
        if (!paused && example === 'late revoke') {
          paused = true;
          await revoke!();
        }
        if (!paused && example === 'late expiry refusal') {
          expect(result.witnesses.some(w => w.id === stableId('claim', '不要布置限时冲刺'))).toBe(true);
          paused = true;
          clock.mockReturnValue(deadline);
        }
        return result;
      },
    }));
    try {
      config.writeSettings({ version: 2, activeProviderId: 'default', mcpServers: [], providers: [{
        ...route, id: 'default', label: '受控请求', apiKey: 'test-key', credentialRevision: route.accountRevision,
      }] });
      if (workspace) config.writeAccess({ version: 1, routes: {
        default: {
          enabled: true, baseUrl: route.baseUrl, protocol: route.protocol, revision: 'wrev-1', credentialRevision: route.accountRevision,
        },
      } });
      const [activity, companion] = await loadStudioTestModules('activity', 'companion');
      await prepareSessionEvents(db);
      const studio = await openStudio(db, activity, { enableJit: jit });
      const scope = scenario === 'scoped preference' ? { subject: '算术' } : {};
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, id, 'learner.preference', { text, tags: [], scope }, ['storage', 'teaching']),
      ));
      const refusal = scenario.endsWith('refusal');
      const claimText = refusal ? '不要布置限时冲刺' : '我习惯先画图再推导';
      const correction = '先看例题再独立推导';
      const target = stableId('claim', claimText);
      let origin: string | undefined;
      if (refusal || ['claim', 'revoked source', 'late revoke', 'forgotten', 'corrected'].includes(example)) {
        const { sendAs } = studioTestCommands(db, [activity, companion], 'claim-basis', 'teaching');
        const reopen = example === 'expired refusal' ? { kind: 'at' as const, at: '2021-01-01T00:00:00.000Z' }
          : example === 'late expiry refusal' ? { kind: 'at' as const, at: new Date(deadline).toISOString() }
          : refusal ? { kind: 'learner_request' as const } : undefined;
        origin = await saveTurnDirective(sendAs, target, claimText, reopen);
        revoke = () => sendAs('activity.setWorkspaceTeaching', 'revoke-turn', {
          id: origin, expectedRev: 1, enabled: false,
        }, 'learner', 'storage');
        if (example === 'revoked source') await revoke();
        const management = openMemoryManagement(db, activity, companion);
        if (scenario === 'refusal') await management.manage(target, { action: 'hold', requestId: 'hold-refusal-01' });
        if (example === 'forgotten' || example === 'corrected') {
          const action = example === 'forgotten' ? { action: 'forget' } : { action: 'correct', text: correction };
          await management.manage(target, { ...action, requestId: 'manage-belief-01', rev: 1, accessEpoch: '0' });
        }
      }
      const first = await studio.start('companion', 'c5-proof-only', '怎样比较两个分数？', undefined, undefined, route);
      const lane = workspace ? { deriver: learningToolsMethod } : 'pending';
      await relayPending(db, async (_, intent) => {
        const ref = await acknowledgeStartedWork(db, intent, lane);
        if (!ref) throw new Error('Missing teaching work');
        await teach(db, ref);
      }, lane);
      if (!workspace) expect(witnessed).toBe(true);
      if (hold || example === 'late revoke' || example === 'late expiry refusal') {
        expect(paused).toBe(true);
        expect(payloads).toEqual([]);
      } else {
        expect(payloads[0]).toContain(text);
        const { messages } = JSON.parse(payloads[0]!) as { messages: { content: string }[] };
        const content = messages.map(m => m.content).join('\n');
        if (scenario === 'refusal' || scenario === 'claim') expect(content).toContain(claimText);
        else expect(content).not.toContain(claimText);
        if (example === 'corrected') expect(content.split(correction).length - 1).toBe(1);
        if (workspace && !jit) expect(content).toContain('learningMemory（');
        if (jit) expect(content).toContain('"rules"');
        if (scenario === 'scoped preference') expect(content).toContain('[算术] ' + text);
        else expect(content.split(text).length - 1, 'preference occurrences').toBe(1);
        expect(content.split('怎样比较两个分数？').length - 1, 'question occurrences').toBe(1);
        const { rows } = await db.query<{ manifest: unknown }>(
          'SELECT manifest FROM derivations WHERE slot_key=$1', [first.currentTurnId],
        );
        const inputs = parseManifest(rows[0]!.manifest).inputs;
        expect(inputs).toContainEqual(expect.objectContaining({ kind: 'fact', id, rev: 1 }));
        if (scenario === 'claim' || example === 'corrected' || scenario === 'refusal') {
          for (const id of [target, origin]) expect(inputs).toContainEqual(expect.objectContaining({ kind: 'fact', id, rev: 1 }));
        }
      }
    } finally {
      assembly.mockRestore();
      clock.mockRestore();
      fetch.mockRestore();
      config.close();
    }
  });
}
