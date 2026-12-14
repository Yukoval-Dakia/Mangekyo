import { expect, it } from 'vitest';
import { isStudyCaseId } from './views/study-values.ts';
import { studyTurn } from './views/turn-values.ts';

const sessionId = '01ARZ3NDEKTSV4RRFFQ69G5F40';
const turn = { sessionId, caseId: 'companion', parentId: null, answer: '提问', model: 'model', baseUrl: 'https://example.invalid' };
const once = {
  ...turn, turnOnly: true, accountConfirmation: 1, accountRevision: 'b3ce6da0-a112-4ac1-a78f-fcf5007b63f7',
  attachmentBasis: 'a'.repeat(64), attachment: {
    id: '01ARZ3NDEKTSV4RRFFQ69G5F41', mode: 'ask', title: '材料', text: '内容',
    selection: { materialRev: 1, intakeRev: 2, once: true },
  },
};

it('历史场景仍可解析，但不再接受为新会话', () => {
  const legacy = { ...turn, caseId: 'riding' };
  expect(studyTurn(legacy)).toStrictEqual(legacy);
  expect(isStudyCaseId(legacy.caseId)).toBe(false);
});

it('keeps one-turn consent separate from background understanding, workspace and tool access', () => {
  expect(studyTurn(once)).toStrictEqual(once);
  for (const change of [
    { accountRevision: undefined }, { accountConfirmation: undefined }, { attachmentBasis: 'bad' }, { answer: null },
    { parentId: sessionId }, { caseId: 'riding' }, { allowBackgroundUnderstanding: true }, { classroom: {} },
    { jitContextVersion: 1 }, { workspaceRevision: 'rev' }, { currentObject: {} }, { memoryVersion: 1 },
    { learningToolsVersion: 1 }, { agentVersion: 2 }, { mcpGrants: [] }, { mcpRevision: 'rev' },
  ]) expect(() => studyTurn({ ...once, ...change })).toThrow('仅本轮材料需要单独确认模型账户');
  expect(() => studyTurn({ ...once, turnOnly: undefined })).toThrow('选段只可用于本轮');
  expect(() => studyTurn({ ...once, accountRevision: null, attachment: null })).toThrow('模型账户代次无效');
  expect(() => studyTurn({ ...once, accountRevision: null, allowBackgroundUnderstanding: false })).toThrow('本轮后台理解授权无效');
});

it('omits unsupported flags and distinguishes no grants from an explicitly empty grant list', () => {
  expect(studyTurn({ ...turn, accountConfirmation: 1, allowSearch: true, agentVersion: 3 })).toStrictEqual(turn);
  const optedIn = { ...turn, allowBackgroundUnderstanding: true, agentVersion: 2, mcpGrants: [] };
  expect(studyTurn(optedIn)).toStrictEqual({ ...optedIn, allowSearch: false });
  expect(() => studyTurn({ ...optedIn, answer: null })).toThrow('本轮后台理解授权无效');
});

it('retains the UTF-16 length limit, ordering and uniqueness of MCP tool names', () => {
  const grant = (allowedTools: string[]) => ({ id: 'notes', url: 'https://example.invalid/mcp', allowedTools });
  const tools = (...names: string[]) => studyTurn({ ...turn, mcpGrants: [grant(names)] }).mcpGrants;
  const limit = '😀'.repeat(128);
  expect(tools(limit, 'read\nnote')).toEqual([grant(['read\nnote', limit])]);
  for (const names of [[], [''], [limit + 'a'], ['read', 'read']]) {
    expect(() => tools(...names)).toThrow('MCP 工具选择无效。');
  }
});

it('教材追问要求明确学习用途，拒绝临时回合、非法位置与客户端伪造的页面索引', () => {
  const textbookAsk = {
    kind: 'ink_ask', purpose: 'learning', pageId: sessionId, rev: 1, accessEpoch: '0',
    blockId: 'b1', occurredAt: '2026-12-01T10:00:00.000Z',
  };
  expect(studyTurn({ ...turn, textbookAsk, textbookPageId: 'other' })).toMatchObject({ textbookAsk, textbookPageId: sessionId });
  expect(studyTurn({ ...turn, textbookPageId: sessionId })).toStrictEqual(turn);
  for (const purpose of [undefined, 'save_only', 'storage', 'turn_only', 'ephemeral_24h']) {
    expect(() => studyTurn({ ...turn, textbookAsk: { ...textbookAsk, purpose } })).toThrow();
  }
  expect(() => studyTurn({ ...once, textbookAsk })).toThrow();
  expect(() => studyTurn({ ...turn, textbookAsk: { ...textbookAsk, accessEpoch: '-1' } })).toThrow();
});
