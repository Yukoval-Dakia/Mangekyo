import { describe, expect, it } from 'vitest';
import { collectAllowedCitationIds, sanitizeInlineCitations, stripIncompleteCiteSuffix } from '@mangekyo/presentation-runtime/inline-citations';
import { companionInlineCitationGuidance } from './teaching-skills.ts';
import { runCompanionAgent as runStudyAgent, runCompanionTurn } from './skills/companion-skill.ts';
import { restrainReply } from './skills/companion-restraint.ts';
import { buildLearningToolSpecs, learningHostDefinitions, type LearningTools } from './learning-tools.ts';
import { externalSourceReadDefinition } from './external-source-read-tool.ts';
import { presentationTool } from './workspace-tools.ts';
import { bodyOf, deps, providerModel, responseFrame, sseResponse, watchFetch } from './test/chat.ts';

const validA = '01ARZ3NDEKTSV4RRFFQ69G5FAV', validB = '01BX5ZZKBKACTAV9WEVGEMMVRY', fakeId = '01HZYX1234567890ABCDEFGHJK';

describe('inline-citations', () => {
  it.each([false, true])('C5 允许引用旧回合，本轮 ID 即使由学习资料再次带入也不得自引（当前轮 %s）', async current => {
    const text = '上个月，你用数轴解释过分数。';
    const send = watchFetch().mockResolvedValue(sseResponse(
      responseFrame({ content: `记得上个月那道分数题吗？[[cite:${validA}]][[cite:${validB}]]` }, providerModel, 'stop') +
      'data: [DONE]\n\n',
    ));
    const result = await runCompanionTurn('我应该怎么理解分数？', [], undefined, {
      ...deps,
      ...(current && { turnId: validA, learningMemory: JSON.stringify({ id: validA }) }),
      assembledContext: {
        version: 1, surface: 'copilot', privacyProfile: 'standard', digest: 'context', totalEstimatedTokens: 24,
        omissions: [], watermark: [], staleFallbackUsed: false,
        blocks: [{
          id: 'B7', cache: 'dynamic', estimatedTokens: 24, provenance: 'learner_declared', renderedText: text,
          items: [
            { text: '你上次跟读「Hello」时自评「还差口气」。', factId: validB, rev: 1, sourceLabel: '跟读自评', surfacesVisible: ['copilot'] },
            { text, factId: validA, rev: 1, sourceLabel: '先前作答', surfacesVisible: ['copilot'] },
          ],
        }],
        witnesses: [
          { id: validB, rev: 1, epoch: '0', type: 'activity.shadowObservation' },
          { id: validA, rev: 1, epoch: '0', type: 'activity.studyTurn' },
        ],
      },
    });
    expect(result.message).toBe(current ? '记得上个月那道分数题吗？' : `记得上个月那道分数题吗？[[cite:${validA}]]`);
    const messages = bodyOf(send.mock.calls[0]?.[1]).messages as { content: string }[];
    const prompt = messages.map(message => message.content).join('\n');
    expect(prompt.includes(`B7 第 2 条 [[cite:${validA}]]`)).toBe(!current);
    expect(prompt).not.toContain(`[[cite:${validB}]]`);
    expect(prompt).toContain(`<data label="B7">\n${text}\n</data>`);
    expect(prompt).toContain('禁用数据库汇报腔');
    expect(prompt).toContain('还记得上个月那道题吗？');
    expect(prompt).toContain('不要主动重提私人情绪、家庭压力或暂时状态');
  });

  it('counts prose toward the short hint budget without cutting through its citation', () => {
    const clue = '先在两条数轴上找到共同的单位长度，再想想上个月那道分数题怎么标出三分之一';
    const hint = `${clue}[[cite:${validA}]]。选好单位长度之后，从原点向右数三格。`;
    expect(restrainReply(hint + '最后列式。', { hintRung: 1, maxSentences: 2, maxChars: 80 })).toBe(hint);
  });

  it('normalizes allowed citations, strips malformed/trailing prefixes, and collects standalone ULIDs', () => {
    const allowed = new Set([validA, validB]);
    expect(sanitizeInlineCitations(`判别式须满足条件 [[cite: ${validA} ]] 且结合图像[[cite:${validB}]]。`, allowed)).toBe(`判别式须满足条件 [[cite:${validA}]] 且结合图像[[cite:${validB}]]。`);
    expect(sanitizeInlineCitations(`你上次漏掉了边界 [[cite:${fakeId}]] [[cite:not-a-ulid]]。`, allowed)).toBe('你上次漏掉了边界。');
    expect(sanitizeInlineCitations(`word1 [[cite:${fakeId}]] word2\n[[cite:${fakeId}]] 下一行`, allowed)).toBe('word1 word2\n下一行');
    expect(sanitizeInlineCitations(`无工具时也剥离[[cite:${validA}]]。`, new Set())).toBe('无工具时也剥离。');
    for (const suffix of ['[', '[[', '[[c', '[[cite', '[[cite:', `[[cite: ${validA.slice(0, 8)}`, `[[cite:${validA}]`]) expect(stripIncompleteCiteSuffix(`结论成立${suffix}`)).toBe('结论成立');
    expect([stripIncompleteCiteSuffix(`结论成立[[cite:${validA}]]`), stripIncompleteCiteSuffix('区间 [0, 1] 与 [[note]]')]).toEqual([`结论成立[[cite:${validA}]]`, '区间 [0, 1] 与 [[note]]']);
    const ids = new Set<string>();
    collectAllowedCitationIds(`{"id":"${validA}","ref":"${validB}@2","sha":"${'A'.repeat(64)}"}`, ids);
    expect([...ids]).toEqual([validA, validB]);
  });

  it('injects guidance, suppresses streaming cite flicker, keeps tool-read IDs, and strips fake IDs', async () => {
    const deltas: string[] = [], seenSystems: string[] = [];
    const responses = [
      sseResponse(responseFrame({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'read_workspace', arguments: `{"id":"${validA}"}` } }] }, providerModel, 'tool_calls') + 'data: [DONE]\n\n'),
      sseResponse(responseFrame({ content: '你上次在判别式题上漏了定义域[[' }, providerModel) + responseFrame({ content: `cite:${validA.slice(0, 10)}` }, providerModel) + responseFrame({ content: `${validA.slice(10)}]] [[cite:${fakeId}]]。` }, providerModel, 'stop') + 'data: [DONE]\n\n'),
    ];
    watchFetch().mockImplementation(async (_url, init) => {
      if (seenSystems.length === 0) seenSystems.push(...((bodyOf(init).messages ?? []) as { role: string; content: string }[]).filter(m => m.role === 'system').map(m => m.content));
      return responses.shift()!;
    });
    const result = await runStudyAgent([{ role: 'user', content: '我上次错在哪？' }], {
      ...deps, onTextDelta: async d => { deltas.push(d); },
      tools: { workspace: { narrowSaves: true, writes: () => [], execute: async () => JSON.stringify({ ok: true, id: validA, title: '判别式错题' }) } },
    }, true);
    expect(seenSystems).toContain(companionInlineCitationGuidance);
    const injectedCitationGuidance = seenSystems.find(content => content.includes('行内来源标注：'));
    expect(injectedCitationGuidance).toBe(companionInlineCitationGuidance);
    expect(injectedCitationGuidance).toContain('query_learner_model');
    expect(injectedCitationGuidance).not.toMatch(/\blearner_model\b/);
    expect(deltas.some(c => c.includes('[[') && !c.includes(']]'))).toBe(false);
    expect([deltas.join(''), result.message]).toEqual([`你上次在判别式题上漏了定义域[[cite:${validA}]]。`, `你上次在判别式题上漏了定义域[[cite:${validA}]]。`]);

    watchFetch().mockResolvedValue(sseResponse(responseFrame({ content: `普通回答 [[cite:${fakeId}]]。` }, providerModel, 'stop') + 'data: [DONE]\n\n'));
    expect((await runStudyAgent([{ role: 'user', content: '你好' }], { ...deps }, true)).message).toBe('普通回答。');
  });

  it('keeps companion prompt tool mentions within the active mode canonical tool set', async () => {
    const definitions = learningHostDefinitions(true, ['tutoring'], presentationTool({}, ''), externalSourceReadDefinition, true);
    const host: LearningTools = {
      definitions,
      execute: async () => ({ ok: true, data: null }),
      writeKeys: () => [],
      preparePython: async () => ({ ok: true, values: [] }),
      authorizeHandles: async () => ({ ok: true }),
      writes: () => [],
    };
    const send = watchFetch().mockImplementation(async () =>
      Response.json({ model: providerModel, choices: [{ message: { role: 'assistant', content: '好的。' } }] }),
    );
    const result = await runCompanionTurn('我上次错在哪？', [], '材料', {
      ...deps,
      provider: { ...deps.provider, visualMode: 'rich' },
      learningTools: host,
      teachCompanion: true,
    });
    expect(result.message).toBe('好的。');
    const request = bodyOf(send.mock.calls[0]?.[1]) as {
      messages: { role: string; content: string }[];
      tools: { function: { name: string } }[];
    };
    const canonical = new Set([
      ...request.tools.map(tool => tool.function.name),
      ...buildLearningToolSpecs(host, providerModel).filter(spec => spec.discoverable).map(spec => spec.name),
    ]);
    // Activity ids, method-step kinds, manage_activity actions, GenUI node kinds, and the forbidden assessment field.
    const nonToolPromptIdentifiers = new Set([
      'assessment_contract', 'boundary_repair', 'independent_check', 'independent_transfer', 'micro_canvas', 'pivot_actions',
      'reconcile_schoolwork', 'report_overload', 'teach_companion',
    ]);
    const mentioned = new Set(
      request.messages
        .filter(message => message.role === 'system')
        .flatMap(message => message.content.replace(/<[^>]*>/g, ' ').match(/[a-z][a-z0-9]*(?:_[a-z0-9]+)+/g) ?? [])
        .filter(token => !nonToolPromptIdentifiers.has(token)),
    );
    expect([...mentioned].filter(name => !canonical.has(name))).toEqual([]);
    expect(mentioned).toContain('query_learner_model');
    expect(mentioned).not.toContain('learner_model');
  });
});
