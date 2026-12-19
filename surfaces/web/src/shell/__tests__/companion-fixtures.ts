import type { Settings, Turn } from '../../api.ts';

const provider = {
  protocol: 'openai' as const, model: 'gpt-4o', reasoningEffort: 'low' as const, baseUrl: 'http://127.0.0.1/v1',
  hasKey: true, accountRevision: '00000000-0000-4000-8000-000000000001',
};

export const settings: Settings = {
  ...provider, activeProviderId: 'p1', allowSearch: false, hasExaKey: false, mcpServers: [],
  providers: [{ ...provider, id: 'p1', label: '测试' }],
};

export const turn: Turn = {
  turnId: 't1', action: 'companion_reply', message: '先看单位。', answer: '不会做', hintRung: 1,
  model: 'm', reads: [], evidenceIds: [], rationale: '',
};
