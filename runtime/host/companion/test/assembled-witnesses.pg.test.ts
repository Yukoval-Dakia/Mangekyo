import { afterEach, beforeEach, expect, vi } from 'vitest';
import { memoryHoldType } from '@mangekyo/module-companion/views/memory-keypoints';
import { factId, parseManifest } from '../../../../kernel/src/index.ts';
import { responseFrame, sseResponse, toolCall } from '../../../../executors/teaching/test/chat.ts';
import { learningToolsMethod, stableId, studioLearner } from '../../core/identity.ts';
import * as context from '../../knowledge/learner-context.ts';
import { readRecallPreview } from '../../knowledge/recall-preview.ts';
import { openStudio } from '../sessions.ts';
import { prepareSessionEvents } from '../stream.ts';
import { runTeachingWorker } from './fixtures/teaching-worker.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { localTeachingModel, seedStudioFact, studioPgTest } from './fixtures/studio-pg.ts';
import { openMemoryManagement } from '../memory-management.ts';
import { loadStudioTestModules, saveTurnDirective, studioTestCommands } from './modules.ts';

// PostgreSQL timestamps new index entries with its own clock. Run the turn
// at the next day's noon so those entries are already effective.
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date().setHours(36, 0, 0, 0));
});
afterEach(() => { vi.useRealTimers(); });

const scenarios = [
  'late hold', 'C5 only', 'automatic recall', 'JIT', 'scoped preference', 'JIT late hold',
  'refusal', 'expired refusal', 'claim', 'revoked source', 'late revoke', 'forgotten', 'corrected', 'late expiry refusal',
  'JIT expired refusal', 'JIT revoked source', 'JIT forgotten', 'JIT corrected', 'JIT late revoke', 'JIT late expiry refusal',
  'JIT cited', 'JIT incidental', 'JIT unrelated link', 'JIT index', 'JIT expired method', 'JIT deep read',
  'JIT title', 'JIT unknown method',
  'JIT claim',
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
    const method = factId('F' + stableId('teaching-method').slice(1));
    const methodText = '试试在数轴上标出它。';
    const deep = example === 'deep read';
    const topic = '光的折射';
    const concept = stableId('concept', topic);
    const methods = ['cited', 'incidental', 'unrelated link', 'index', 'expired method', 'title', 'unknown method'].includes(example);
    const lookup = example === 'unknown method' ? 'm2' : 'm1';
    const { route, configure } = localTeachingModel('m-context', 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7');
    const payloads: string[] = [];
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      payloads.push(String(init?.body));
      if ((deep || (methods && example !== 'index')) && payloads.length === 1) {
        const call = toolCall('call_context', 'read_context', { intent: 'tutoring', ...(deep ? { query: topic } : { methodRef: lookup }) });
        return sseResponse(responseFrame({ tool_calls: [{ index: 0, ...call }] }, route.model, 'tool_calls') + 'data: [DONE]\n\n');
      }
      const citation = deep ? concept : ['cited', 'unrelated link', 'title'].includes(example) ? method : undefined;
      const words = example === 'unrelated link' ? '先读一篇短文' : example === 'title' ? '数轴定位' : methodText;
      const quote = `“${deep ? topic : words}”`;
      const content = quote + (citation ? `[[cite:${citation}]][[cite:${citation}]]` : '');
      return sseResponse(responseFrame({ content }, route.model, 'stop') + 'data: [DONE]\n\n');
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
        if (example === 'expired method') {
          expect(result.witnesses.some(w => w.id === method)).toBe(true);
          paused = true;
          clock.mockReturnValue(deadline);
        }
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
      configure(config, '受控请求', workspace && 'wrev-1', 'route');
      const [activity, companion] = await loadStudioTestModules('activity', 'companion');
      await prepareSessionEvents(db);
      const studio = await openStudio(db, activity, { enableJit: jit });
      const scope = scenario === 'scoped preference' ? { subject: '算术' } : {};
      await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, id, 'learner.preference', { text, tags: [], scope }, ['storage', 'teaching']),
      ));
      const refusal = scenario.endsWith('refusal');
      if (deep) await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, concept, 'activity.workspaceEntry', {
          kind: 'concept', title: topic, body: '介质变化时的传播方向', basis: [], tags: [], links: [],
        }, ['storage', 'teaching']),
      ));
      if (methods) await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
        seedStudioFact(tx, tick, method, 'learner.playbook', {
          status: 'verified', strategyId: '数轴定位', strategy_steps: [methodText], governance: { ttlUntil: new Date(deadline).toISOString() },
        }, ['storage', 'teaching']),
      ));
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
      await runTeachingWorker(db, lane);
      if (!jit) expect(witnessed).toBe(true);
      if (hold || example === 'late revoke' || example === 'late expiry refusal' || example === 'expired method') {
        expect(paused).toBe(true);
        expect(payloads).toEqual([]);
      } else {
        expect(payloads[0]).toContain(text);
        const { messages } = JSON.parse(payloads[0]!) as { messages: { role: string; content: string }[] };
        const content = messages.map(m => m.content).join('\n');
        if (scenario === 'refusal' || example === 'claim') expect(content).toContain(claimText);
        else expect(content).not.toContain(claimText);
        if (example === 'claim' || scenario === 'refusal') {
          const uses = await db.query('SELECT feedback FROM memory_utilization WHERE event_source=$1 AND fact_id=$2',
            [first.currentTurnId, target]);
          expect(uses.rows).toEqual(example === 'claim' ? [{ feedback: 'unused' }] : []);
        }
        if (example === 'corrected') expect(content.split(correction).length - 1).toBe(1);
        if (workspace) {
          const { rows } = await db.query<{ label: string; result: string }>(
            "SELECT label, result FROM effects WHERE owner_id=$1 AND step_key IN ('memory','agent-context')", [first.currentTurnId],
          );
          expect(rows.map(r => r.label)).toEqual(['local:agent-context']);
          expect(JSON.parse(rows[0]!.result).recall.receipt.version).toBe('recall@1');
          expect(rows[0]!.result).not.toContain(text);
          const send = await db.query<{ sent: { fragments: { id: string }[] } }>(
            "SELECT result->'sent' AS sent FROM effects WHERE owner_id=$1 AND label='teaching-model' AND result ? 'sent' ORDER BY step_key",
            [first.currentTurnId]);
          const receipt = JSON.parse(rows[0]!.result);
          expect(send.rows[0]!.sent).toMatchObject({ contextDigest: receipt.digest, fragments: receipt.fragments });
          if (deep) {
            expect(content).not.toContain(concept);
            expect(payloads).toHaveLength(2);
            const tool = JSON.parse(payloads[1]!).messages.find((m: { role: string }) => m.role === 'tool');
            expect(tool.content).toContain(concept);
            expect(tool.content.split(text)).toHaveLength(2);
            const usage = await db.query('SELECT fact_id, rev, feedback FROM memory_utilization WHERE event_source=$1 AND fact_id=$2',
              [first.currentTurnId, concept]);
            expect(usage.rows).toEqual([{ fact_id: concept, rev: 1, feedback: 'used' }]);
            expect(send.rows.map(row => row.sent.fragments.some(w => w.id === concept))).toEqual([false, true]);
          }
          if (methods) {
            expect(receipt.methodRefs).toEqual([method]);
            expect(rows[0]!.result).not.toContain(methodText);
            expect(content).not.toContain(methodText);
            const opened = example !== 'index' && example !== 'unknown method';
            expect(payloads.slice(1).some(body => body.includes(methodText))).toBe(opened);
            const usage = await db.query('SELECT fact_id, rev, feedback FROM memory_utilization WHERE event_source=$1 AND fact_id=$2',
              [first.currentTurnId, method]);
            expect(usage.rows).toEqual(!opened ? [] :
              [{ fact_id: method, rev: 1, feedback: example === 'cited' ? 'used' : 'unused' }]);
            const preview = await db.snapshot({ learner: studioLearner }, tx => readRecallPreview(tx, method, 1, '0'));
            expect(preview?.excerpt).toBe(methodText);
            if (example === 'cited') {
              const verify = (rev: number, epoch: string) => db.snapshot({ learner: studioLearner }, tx =>
                readRecallPreview(tx, method, rev, epoch));
              expect(await verify(2, '0')).toBeUndefined();
              expect(await verify(1, '1')).toBeUndefined();
              await db.tx({ learner: studioLearner }, tx => tx.withLearnerWrite(tick =>
                seedStudioFact(tx, tick, stableId('hold', method), memoryHoldType, { target: method, held: true }, ['storage']),
              ));
              expect(await verify(1, '0')).toBeUndefined();
            }
          }
          if (!jit) expect(messages.filter(m => m.role === 'user' && m.content.includes(text))).toHaveLength(0);
        }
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
