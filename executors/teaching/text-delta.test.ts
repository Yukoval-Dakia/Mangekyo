import { expect, it, onTestFinished, vi } from 'vitest';
import { buildCompanionTurnMessages } from './companion-tools.ts';
import { runCompanionTurn, type TeachingActivity } from './index.ts';
import { createLearningTurnAdapter as createLearningTurn, learningHostDefinitions } from './learning-tools.ts';
import { executeCompanionTurn, runCompanionAgent as runStudyAgent } from './skills/companion-skill.ts';
import { deps, mockChat, mockSettings, model, providerModel, responseFrame, sseResponse, stubCompanionPorts,
  toolCall,
  watchFetch,
} from './test/chat.ts';
import { teachCompanionMarker, DEFAULT_TEACHING_SKILL_REGISTRY } from './teaching-skills.ts';
import type { GuardableTurn } from './turn-context.ts';
import { createTurnWitnessLedger } from './turn-witness.ts';

const teachCompanionPrompt = DEFAULT_TEACHING_SKILL_REGISTRY.get('feynman-rebuttal')!.document.body;
const settings = mockSettings();
type Turn = GuardableTurn & { readonly classroom?: { readonly mode: string } };

it('streams visible deltas without requiring onProgress and holds split private tags', async () => {
  for (const [body, message, expected] of [
    [responseFrame({ content: '先看' }, providerModel) + responseFrame({ content: '条件。' }, providerModel, 'stop') + 'data: [DONE]\n\n', '先看条件。', ['先看', '条件。'],
    ],
    [responseFrame({ content: '<th' }) + responseFrame({ content: 'ink>秘密</th' }) + responseFrame({ content: 'ink>正式回复' }, providerModel, 'stop') + 'data: [DONE]\n\n', '正式回复', ['正式回复'],
    ],
  ] as const) {
    const deltas: string[] = [];
    watchFetch().mockResolvedValue(sseResponse(body));
    const result = await runCompanionTurn('为什么？', [], undefined, { ...deps, onTextDelta: async d => { deltas.push(d); },
    });
    expect([result.message, deltas]).toEqual([message, [...expected]]);
  }
});

it('suppresses tool-call round text, signals tool progress, and streams thinking plus tool steps', async () => {
  const workspace = { narrowSaves: true as const, writes: () => [], execute: async () => JSON.stringify({ state: 'done', id: 'page', rev: 1 }),
  };
  const toolFrame = (title: string) => responseFrame({ tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 'save_page', arguments: JSON.stringify({ title, content: '正文' }) },
          },
        ],
      }, providerModel, 'tool_calls',
    ) + 'data: [DONE]\n\n';
  const deltas1: string[] = [], r1 = [sseResponse(toolFrame('页')), sseResponse(responseFrame({ content: '已保存。' }, providerModel, 'stop') + 'data: [DONE]\n\n')];
  watchFetch().mockImplementation(async () => r1.shift()!);
  expect((await runStudyAgent([{ role: 'user', content: '保存一页。' }], { ...deps, onTextDelta: async d => { deltas1.push(d); }, tools: { workspace },
        }, true,
      )).message,
  ).toBe('已保存。');
  expect(deltas1).toEqual(['已保存。']);

  const deltas2: string[] = [], phases: string[] = [], activities: TeachingActivity[] = [];
  const r2 = [
    sseResponse(responseFrame({ reasoning_content: '先核对讲义内容' }, providerModel) + responseFrame({ content: '我先查一下记录' }, providerModel) + toolFrame('牛顿定律'),
    ),
    sseResponse(responseFrame({ content: '最终回答。' }, providerModel, 'stop') + 'data: [DONE]\n\n'),
  ];
  watchFetch().mockImplementation(async () => r2.shift()!);
  const res = await runStudyAgent([{ role: 'user', content: '保存一页。' }], {
    ...deps, onProgress: async p => { phases.push(p.phase); }, onTextDelta: async d => { deltas2.push(d); }, onActivity: async a => { activities.push(a); }, tools: { workspace },
  }, true,
  );
  expect([res.message, deltas2.at(-1)]).toEqual(['最终回答。', '最终回答。']);
  expect(phases).toContain('checking');
  expect(activities.some(a => a.kind === 'thinking' && a.delta.includes('先核对讲义内容'))).toBe(true);
  expect(activities.some(a => a.kind === 'tool' && a.step.name === 'save_page' && a.step.label === '整理学习讲义' && a.step.status === 'running',
    ),
  ).toBe(true);
  expect(activities.some(a => a.kind === 'tool' && a.step.name === 'save_page' && a.step.summary === '牛顿定律' && a.step.status === 'done' && typeof a.step.durationMs === 'number',
    ),
  ).toBe(true);
});

it('exposes mount_artifact as resident and streams prepared lessons but suppresses guarded companion deltas', async () => {
  const artifact = { type: 'function' as const, function: { name: 'mount_artifact', description: 'mount', parameters: { type: 'object', properties: {} } },
  };
  const turn = createLearningTurn({
    definitions: learningHostDefinitions(false, ['tutoring'], artifact), execute: async () => ({ ok: true, data: {} }),
    writeKeys: () => [], preparePython: async () => ({ ok: true, values: [] }), authorizeHandles: async () => ({ ok: true }), writes: () => [],
  }, model,
  );
  expect(turn.resident.map(t => t.function.name)).toContain('mount_artifact');
  expect(turn.discoverable.map(t => t.function.name)).not.toContain('mount_artifact');

  const prepareDeltas: string[] = [];
  mockChat(() => '短讲义。');
  const result = await runCompanionTurn('备一课。', [], '材料。', {
    ...deps, onTextDelta: async d => { prepareDeltas.push(d); },
  }, true);
  expect(result.message).toBe('短讲义。');
  expect(result).not.toHaveProperty('studyKit');
  expect(prepareDeltas.join('')).toBe(result.message);

  const base = { baseUrl: settings.baseUrl, model, caseId: 'companion', sessionId: 'session', parentId: null };
  for (const submission of [
    { ...base, answer: '开课', classroom: { mode: 'start' } },
    { ...base, answer: '继续', workspaceRevision: 'workspace' },
    { ...base, answer: teachCompanionMarker + '合力为零时速度不变', workspaceRevision: 'workspace' },
  ] satisfies readonly Turn[]) {
    const deltas: string[] = [];
    let system = '';
    mockChat(body => {
      system = body.messages.map(m => m.content).join('\n');
      return 'classroom' in submission && submission.classroom ? JSON.stringify({ message: '开课正文。', steps: ['一', '二'] }) : '不能转发。';
    });
    await executeCompanionTurn({
      slotKey: 'slot', slotType: 'reply', submission, learningV1: false, settings, grants: [], mcpServers: [], memoryId: 'memory',
      ridingLesson: { title: '课', distanceKm: 1, movingMinutes: 1, stoppedMinutes: 1 }, averageSpeed: () => 1,
      onProgress: async () => {}, onTextDelta: async d => { deltas.push(d); }, runEffect: (step, invoke) => invoke(String(step.index)),
      ledger: createTurnWitnessLedger({ slotType: 'reply', toInput: w => ({ kind: 'fact', id: w.id, rev: w.rev, accessEpoch: w.epoch, mode: 'following' }), proofKey: w => w.id, canonicalKey: i => (i.kind === 'fact' ? i.id : JSON.stringify(i)),
        }),
    }, stubCompanionPorts(),
    );
    if (submission.answer.startsWith(teachCompanionMarker)) {
      expect(system).toContain(teachCompanionPrompt);
      expect(system).toMatch(/ask_learner.*teach_back.*不计独立掌握度/s);
    } else expect(system).not.toContain(teachCompanionPrompt);
    expect(deltas).toEqual([]);
  }
});

it.each([
  { flag: '1', override: false, enabled: false }, { flag: '0', override: true, enabled: true },
  { flag: '1', override: undefined, enabled: true }, { flag: '0', override: undefined, enabled: false },
])('keeps pure mount_artifact and denies workspace & @calc with mkx=$enabled ($flag, $override)', async ({ flag, override, enabled }) => {
  vi.stubEnv('MANGEKYO_COMPANION_MKX', flag);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const presentationTool = {
    type: 'function' as const,
    function: {
      name: 'mount_artifact',
      description: 'mount',
      parameters: { type: 'object', properties: {}, required: [] as string[], additionalProperties: false },
    },
  };
  const executed: Array<{ name: string; args: Record<string, unknown> }> = [];
  const toolReplies: Record<string, unknown>[] = [];
  mockChat((body, round) => {
    const names = body.tools.map(t => t.function.name);
    expect(body.messages.some(m => m.role === 'system' && m.content.includes('```mkx'))).toBe(enabled);
    expect(names.includes('mount_artifact')).toBe(round === 0);
    expect(names).not.toContain('search_workspace');
    expect(names).not.toContain('read_workspace');
    expect(names).not.toContain('save_page');
    expect(names).not.toContain('save_workspace');
    if (round === 0) {
      return [
        toolCall('c1', 'mount_artifact', { view: { version: 2, id: 'demo', title: '概念图', sections: [] } }),
        toolCall('c2', 'mount_artifact', { view: { version: 2, id: 'calc', title: '验算图', sections: [{ text: '@calc_tbl1' }] } }),
        toolCall('c3', 'mount_artifact', { view: { version: 2, id: 'sb', title: '断句', sections: [] }, sentenceBreaks: [['a'], ['b']] }),
      ];
    }
    for (const m of body.messages.filter(msg => msg.role === 'tool')) {
      toolReplies.push(JSON.parse(m.content));
    }
    return '已挂载纯概念图解。';
  });
  const basePorts = stubCompanionPorts();
  const feedback = await executeCompanionTurn(
    {
      ...(override !== undefined && { mkxCanary: override }),
      slotKey: 'slot-pure',
      slotType: 'reply',
      submission: {
        baseUrl: settings.baseUrl,
        model,
        caseId: 'companion',
        sessionId: 's-pure',
        parentId: null,
        answer: '画个概念图',
        agentVersion: 1,
      },
      learningV1: false,
      settings,
      grants: [],
      mcpServers: [],
      memoryId: 'memory',
      ridingLesson: { title: '课', distanceKm: 1, movingMinutes: 1, stoppedMinutes: 1 },
      averageSpeed: () => 1,
      onProgress: async () => {},
      runEffect: (step, invoke) => invoke(String(step.index)),
      ledger: createTurnWitnessLedger({
        slotType: 'reply',
        toInput: w => ({ kind: 'fact', id: w.id, rev: w.rev, accessEpoch: w.epoch, mode: 'following' }),
        proofKey: w => w.id,
        canonicalKey: i => (i.kind === 'fact' ? i.id : JSON.stringify(i)),
      }),
    },
    {
      ...basePorts,
      openWorkspace: () => ({
        ...basePorts.openWorkspace(),
        presentationTool,
        execute: async (name, args) => {
          executed.push({ name, args });
          return JSON.stringify({ state: 'done', mountId: 'm-pure' });
        },
      }),
    },
  );
  expect(executed).toHaveLength(1);
  expect(executed[0]?.name).toBe('mount_artifact');
  expect(toolReplies[0]).toMatchObject({ state: 'done', mountId: 'm-pure' });
  expect(toolReplies[1]).toMatchObject({ ok: false, code: 'tool_unavailable', field: 'calcBindings' });
  expect(toolReplies[2]).toMatchObject({ ok: false, code: 'tool_unavailable' });
  expect([feedback.workspaceBasis, feedback.reads, feedback.writes]).toEqual([undefined, [], undefined]);
});

it('streams mount_artifact toolCallDelta into artifact_preview for OpenAI & Anthropic and injects visualMode guidance', async () => {
  const presentationTool = {
    type: 'function' as const,
    function: {
      name: 'mount_artifact',
      description: 'mount',
      parameters: { type: 'object', properties: { view: { type: 'object' } }, required: ['view'], additionalProperties: false },
    },
  };
  const workspace = {
    presentationOnly: true as const,
    presentationTool,
    writes: () => [],
    execute: async () => JSON.stringify({ state: 'done', mountId: 'm-stream' }),
  };

  // 1. OpenAI SSE streamed tool_calls chunks -> emits artifact_preview activity
  const openAiActivities: TeachingActivity[] = [];
  const oaChunk1 =
    '{"view":{"version":2,"title":"流式导数活文档","sections":[{"id":"s1","title":"图","nodes":[{"kind":"text","id":"n1","text":"斜率=';
  const openAiFrames =
    responseFrame(
      { tool_calls: [{ index: 0, id: 'c-oa', type: 'function', function: { name: 'mount_artifact', arguments: oaChunk1 } }] },
      providerModel,
    ) +
    responseFrame({ tool_calls: [{ index: 0, function: { arguments: '{{k}}"}]}]}}' } }] }, providerModel, 'tool_calls') +
    'data: [DONE]\n\n';
  const oaResponses = [
    sseResponse(openAiFrames),
    sseResponse(responseFrame({ content: '已生成导数活文档。' }, providerModel, 'stop') + 'data: [DONE]\n\n'),
  ];
  watchFetch().mockImplementation(async () => oaResponses.shift()!);
  const oaRes = await runStudyAgent(
    [{ role: 'user', content: '讲一下导数几何意义' }],
    {
      ...deps,
      onActivity: a => {
        openAiActivities.push(a);
      },
      tools: { workspace },
    },
    true,
  );
  expect(oaRes.message).toBe('已生成导数活文档。');
  const oaPreview = openAiActivities.find(
    (a): a is Extract<TeachingActivity, { kind: 'artifact_preview' }> => a.kind === 'artifact_preview',
  );
  expect(oaPreview?.id).toBe('0:c-oa');
  expect(oaPreview?.view).toMatchObject({ version: 2, title: '流式导数活文档', streamingState: 'streaming' });

  // 2. Anthropic SSE input_json_delta chunks -> emits artifact_preview activity
  const sseEvent = (event: string, data: object) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  const anthPart2 = '","sections":[{"id":"s1","title":"s","nodes":[{"kind":"text","id":"t1","text":"ok"}]}]}}';
  const anthStream =
    sseEvent('message_start', { type: 'message_start', message: { id: 'msg_1', model: providerModel } }) +
    sseEvent('content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_a1', name: 'mount_artifact', input: {} },
    }) +
    sseEvent('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"view":{"version":2,"title":"Anthropic 流式预览","simpleSummary":"增量到达' },
    }) +
    sseEvent('content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: anthPart2 },
    }) +
    sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }) +
    sseEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }) +
    sseEvent('message_stop', { type: 'message_stop' });
  const anthFinal =
    sseEvent('message_start', { type: 'message_start', message: { id: 'msg_2', model: providerModel } }) +
    sseEvent('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }) +
    sseEvent('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Anthropic 完成。' } }) +
    sseEvent('content_block_stop', { type: 'content_block_stop', index: 0 }) +
    sseEvent('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' } }) +
    sseEvent('message_stop', { type: 'message_stop' });
  const anthResponses = [sseResponse(anthStream), sseResponse(anthFinal)];
  const anthActivities: TeachingActivity[] = [];
  watchFetch().mockImplementation(async () => anthResponses.shift()!);
  const anthRes = await runStudyAgent(
    [{ role: 'user', content: '演示一下' }],
    {
      ...deps,
      provider: { ...deps.provider, protocol: 'anthropic' },
      onActivity: a => {
        anthActivities.push(a);
      },
      tools: { workspace },
    },
    true,
  );
  expect(anthRes.message).toBe('Anthropic 完成。');
  const anthPreview = anthActivities.find(
    (a): a is Extract<TeachingActivity, { kind: 'artifact_preview' }> => a.kind === 'artifact_preview',
  );
  expect(anthPreview?.id).toBe('0:toolu_a1');
  expect(anthPreview?.view).toMatchObject({ title: 'Anthropic 流式预览', streamingState: 'streaming' });

  // 3. visualMode guidance injection
  const simpleMsgs = buildCompanionTurnMessages(
    '讲讲极限',
    [],
    undefined,
    {
      ...deps,
      provider: { ...deps.provider, visualMode: 'simple' },
      tools: { workspace },
    },
    false,
  );
  const simpleSys = simpleMsgs
    .filter(m => m.role === 'system')
    .map(m => m.content)
    .join('\n');
  expect(simpleSys).toContain('simple');
  expect(simpleSys).toContain('不要调用复杂 micro_canvas');

  const richMsgs = buildCompanionTurnMessages(
    '讲讲极限',
    [],
    undefined,
    {
      ...deps,
      provider: { ...deps.provider, visualMode: 'rich' },
      tools: { workspace },
    },
    false,
  );
  const richSys = richMsgs
    .filter(m => m.role === 'system')
    .map(m => m.content)
    .join('\n');
  expect(richSys).toContain('rich');
  expect(richSys).toContain('遵循本轮可用的图解协议');
});
