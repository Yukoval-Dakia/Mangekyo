import { expect, it } from 'vitest';
import { executeCompanionTurn } from './skills/companion-skill.ts';
import { mockChat, mockSettings, model, stubCompanionPorts, toolCall } from './test/chat.ts';
import { createTurnWitnessLedger } from './turn-witness.ts';

const tool = 'propose_standing_directive';
const settings = mockSettings();
const text = '复核错因';
it.each(['turnOnly', 'prepare', 'sealedAssessment', 'carePaused', 'hasActiveRefusal', 'ordinary', 'invalid'])(
  'MAN-245 仅普通同伴对话可提案，工具不接受退化规则与无效日期（%s）', async mode => {
    const ordinary = mode === 'ordinary' || mode === 'invalid';
    const protectedTurn = ['sealedAssessment', 'carePaused', 'hasActiveRefusal'].includes(mode);
    const unexpected = async (): Promise<never> => { throw new Error('受保护的回合不应启动追问'); };
    const requests = mockChat((body, round) => {
      expect(body.tools?.some(t => t.function.name === tool) ?? false).toBe(ordinary);
      if (protectedTurn) expect(body.tools?.map(t => t.function.name) ?? []).not.toContain('ask_learner');
      if (ordinary && !round) {
        if (mode === 'invalid') return [
          toolCall('any', tool, { kind: 'any_delta', text }),
          toolCall('bad-date', tool, { kind: 'exam_approaching', examDate: '2027-02-29', text }),
        ];
        return [toolCall('offer', tool, { kind: 'paper_returned', text, domain: '力学' })];
      }
      return '本轮回复。';
    });
    const attachment = { id: 'm', title: '例题', text: '力学', mode };
    const feedback = await executeCompanionTurn({
      slotKey: 'slot', slotType: 'reply', learningV1: false, settings, grants: [], mcpServers: [], allowDirectiveDraft: true,
      submission: {
        sessionId: 'session', caseId: 'companion', agentVersion: 1, baseUrl: settings.baseUrl, model,
        answer: '以后交了力学试卷帮我复核错因', ...(mode === 'turnOnly' && { turnOnly: true as const }),
      },
      ...((mode === 'turnOnly' || mode === 'prepare') && { attachment }),
      ...(protectedTurn && { interaction: {
        answered: false,
        store: { sessionId: 'session', begin: unexpected, save: unexpected, take: unexpected, abandon: unexpected, finish: unexpected },
        tool: {
          name: 'ask_learner', label: '等你回答', access: 'serial' as const, journaled: false, description: '追问',
          parameters: { type: 'object', properties: {} }, execute: unexpected,
        },
      } }),
      teachingCraft: { carePaused: mode === 'carePaused', sealedAssessment: mode === 'sealedAssessment',
        hasActiveRefusal: mode === 'hasActiveRefusal' },
      ridingLesson: { title: '课', distanceKm: 1, movingMinutes: 1, stoppedMinutes: 1 }, averageSpeed: () => 1,
      onProgress: async () => {}, runEffect: (step, invoke) => invoke(String(step.index)),
      ledger: createTurnWitnessLedger({
        slotType: 'reply', toInput: w => ({ kind: 'fact', id: w.id, rev: w.rev, accessEpoch: w.epoch, mode: 'following' }),
        proofKey: w => w.id, canonicalKey: i => (i.kind === 'fact' ? i.id : JSON.stringify(i)),
      }),
    }, stubCompanionPorts());
    expect(requests).toHaveBeenCalled();
    if (mode === 'ordinary') expect(feedback.standingDirectiveDraft).toMatchObject({
      match: { kind: 'paper_returned', domain: '力学' }, text: expect.stringContaining(text),
    });
    else expect(feedback.standingDirectiveDraft).toBeUndefined();
  },
);
