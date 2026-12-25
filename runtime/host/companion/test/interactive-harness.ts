import { expect, vi } from 'vitest';
import pg from 'pg';
import { createToolResultArchive } from '@mangekyo/executor-agent-platform';
import { acknowledgeStartedWork, relayPending, type WorkDeliveryLane } from '../../../../kernel/src/work/index.ts';
import type { Db } from '@mangekyo/kernel/host-api';
import { testDatabaseUrl } from '../../../../kernel/test/learner-database.ts';
import { responseFrame, sseResponse, toolCall } from '../../../../executors/teaching/test/chat.ts';
import { learningToolsMethod } from '../../core/identity.ts';
import { openStudio, getSession } from '../sessions.ts';
import { listenForSessionEvents, prepareSessionEvents } from '../stream.ts';
import { teach } from '../teach.ts';
import { openStudioTestConfig } from './fixtures/studio-config.ts';
import { startStudioHttp, studioJsonApi } from './fixtures/studio-http.ts';
import { localTeachingModel, startTeachingClock } from './fixtures/studio-pg.ts';
import { loadStudioTestModules } from './modules.ts';
import { createStudioCritiqueRoutePack } from '../../knowledge/studio-critique-routes.ts';

export const answers = [{ slotId: 's', path: '', value: { kind: 'text', value: '四' } }];
export const prompt = {
  promptMkx: '<InputSlot bindSlot="s" inputKind="text" placeholder="二加二等于几？"/>',
  slots: [{ slotId: 's', schemaVersion: '1', fields: [{ kind: 'text', path: '' }] }],
  fallback: '二加二等于几？', intent: 'micro_check', check: { evaluator: 'discrete', criteria: answers },
};

export async function readPrompt(origin: string, turn: string) {
  const abort = new AbortController();
  const timeout = setTimeout(() => abort.abort(), 3500);
  try {
    const res = await fetch(origin + '/api/sessions/' + turn + '/events', { signal: abort.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    let body = '';
    for (;;) {
      const packet = await reader.read();
      if (packet.done) throw new Error(body);
      body += new TextDecoder().decode(packet.value);
      const data = body.match(/event: ?interaction_prompt\r?\ndata: ?(.+)\r?\n/);
      if (!data) continue;
      expect(body).not.toContain('criteria');
      const value = JSON.parse(data[1]!).prompt;
      expect(value).toMatchObject({ skippable: true, fallback: prompt.fallback, slots: prompt.slots });
      return value.checkId as string;
    }
  } finally {
    clearTimeout(timeout);
    abort.abort();
  }
}

export function setInteractionHour(hour: number) {
  vi.setSystemTime(new Date(2026, 5, 15, hour));
}

// Capture the transport before any per-test spy, including a timed-out worker's unfinished teardown.
const actualFetch = globalThis.fetch;
export async function openInteraction(db: Db, ask: (
  round: number, receipts: ReadonlyMap<string, string>, messages: { role: string; content: unknown }[],
) => Record<string, unknown> | string | Response | undefined, workspace = false, enableJit = false) {
  startTeachingClock();
  const config = openStudioTestConfig('man-299-');
  const { route, configure } = localTeachingModel('m-context', 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7');
  configure(config, '追问', workspace && 'r1', 'provider');
  const { baseUrl, model } = route;
  const [activity] = await loadStudioTestModules('activity');
  await prepareSessionEvents(db);
  const stop = await listenForSessionEvents(db, () => new pg.Client({ connectionString: testDatabaseUrl }));
  const studio = await openStudio(db, activity, { enableJit });
  const { origin, close } = await startStudioHttp(
    db, { routePacks: [createStudioCritiqueRoutePack({ db })] }, { sessions: studio });
  const api = studioJsonApi<{ id: string; currentTurnId: string }>(origin);
  const results = new Map<string, string>();
  const canAsk: boolean[] = [];
  let round = 0;
  const mock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    if (!String(url).startsWith(baseUrl)) return actualFetch(url, init);
    const req = JSON.parse(String(init?.body));
    for (const msg of req.messages) if (msg.role === 'tool') results.set(msg.tool_call_id, msg.content);
    canAsk.push(req.tools?.some((tool: { function: { name: string } }) => tool.function.name === 'ask_learner') ?? false);
    const reply = ask(round, results, req.messages);
    const id = 'ask-' + round++;
    if (reply instanceof Response) return reply;
    const delta = typeof reply === 'object'
      ? { tool_calls: [{ index: 0, ...toolCall(id, 'view' in reply ? 'mount_artifact' : 'ask_learner', reply) }] }
      : { content: reply ?? '我们继续学习。' };
    return sseResponse(responseFrame(delta, model, 'tool_calls' in delta ? 'tool_calls' : 'stop') + 'data: [DONE]\n\n');
  });
  async function runWorker(lane: WorkDeliveryLane = workspace ? { deriver: learningToolsMethod } : 'pending') {
    await relayPending(db, async (_, intent) => {
      const ref = await acknowledgeStartedWork(db, intent, lane);
      if (ref) await teach(db, ref);
    }, lane);
  }
  const start = async (requestId: string, question = '请考考我的加法', materialId?: string) => {
    const started = await api('POST', '/api/sessions', { caseId: 'companion', requestId, question,
      ...(materialId && { attachment: { id: materialId, mode: 'ask' } }), ...(workspace && { route }) });
    expect(started.status, JSON.stringify(started.body)).toBe(202);
    await runWorker();
    return started.body.id;
  };
  const respond = (id: string, input: object) => api('POST', '/api/interactions/' + id + '/respond', input);
  async function session(id: string) {
    const { status, body } = await studioJsonApi<Awaited<ReturnType<typeof getSession>>>(origin)('GET', '/api/sessions/' + id);
    expect(status).toBe(200);
    return body;
  }
  const receipts = async (id: string) => (await session(id)).interactionReceipts;
  async function dispose() {
    vi.useRealTimers();
    mock.mockRestore();
    await stop();
    await close();
    config.close();
  }
  return {
    activity, api, origin, results, canAsk, runWorker, start, respond, route, config, session, receipts,
    [Symbol.asyncDispose]: dispose,
  };
}

export const slider = (stroke: string) => ({
  promptMkx: `<Stack>二加二等于几？<Stage><Line x1="0" y1="0" x2="90" y2="10" stroke="${stroke}"/></Stage>
    <Slider label="和" bindSlot="s" bind="x" min="0" max="90"/></Stack>`,
  intent: 'micro_check', fallback: '求二加二的和。', slots: [{ slotId: 's', fields: [{ kind: 'numeric' }] }],
});
export const invalidMarkup = { ok: false, code: 'invalid_args', field: 'promptMkx' };
export const checks = (db: Db) => db.query("SELECT id FROM facts WHERE type='activity.interactiveCheck'");

export const demo = {
  version: 1, id: 'demo', revision: 'r1', title: '朝代', fallback: '唐在宋之前。',
  sections: [{ id: 'main', layout: 'stack', title: '顺序', nodes: [{ kind: 'text', id: 'body', text: '唐 → 宋' }] }],
};


const structured = (value: object) => ({ kind: 'structured', value });
const numeric = (value: number | string, unit: string) => ({ kind: 'numeric', value, unit });
export const vectors = { kind: 'vectors', vectors: [{ from: [160, 100], to: [160, 40] }, { from: [160, 100], to: [160, 160] }] };
export const snapshot = { kind: 'sim-snapshot', inputs: { k: 4 }, state: { x: 2 }, elapsedSec: 1 };
export const task = '分别完成下列作图、调节和填写任务。';
export const controls = `<Stack><Card>${task}</Card>
  <Clock name="t" controls/><State name="k" initial={4}/>
  <ChoiceGroup bindSlot="s" bindPath="/choice" visible={1}>
    <Choice value="1" visible={1}>1</Choice>
    <Choice value="b"><Formula expr="\\left(\\sym{base}{x^2}\\right)" syms={{ base: "x" }} visible={1}/></Choice>
    <Choice value="c">未选择的干扰项</Choice>
  </ChoiceGroup>
  <OrderList bindSlot="s" bindPath="/order"><OrderItem value="写式">写式</OrderItem><OrderItem value="b">读题</OrderItem></OrderList>
  <MatchBoard bindSlot="s" bindPath="/pairs">
    <MatchItem id="a" side="left">力</MatchItem><MatchItem id="b" side="right">牛</MatchItem>
  </MatchBoard>
  <MatchBoard bindSlot="s" bindPath="/groups" mode="group">
    <MatchItem id="a" side="left">速度</MatchItem><MatchItem id="b" side="bucket">矢量</MatchItem>
  </MatchBoard>
  <Stage viewBox="0 0 320 200">
    <Point x={t} y={40}/><DrawLayer bindSlot="s" bindPath="/draw" tools="vector"/>
    <Axes domainX={[-10,10]} domainY={[-10,10]}>
      <Group><Drag bindSlot="s" bindPath="/drag" bind="u,v"/></Group>
    </Axes>
    <Drag bindSlot="s" bindPath="/canvas" bind="p,q"/>
  </Stage>
  <Slider bindSlot="s" bindPath="/slider" bind="k" unit="s"/>
  <Toggle bindSlot="s" bindPath="/toggle" bind="grid" label=" " title="否"/>
  <Toggle bindSlot="s" bindPath="/toggle" bind="other" label="隐藏的开关" visible={0}/>
  <Toggle bindSlot="s" bindPath="/off" bind="trace"/>
  <Toggle bindSlot="s" bindPath="/textOff" bind="labels"/>
  <Sim bindSlot="s" bindPath="/sim" bind={["k"]} captureKeys={["x"]}>function onDraw(){}</Sim>
  <InputSlot bindSlot="s" bindPath="/n" inputKind="numeric" unit="m"/>
  <InputSlot bindSlot="s" bindPath="/e" inputKind="expr"/>
  <InputSlot bindSlot="s" bindPath="/c" inputKind="code"/>
  <ChoiceGroup bindSlot="s" bindPath="/plain"><Choice value="b">乙</Choice><Choice value="a">甲</Choice></ChoiceGroup>
  <ChoiceGroup bindSlot="s" bindPath="/dynamic"><Choice value="d"><Formula expr="v={{k}}"/></Choice></ChoiceGroup>
  <ChoiceGroup bindSlot="s" bindPath="/note"><Choice value="n" label="隐藏的标题">:note[提示]</Choice></ChoiceGroup>
</Stack>`;

export function genuiRows() {
  const data = {
    choice: structured({ kind: 'selection', ids: ['b', '1'] }), order: structured({ kind: 'order', ids: ['b', '写式'] }),
    pairs: structured({ kind: 'pairs', pairs: [['a', 'b']] }), groups: structured({ kind: 'groups', groups: { b: ['a'] } }),
    draw: structured(vectors), drag: structured({ kind: 'point', x: -4, y: 8 }), canvas: structured({ kind: 'point', x: 40, y: 80 }),
    slider: numeric(4, 's'), toggle: structured({ kind: 'selection', ids: ['grid'] }),
    off: structured({ kind: 'selection', ids: [] }), textOff: { kind: 'text', value: 'false' },
    sim: structured(snapshot), n: numeric('2.00', 'm'),
    e: { kind: 'text', value: 'x+1' }, c: { kind: 'text', value: 'print(3)' },
    plain: structured({ kind: 'selection', ids: ['b'] }), dynamic: structured({ kind: 'selection', ids: ['d'] }),
    note: structured({ kind: 'selection', ids: ['n'] }),
  };
  const rows = Object.entries(data).map(([key, value]) => ({ slotId: 's', path: '/' + key, value }));
  const fields = rows.map(({ path, value }) => ({ path, kind: value.kind }));
  return { rows, fields };
}
